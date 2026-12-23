export interface InsurancePolicy {
  id: string; insurer: string; policy_number: string; holder: string; starts_on: string | null; ends_on: string | null; version: number;
}
export const claimStatuses = ['draft', 'submitted', 'approved', 'denied', 'paid'] as const;
export type ClaimStatus = typeof claimStatuses[number];
export const claimTransitions: Record<ClaimStatus, readonly ClaimStatus[]> = {
  draft: ['submitted'], submitted: ['approved', 'denied'], approved: ['paid'], denied: ['submitted'], paid: [],
};
export interface InsuranceClaim {
  id: string; policy_id: string; insurer: string; policy_number: string; status: ClaimStatus;
  claim_reference: string; notes: string; created_at: string; updated_at: string; version: number;
}
export interface InvoiceClaims {
  patient_id: string; voided: boolean; policies: InsurancePolicy[]; claims: InsuranceClaim[];
}
