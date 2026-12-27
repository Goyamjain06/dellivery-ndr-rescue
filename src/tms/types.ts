export type ReasonCode = "CUSTOMER_NOT_REACHABLE" | "ADDRESS_ISSUE" | "FUTURE_DELIVERY_REQUESTED" | "CUSTOMER_REFUSED" | "COD_NOT_READY";

export type Slot = "morning" | "afternoon" | "evening";
export const SLOTS: readonly Slot[] = ["morning", "afternoon", "evening"] as const;

export interface NdrEvent {
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: ReasonCode | string;
  courier_remark: string;
  attempt_no: number;
  attempted_at: string;
  payment_mode: string;
  cod_amount: number;
  customer: { name: string; phone: string; preferred_language: string | null };
  address: { line1: string; city: string; pincode: string; landmark?: string };
  items: { sku: string; name: string; qty: number }[];
}

export interface TmsTimelineEvent {
  at: string;
  event: string;
  detail?: string;
}

export interface Shipment {
  awb: string;
  brand?: string;
  status: string; // NDR | REATTEMPT_SCHEDULED | RTO_CONFIRMED | ...
  payment_mode: string; // COD | PREPAID_PENDING | ...
  payment_link?: string | null;
  cod_amount?: number;
  address: { line1: string; city: string; pincode: string; landmark?: string };
  next_attempt: { date: string; slot: Slot } | null;
  opted_out: boolean;
  timeline?: TmsTimelineEvent[];
}

export interface PincodeInfo {
  pincode: string;
  valid: boolean;
  serviceable: boolean;
}

export interface Page<T> {
  data: T[];
  page: number;
  per_page: number;
  total: number;
  next_page: number | null;
}

export interface AddressUpdate {
  line1: string;
  landmark: string;
  city: string;
  pincode: string;
}
