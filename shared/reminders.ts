export const defaultReminder = {
  email: true, sms: true, lead_minutes: 1440,
  template: 'Reminder from {clinic}: You have a veterinary appointment on {date} at {time}.',
};

export const defaultConfirmation = {
  confirmation_email: false, confirmation_sms: false, confirmation_lead_minutes: 0,
  confirmation_template: 'Booking confirmation from {clinic}: Your appointment is on {date} at {time}.',
};

export const defaultProcedureReminders = {
  pre_op_email: false, pre_op_sms: false, pre_op_lead_minutes: 1440,
  pre_op_template: '{clinic}: {patient} has a procedure on {date} at {time}. Drop-off: {drop_off}. Pick-up: {pick_up}. {pre_op_instructions}',
  fasting_email: false, fasting_sms: false, fasting_lead_minutes: 720,
  fasting_template: '{clinic}: Follow the clinic instructions for {patient} to fast for {fasting_hours} hours before drop-off at {drop_off} on {date}.',
};

type ReminderDetails = { clinic: string; date: string; time: string } &
  Partial<Record<'patient' | 'drop_off' | 'pick_up' | 'fasting_hours' | 'pre_op_instructions', string | number | null>>;

export function renderReminder(template: string, details: ReminderDetails) {
  return template.replace(/\{(clinic|date|time|patient|drop_off|pick_up|fasting_hours|pre_op_instructions)\}/g,
    (_, key: keyof ReminderDetails) => String(details[key] ?? ''));
}
