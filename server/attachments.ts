import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Query, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { isDicom } from '../shared/dicom.js';
import { attachmentCategories, attachmentMaxBytes, attachmentMimeTypes, clinicalMimeTypes, dicomMaxBytes, dicomMimeType } from '../shared/labs.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, scope, transaction } from './db.js';
import { clinicalLinks, labPatient } from './labs.js';
import { found, id, parse, required, text } from './validation.js';

export const attachmentInput = z.object({
  category: z.enum(Object.keys(attachmentCategories) as (keyof typeof attachmentCategories)[]), title: required(160),
  file_name: required(200).refine(s => !/[\\/\p{Cc}\p{Cs}]/u.test(s), 'Enter a plain file name without slashes or control characters.'),
  mime_type: z.enum(attachmentMimeTypes),
  content_base64: z.string().min(4).max(4 * Math.ceil(attachmentMaxBytes / 3)),
  notes: text(4000).default(''),
});
const input = attachmentInput.extend({
  mime_type: z.enum(clinicalMimeTypes),
  content_base64: z.string().min(4).max(4 * Math.ceil(dicomMaxBytes / 3)),
  appointment_id: id.nullish(), visit_id: id.nullish(), lab_order_id: id.nullish(),
});
export const attachmentMetadata = `id,patient_id,appointment_id,visit_id,lab_order_id,category,title,file_name,mime_type,
  size_bytes,notes,uploaded_by,uploaded_by_name,portal_client_id IS NOT NULL AS uploaded_by_portal,created_at`;

export function decodePayload(data: string, mime: typeof clinicalMimeTypes[number]) {
  const bytes = Buffer.from(data, 'base64');
  const limit = mime === dicomMimeType ? dicomMaxBytes : attachmentMaxBytes;
  if (!bytes.length || bytes.length > limit || bytes.toString('base64') !== data) {
    throw new BadRequestException(`Upload a valid base64 file up to ${limit / 1024 / 1024} MB.`);
  }
  const expected = {
    'image/jpeg': () => bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])),
    'image/png': () => bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'image/webp': () => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP',
    'application/pdf': () => bytes.toString('ascii', 0, 5) === '%PDF-',
    'application/dicom': () => isDicom(bytes),
  };
  if (!expected[mime]()) throw new BadRequestException('The file does not match its declared file type.');
  return bytes;
}

@Controller('patients/:patientId/attachments')
export class AttachmentsController {
  @RequirePermission('clinical.read')
  @Get()
  async list(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Query('appointment_id') rawAppointment?: string) {
    const patientId = parse(id, rawPatient);
    const appointmentId = parse(id.optional(), rawAppointment);
    return transaction(async db => {
      await labPatient(db, patientId);
      if (appointmentId) await clinicalLinks(db, patientId, appointmentId);
      const { rows } = await db.query(`SELECT ${attachmentMetadata} FROM clinical.attachment
        WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND ($4::uuid IS NULL OR appointment_id=$4)
        ORDER BY created_at DESC,id`, [...scope, patientId, appointmentId ?? null]);
      await audit(db, user.id, 'clinical.attachments.viewed', patientId);
      return rows;
    });
  }

  @RequirePermission('clinical.write')
  @Post()
  async upload(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Body() raw: unknown) {
    const patientId = parse(id, rawPatient);
    const a = parse(input, raw);
    const bytes = decodePayload(a.content_base64, a.mime_type);
    return transaction(async db => {
      await labPatient(db, patientId);
      const lab = a.lab_order_id ? found((await db.query<{ appointment_id: string | null; visit_id: string | null }>(
        `SELECT appointment_id,visit_id FROM clinical.lab_order
          WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND id=$4`, [...scope, patientId, a.lab_order_id])).rows[0], 'Patient lab order') : null;
      const [appointmentId, visitId] = await clinicalLinks(db, patientId, a.appointment_id ?? lab?.appointment_id, a.visit_id ?? lab?.visit_id);
      if (lab?.appointment_id && appointmentId !== lab.appointment_id) throw new BadRequestException('The lab order does not belong to this appointment.');
      const { rows: [row] } = await db.query(`INSERT INTO clinical.attachment
        (tenant_id,location_id,patient_id,appointment_id,visit_id,lab_order_id,category,title,file_name,mime_type,
          size_bytes,content_base64,notes,uploaded_by,uploaded_by_name)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING ${attachmentMetadata}`,
      [...scope, patientId, appointmentId, visitId, a.lab_order_id, a.category, a.title, a.file_name, a.mime_type,
        bytes.length, a.content_base64, a.notes, user.id, user.name]);
      await audit(db, user.id, 'clinical.attachment.created', row.id, { subjectType: 'attachment' });
      return row;
    });
  }

  @RequirePermission('clinical.read')
  @Get(':attachmentId/content')
  async content(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('attachmentId') rawAttachment: string,
    @Res({ passthrough: true }) response: Response) {
    const patientId = parse(id, rawPatient);
    const attachmentId = parse(id, rawAttachment);
    const a = await transaction(async db => {
      const row = found((await db.query<{ file_name: string; mime_type: string; content_base64: string }>(
        `SELECT file_name,mime_type,content_base64 FROM clinical.attachment
          WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND id=$4`,
        [...scope, patientId, attachmentId])).rows[0], 'Attachment');
      await audit(db, user.id, 'clinical.attachment.viewed', attachmentId, { subjectType: 'attachment' });
      return row;
    });
    const asciiName = a.file_name.replace(/[^\x20-\x7e]|"/g, '_');
    const encodedName = encodeURIComponent(a.file_name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16));
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    return new StreamableFile(Buffer.from(a.content_base64, 'base64'), {
      type: a.mime_type, disposition: `inline; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
    });
  }

  @RequirePermission('clinical.write')
  @Delete(':attachmentId')
  async delete(@CurrentUser() user: AuthUser, @Param('patientId') rawPatient: string, @Param('attachmentId') rawAttachment: string) {
    const patientId = parse(id, rawPatient);
    const attachmentId = parse(id, rawAttachment);
    return transaction(async db => {
      found((await db.query(`DELETE FROM clinical.attachment WHERE tenant_id=$1 AND location_id=$2 AND patient_id=$3 AND id=$4
        RETURNING id`, [...scope, patientId, attachmentId])).rows[0], 'Attachment');
      await audit(db, user.id, 'clinical.attachment.deleted', attachmentId, { subjectType: 'attachment' });
      return { id: attachmentId };
    });
  }
}
