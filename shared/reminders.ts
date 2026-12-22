export const defaultReminder = {
  email: true, sms: true, lead_minutes: 1440,
  template: 'Reminder from {clinic}: You have a veterinary appointment on {date} at {time}.',
};

export function renderReminder(template: string, details: { clinic: string; date: string; time: string }) {
  return template.replace(/\{(clinic|date|time)\}/g, (_, key: keyof typeof details) => details[key]);
}
