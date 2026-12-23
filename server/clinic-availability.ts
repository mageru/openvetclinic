import { ConflictException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { scope } from './db.js';

export const closureWindow = `tstzrange(
  (c.closure_date + COALESCE(c.start_time, time '00:00')) AT TIME ZONE l.time_zone,
  greatest((c.closure_date + COALESCE(c.start_time, time '00:00')) AT TIME ZONE l.time_zone,
    (CASE WHEN c.all_day THEN (c.closure_date + 1)::timestamp
      ELSE c.closure_date + c.end_time END) AT TIME ZONE l.time_zone)
)`;

export const requiredEquipment = `ARRAY(
  SELECT resource_id FROM scheduling.appointment_type_equipment
  WHERE (tenant_id,location_id,type_id)=(t.tenant_id,$2,t.id) ORDER BY resource_id
) AS required_equipment_ids`;

export function eligibleStaff(role?: 'primary' | 'assisting') {
  return `ARRAY(SELECT e.staff_id FROM scheduling.appointment_type_eligible_provider e
    JOIN identity.staff s ON (s.tenant_id,s.location_id,s.id)=(e.tenant_id,e.location_id,e.staff_id)
    WHERE (e.tenant_id,e.location_id,e.type_id)=(t.tenant_id,$2,t.id)
    ${role === 'primary' ? 'AND s.role=t.provider_role' : role === 'assisting' ? "AND s.role='technician'" : ''}
    ORDER BY e.staff_id)`;
}

export const eligibleProviderGroups = `${eligibleStaff()} AS eligible_provider_ids,${eligibleStaff('primary')} AS eligible_primary_provider_ids,
  ${eligibleStaff('assisting')} AS eligible_technician_ids`;

export async function lockClinicSettings(db: PoolClient, exclusive = false) {
  await db.query(`SELECT 1 FROM identity.location WHERE (tenant_id,id)=($1,$2) FOR ${exclusive ? 'NO KEY UPDATE' : 'SHARE'}`, scope);
}

export async function findClinicConflict(db: PoolClient, startsAt: Date, endsAt: Date) {
  const { rows: [row] } = await db.query<{ closure_reason: string | null; outside_hours: boolean }>(`
    SELECT (SELECT c.reason FROM scheduling.clinic_closure c
      WHERE (c.tenant_id,c.location_id)=(l.tenant_id,l.id)
        AND c.closure_date BETWEEN ($3::timestamptz AT TIME ZONE l.time_zone)::date
          AND ($4::timestamptz AT TIME ZONE l.time_zone)::date
        AND ${closureWindow} && tstzrange($3,$4)
      ORDER BY c.closure_date,c.start_time,c.id LIMIT 1) AS closure_reason,
      EXISTS (SELECT FROM generate_series(
          (($3::timestamptz AT TIME ZONE l.time_zone)::date)::timestamp,
          (($4::timestamptz AT TIME ZONE l.time_zone)::date)::timestamp, interval '1 day'
        ) day(local_day)
        JOIN scheduling.clinic_hours h ON (h.tenant_id,h.location_id,h.weekday)=
          (l.tenant_id,l.id,extract(dow FROM day.local_day))
        WHERE day.local_day AT TIME ZONE l.time_zone < $4
          AND (h.is_closed OR
            greatest($3, day.local_day AT TIME ZONE l.time_zone) <
              (day.local_day::date + h.open_time) AT TIME ZONE l.time_zone OR
            least($4, (day.local_day + interval '1 day') AT TIME ZONE l.time_zone) >
              (day.local_day::date + h.close_time) AT TIME ZONE l.time_zone)
      ) AS outside_hours
    FROM identity.location l WHERE (l.tenant_id,l.id)=($1,$2)`, [...scope, startsAt, endsAt]);
  if (row.closure_reason !== null) return `The clinic is closed: ${row.closure_reason}.`;
  return row.outside_hours ? 'This slot is outside clinic opening hours.' : null;
}

export type ResourceSelection = { room_id?: string | null; equipment_ids?: string[] };

export async function selectAppointmentResources(
  db: PoolClient, selection: ResourceSelection, requiredRoomCategory: string | null,
  requiredEquipmentIds: string[], startsAt: Date, endsAt: Date, excludeAppointmentId?: string, preferredRoomId?: string | null,
  lockResources = true,
) {
  const roomId = selection.room_id?.toLowerCase();
  const equipmentIds = [...new Set([...requiredEquipmentIds, ...(selection.equipment_ids ?? [])].map(id => id.toLowerCase()))];
  if (!roomId && !requiredRoomCategory && !equipmentIds.length) return { roomId: null, equipmentIds };
  const { rows } = await db.query<{ id: string; name: string; kind: string; category: string; active: boolean }>(`
    SELECT id,name,kind,category,active FROM scheduling.resource
    WHERE (tenant_id,location_id)=($1,$2)
      AND (id=ANY($3::uuid[]) OR ($4::uuid IS NULL AND kind='room' AND category=$5 AND active))
    ORDER BY id ${lockResources ? 'FOR UPDATE' : ''}`,
  [...scope, roomId ? [roomId, ...equipmentIds] : equipmentIds, roomId ?? null, requiredRoomCategory]);
  const resources = new Map(rows.map(row => [row.id, row]));
  const explicitRoom = roomId ? resources.get(roomId) : undefined;
  if (roomId && (!explicitRoom?.active || explicitRoom.kind !== 'room' ||
    (requiredRoomCategory && explicitRoom.category !== requiredRoomCategory))) {
    throw new ConflictException(requiredRoomCategory
      ? `Select an active room in the ${requiredRoomCategory} category.` : 'Select an active room.');
  }
  for (const equipmentId of equipmentIds) {
    const equipment = resources.get(equipmentId);
    if (equipment?.kind !== 'equipment' || !equipment.active) {
      throw new ConflictException('Selected or required equipment is unavailable. Select active equipment.');
    }
  }
  const rooms = explicitRoom ? [explicitRoom] : requiredRoomCategory
    ? rows.filter(row => row.kind === 'room' && row.active && row.category === requiredRoomCategory)
      .sort((a, b) => Number(b.id === preferredRoomId) - Number(a.id === preferredRoomId) ||
        a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    : [];
  const { rows: busy } = await db.query<{ resource_id: string }>(`
    SELECT a.room_id AS resource_id FROM scheduling.appointment a
    WHERE (a.tenant_id,a.location_id)=($1,$2) AND a.room_id=ANY($3::uuid[])
      AND a.status NOT IN ('cancelled','no_show') AND tstzrange(a.starts_at,a.ends_at) && tstzrange($5,$6)
      AND a.id IS DISTINCT FROM $7::uuid
    UNION
    SELECT r.resource_id FROM scheduling.appointment_resource r
    JOIN scheduling.appointment a ON (a.tenant_id,a.location_id,a.id)=(r.tenant_id,r.location_id,r.appointment_id)
    WHERE (r.tenant_id,r.location_id)=($1,$2) AND r.resource_id=ANY($4::uuid[])
      AND a.status NOT IN ('cancelled','no_show') AND tstzrange(a.starts_at,a.ends_at) && tstzrange($5,$6)
      AND a.id IS DISTINCT FROM $7::uuid`,
  [...scope, rooms.map(room => room.id), equipmentIds, startsAt, endsAt, excludeAppointmentId ?? null]);
  const unavailable = new Set(busy.map(row => row.resource_id));
  const available = rooms.find(room => !unavailable.has(room.id));
  if (!available && (roomId || requiredRoomCategory)) {
    throw new ConflictException(explicitRoom
      ? `${explicitRoom.name} is already booked at that time.` : `No active ${requiredRoomCategory} room is available at that time.`);
  }
  const busyEquipment = equipmentIds.find(equipmentId => unavailable.has(equipmentId));
  if (busyEquipment) throw new ConflictException(`${resources.get(busyEquipment)!.name} is already booked at that time.`);
  return { roomId: available?.id ?? null, equipmentIds };
}

export async function assignedEquipment(db: PoolClient, appointmentId: string) {
  const { rows } = await db.query<{ resource_id: string }>(`
    SELECT resource_id FROM scheduling.appointment_resource
    WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3) ORDER BY resource_id`, [...scope, appointmentId]);
  return rows.map(row => row.resource_id);
}

export async function saveAppointmentEquipment(db: PoolClient, appointmentId: string, equipmentIds: string[]) {
  await db.query(`DELETE FROM scheduling.appointment_resource WHERE (tenant_id,location_id,appointment_id)=($1,$2,$3)
    AND NOT (resource_id=ANY($4::uuid[]))`, [...scope, appointmentId, equipmentIds]);
  if (equipmentIds.length) await db.query(`
    INSERT INTO scheduling.appointment_resource (tenant_id,location_id,appointment_id,resource_id)
    SELECT $1,$2,$3,resource_id FROM unnest($4::uuid[]) resource_id ON CONFLICT DO NOTHING`,
  [...scope, appointmentId, equipmentIds]);
}
