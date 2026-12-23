export const agingBuckets = ['0-30', '31-60', '61-90', '91+'] as const;
export const agingLabels = ['0–30 days', '31–60 days', '61–90 days', '91+ days'] as const;
export const collectionsChannels = ['phone', 'email', 'letter', 'note'] as const;
export const paymentPlanCadences = ['weekly', 'biweekly', 'monthly'] as const;
export const lateFeeTypes = ['flat', 'percent'] as const;

export interface LateFeePolicy {
  enabled: boolean;
  grace_days: number;
  fee_type: typeof lateFeeTypes[number];
  flat_fee_minor: string;
  monthly_interest_bps: number;
}

export interface PaymentPlanInstallment {
  id: string;
  installment_number: number;
  due_date: string;
  amount_minor: string;
  paid_minor: string;
  paid_at: string | null;
  payment_reference: string;
}

export interface PaymentPlan {
  id: string;
  invoice_id: string | null;
  title: string;
  total_minor: string;
  installment_count: number;
  cadence: typeof paymentPlanCadences[number];
  start_date: string;
  status: 'active' | 'completed' | 'canceled';
  notes: string;
  installments: PaymentPlanInstallment[];
}

export interface LateFee {
  id: string;
  invoice_id: string | null;
  assessed_on: string;
  fee_type: typeof lateFeeTypes[number];
  amount_minor: string;
  reason: string;
  status: 'assessed' | 'paid' | 'waived';
  assessed_by_name: string | null;
  waived_by_name: string | null;
  waived_at: string | null;
  waiver_reason: string | null;
}

export interface OpenInvoice {
  id: string;
  invoice_number: string;
  posted_on: string;
  total_minor: string;
  paid_minor: string;
  refunded_minor: string;
  credit_note_minor: string;
  credit_minor: string;
  balance_due_minor: string;
  bucket: number;
}

export interface ReceivableClient {
  id: string;
  name: string;
  email: string;
  phone: string;
  collections_flag: boolean;
  last_statement_on: string | null;
  next_follow_up_on: string | null;
  open_invoices: OpenInvoice[];
  open_invoice_count: number;
  buckets_minor: string[];
  total_due_minor: string;
  available_credit_minor: string;
  active_plan_count: number;
  next_installment_due_on: string | null;
  late_fees_due_minor: string;
}

export interface Receivables {
  as_of_date: string;
  currency: string;
  buckets_minor: string[];
  total_due_minor: string;
  clients: ReceivableClient[];
}

export interface CollectionsEntry {
  id: string;
  actor_name: string;
  channel: typeof collectionsChannels[number];
  outcome: string;
  note: string;
  next_follow_up_on: string | null;
  recorded_at: string;
}
