const reversibleTargets = new Set(['confirmed', 'in_room', 'with_doctor', 'ready_for_checkout']);

export function isReversibleAppointmentMove(status: string) {
  return reversibleTargets.has(status);
}
