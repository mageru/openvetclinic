import { BadRequestException, NotFoundException } from '@nestjs/common';
import { z } from 'zod';

const fieldNames: Record<string, string> = {
  q: 'Search', name: 'Name', phone: 'Phone', email: 'Email', species: 'Species', breed: 'Breed',
  sex: 'Sex', birth_date: 'Birth date', microchip: 'Microchip', alerts: 'Patient alerts',
  date: 'Date', time: 'Start time', reason: 'Reason', patient_id: 'Patient', provider_id: 'Provider',
  type_id: 'Appointment type', version: 'Record version', weight_kg: 'Weight', method: 'Payment method',
  subjective: 'Subjective', objective: 'Objective', assessment: 'Assessment', plan: 'Plan',
  lines: 'Invoice lines', description: 'Description', quantity: 'Quantity', unit_price_minor: 'Unit price',
  password: 'Password', current_password: 'Current password', new_password: 'New password', role: 'Role',
  clinic_name: 'Clinic name', location_name: 'Location name', tagline: 'Tagline',
  logo_data_url: 'Clinic logo', theme_preset: 'Theme preset',
  primary_color: 'Primary color', sidebar_color: 'Sidebar color', accent_color: 'Accent color',
  technician_id: 'Assisting technician', staff_id: 'Staff member', shift_date: 'Shift date',
  start_time: 'Start time', end_time: 'End time', kind: 'Shift type', notes: 'Notes',
  override_reason: 'Override reason', kennel_id: 'Kennel', assigned_staff_id: 'Assigned staff',
  check_in_date: 'Check-in date', check_out_date: 'Check-out date', starts_on: 'Start date',
  ends_on: 'End date', block_type: 'Block type', code: 'Kennel code', size: 'Kennel size',
  species_allowed: 'Allowed species', daily_rate_minor: 'Daily rate', category: 'Care category',
  feeding_instructions: 'Feeding instructions', medication_instructions: 'Medication instructions',
  belongings: 'Belongings', emergency_contact: 'Emergency contact', cancel_reason: 'Cancellation reason',
};

function validationMessage(issue: z.core.$ZodIssue) {
  if (issue.code === 'custom') return issue.message;
  const field = String(issue.path.at(-1) ?? '');
  const label = fieldNames[field] ?? (field ? field.replaceAll('_', ' ') : 'Value');
  const line = issue.path[0] === 'lines' && typeof issue.path[1] === 'number' ? `Line ${issue.path[1] + 1}: ` : '';
  switch (issue.code) {
    case 'too_small':
      if (issue.origin === 'string' && issue.minimum === 1) return `${line}${label} is required.`;
      return `${line}${label} must be at least ${issue.minimum}${issue.origin === 'string' ? ' characters' : ''}.`;
    case 'too_big':
      return `${line}${label} must be no more than ${issue.maximum}${issue.origin === 'string' ? ' characters' : ''}.`;
    case 'invalid_format':
    case 'invalid_union':
    case 'invalid_value':
    case 'invalid_type':
      return `${line}Enter a valid ${label.toLowerCase()}.`;
    default:
      return `${line}Check ${label.toLowerCase()} and try again.`;
  }
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new BadRequestException(result.error.issues.map(validationMessage).join(' '));
  }
  return result.data;
}

export function found<T>(row: T | undefined, label: string): T {
  if (!row) throw new NotFoundException(`${label} not found.`);
  return row;
}

export const id = z.guid();
export const date = z.iso.date();
export const version = z.number().int().min(0).max(2147483646);
export const text = (max: number) => z.string().trim().max(max);
export const required = (max: number) => text(max).min(1);
export const noRawCardData = (schema: z.ZodString) => schema.refine(
  value => !/\d{13}/.test(value.replace(/[\s-]/g, '')),
  { message: 'Do not enter raw card numbers; use a processor-issued reference or token.' });
