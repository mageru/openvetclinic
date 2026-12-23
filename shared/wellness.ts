import { amount, type Charge, type Price } from './billing.js';

export interface WellnessService { item_id: string; description: string; quantity: number }
export interface WellnessPlan {
  id: string; name: string; price_minor: number; term_days: number; species: string;
  renewal_terms: string; cancellation_terms: string; active: boolean; services: WellnessService[];
}
export interface WellnessEnrollment {
  id: string; client_id: string; plan: WellnessPlan; starts_on: string; ends_on: string; consent_name: string;
  status: 'active' | 'expired' | 'cancelled'; cancellation_reason: string | null;
  services: (WellnessService & { remaining: number })[];
  transactions: { id: string; kind: 'payment' | 'refund'; amount_minor: number; method: string; reference: string; recorded_at: string }[];
}
export interface WellnessContext {
  enrollment_id: string; name: string; services: (WellnessService & { remaining: number })[];
}
export interface Redemption {
  charge_id: string; component: number; quantity: number;
}
export interface WellnessChoice { enrollment_id: string; redemptions: Redemption[] }

export function checkoutParts(row: Charge) {
  return (row.price.components ?? [{ item_id: row.item_id, price: row.price, quantity: 1 }])
    .map((part, index) => ({ ...part, quantity: row.quantity * part.quantity, component: index }));
}

export function wellnessAmount(price: Price, quantity: number, covered: number, taxExempt: boolean) {
  const full = amount(price, quantity, { taxExempt });
  if (!covered) return { ...full, savings_minor: 0 };
  const unpaid = amount(price, quantity - covered, { taxExempt });
  return { ...unpaid, discount_minor: covered * price.unit_price_minor + unpaid.discount_minor,
    savings_minor: full.total_minor - unpaid.total_minor };
}

export function wellnessRedemptions(context: WellnessContext, charges: Charge[], taxExempt: boolean) {
  const remaining = new Map(context.services.map(service => [service.item_id, service.remaining]));
  return charges.flatMap(charge => checkoutParts(charge).flatMap(part => {
    const units = Math.min(part.quantity, remaining.get(part.item_id) ?? 0);
    if (!units) return [];
    const { savings_minor } = wellnessAmount(part.price, part.quantity, units, taxExempt);
    if (savings_minor <= 0) return [];
    remaining.set(part.item_id, remaining.get(part.item_id)! - units);
    return [{ charge_id: charge.id, component: part.component, quantity: units, description: part.price.description, savings_minor }];
  }));
}
