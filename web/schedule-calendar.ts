import { formatTime, type Appointment, type ClinicSettingsResponse, type DateTimePreferences } from './api.js';

export type ScheduleView = 'list' | 'providers' | 'rooms' | 'week';

export function shiftDate(day: string, offset: number) {
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

export function weekDates(day: string) {
  const weekday = new Date(day).getUTCDay();
  return Array.from({ length: 7 }, (_, index) => shiftDate(day, index - (weekday + 6) % 7));
}

export function appointmentQuery(day: string, view: ScheduleView) {
  if (view !== 'week') return 'appointments?date=' + day;
  const week = weekDates(day);
  return `appointments?from=${week[0]}&to=${week[6]}`;
}

export function clinicDay(settings: ClinicSettingsResponse | undefined, day: string, clinic?: Partial<DateTimePreferences>) {
  const hours = settings?.hours.find(row => row.weekday === new Date(day).getUTCDay());
  const closures = settings?.closures.filter(row => row.closure_date === day) ?? [];
  const label = closures.some(row => row.all_day) ? 'Holiday / closed'
    : hours?.is_closed ? 'Closed' : hours ? `${formatTime(hours.open_time ?? '', clinic)}–${formatTime(hours.close_time ?? '', clinic)}` : 'Hours not configured';
  return { hours, closures, label };
}

export function equipmentUsage(rows: Appointment[]) {
  const usage = new Map<string, { name: string; count: number }>();
  for (const row of rows) {
    if (row.status === 'cancelled' || row.status === 'no_show') continue;
    for (const item of row.equipment) {
      const count = (usage.get(item.id)?.count ?? 0) + 1;
      usage.set(item.id, { name: item.name, count });
    }
  }
  return [...usage.entries()].sort(([, a], [, b]) => a.name.localeCompare(b.name));
}
