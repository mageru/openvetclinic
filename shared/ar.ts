export const agingBuckets = ['0-30', '31-60', '61-90', '91+'] as const;
export const agingLabels = ['0–30 days', '31–60 days', '61–90 days', '91+ days'] as const;
export const collectionsChannels = ['phone', 'email', 'letter', 'note'] as const;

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
