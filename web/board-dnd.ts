import { labels } from './api.js';
import type { Status } from './api.js';

export interface BoardLane {
  id: string;
  name: string;
  statuses: readonly Status[];
  color: string;
}

export const flow: Partial<Record<Status, [Status, string][]>> = {
  booked: [['checked_in', 'Check in'], ['confirmed', 'Confirm'], ['no_show', 'Mark no-show'], ['cancelled', 'Cancel booking']],
  confirmed: [['checked_in', 'Check in'], ['no_show', 'Mark no-show'], ['cancelled', 'Cancel booking']],
  checked_in: [['in_room', 'Move to room'], ['with_doctor', 'With doctor'], ['cancelled', 'Cancel booking']],
  in_room: [['with_doctor', 'With doctor'], ['ready_for_checkout', 'Ready for checkout']],
  with_doctor: [['ready_for_checkout', 'Ready for checkout']],
  ready_for_checkout: [['with_doctor', 'Return to doctor']],
};

export const boardLanes: readonly BoardLane[] = [
  { id: 'expected', name: 'Expected', statuses: ['booked', 'confirmed'], color: 'neutral' },
  { id: 'checked_in', name: 'Checked in', statuses: ['checked_in'], color: 'amber' },
  { id: 'in_care', name: 'In care', statuses: ['in_room', 'with_doctor'], color: 'blue' },
  { id: 'ready_to_pay', name: 'Ready to pay', statuses: ['ready_for_checkout'], color: 'violet' },
  { id: 'checked_out', name: 'Checked out', statuses: ['checked_out'], color: 'green' },
];

export function laneForStatus(status: Status): BoardLane | undefined {
  return boardLanes.find(lane => lane.statuses.includes(status));
}

export function dropTargetForLane(fromStatus: Status, targetLane: BoardLane): { status: Status; label: string } | null {
  if (targetLane.statuses.includes(fromStatus)) return null;
  const options = flow[fromStatus] ?? [];
  const match = options.find(([nextStatus]) => targetLane.statuses.includes(nextStatus));
  return match ? { status: match[0], label: match[1] } : null;
}

export function canDragStatus(status: Status, canUpdateStatus: boolean): boolean {
  return canUpdateStatus && boardLanes.some(lane => dropTargetForLane(status, lane) !== null);
}

export function invalidDropReason(fromStatus: Status, targetLane: BoardLane): string | null {
  if (targetLane.statuses.includes(fromStatus)) return null;
  if (targetLane.id === 'checked_out') {
    return fromStatus === 'ready_for_checkout'
      ? 'Use Checkout on the card to record payment and check out this patient.'
      : 'Patients must complete checkout to move to Checked out.';
  }
  return `Cannot move directly from ${labels[fromStatus]} to ${targetLane.name}.`;
}

export function moveOptionLabel(fromStatus: Status, nextStatus: Status, actionLabel: string): string {
  const fromLane = laneForStatus(fromStatus);
  const toLane = laneForStatus(nextStatus);
  if (toLane && toLane.id !== fromLane?.id) return `${actionLabel} (${toLane.name})`;
  return actionLabel;
}
