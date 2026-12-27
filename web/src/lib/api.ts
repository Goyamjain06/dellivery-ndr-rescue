import { useEffect, useRef } from "react";

const TOKEN_KEY = "ndr-console-token";
const AGENT_KEY = "ndr-agent-name";

function store(key: string, value?: string): string | null {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === "") localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* storage unavailable (private mode, sandboxed preview) */
  }
  return value ?? null;
}

export const session = {
  token: () => store(TOKEN_KEY) ?? "",
  setToken: (t: string) => store(TOKEN_KEY, t),
  agent: () => store(AGENT_KEY) ?? "",
  setAgent: (a: string) => store(AGENT_KEY, a),
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(session.token() ? { "x-console-token": session.token() } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, json?.message ?? json?.error ?? `Request failed (${res.status})`);
  return json as T;
}

/** Subscribe to server-sent events; reconnects automatically (EventSource does). */
export function useEventStream(url: string | null, onEvent: (type: string, data: any) => void, onStatus?: (open: boolean) => void) {
  const handler = useRef(onEvent);
  handler.current = onEvent;
  const status = useRef(onStatus);
  status.current = onStatus;
  useEffect(() => {
    if (!url) return;
    const es = new EventSource(url);
    es.onopen = () => status.current?.(true);
    es.onerror = () => status.current?.(false);
    const types = ["conversation.updated", "message.created", "timeline.created", "ndr.ingested"];
    const listeners = types.map((t) => {
      const fn = (e: MessageEvent) => handler.current(t, JSON.parse(e.data));
      es.addEventListener(t, fn);
      return [t, fn] as const;
    });
    return () => {
      listeners.forEach(([t, fn]) => es.removeEventListener(t, fn));
      es.close();
    };
  }, [url]);
}

export function consoleStreamUrl() {
  const t = session.token();
  return `/api/console/stream${t ? `?token=${encodeURIComponent(t)}` : ""}`;
}

// ---------------------------------------------------------------- types

export interface Outcome {
  action: "reattempt" | "address_update" | "prepaid" | "rto" | "opt_out";
  date?: string;
  slot?: string;
  line1?: string;
  landmark?: string;
  pincode?: string;
  city?: string;
  reason?: string;
}

export interface ConvSummary {
  id: string;
  awb: string;
  ndr_id: string;
  brand: string;
  reason_code: string;
  city: string | null;
  customer: string;
  lang: string;
  status: string;
  mode: "bot" | "human";
  assignee: string | null;
  ops_reason: string | null;
  outcome: Outcome | null;
  is_eval: boolean;
  cod_amount: number | null;
  created_at: string;
  first_contact_at: string | null;
  first_reply_at: string | null;
  reminder_sent_at: string | null;
  resolved_at: string | null;
  updated_at: string;
  last_text: string | null;
  last_author: string | null;
}

export interface QueueCounts {
  needs_ops: number;
  active: number;
  rescued: number;
  rto: number;
  closed: number;
  opted_out: number;
  all: number;
}

export interface Message {
  id: number;
  author: "customer" | "bot" | "ops" | "system";
  text: string;
  lang: string | null;
  at: string;
  meta: Record<string, unknown> | null;
}

export interface TimelineEvent {
  id: number;
  type: string;
  detail: Record<string, any> | null;
  at: string;
  conversation_id: string | null;
}

export interface Writeback {
  id: number;
  action: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  last_error: string | null;
  idempotency_key: string;
  actor: string;
  created_at: string;
  updated_at: string;
}

export interface ConversationDetail {
  conversation: ConvSummary & { state: any; chat_url: string };
  shipment: {
    ndr_id: string;
    awb: string;
    brand: string;
    reason_code: string;
    courier_remark: string;
    attempt_no: number;
    attempted_at: string;
    payment_mode: string;
    cod_amount: number;
    items: { sku: string; name: string; qty: number }[];
    customer: { name: string; phone: string; preferred_language: string | null };
    address: { line1: string; city: string; pincode: string; landmark?: string };
  } | null;
  messages: Message[];
  timeline: TimelineEvent[];
  writebacks: Writeback[];
}

export interface Metrics {
  ndrs: { total: number; uncontacted: number };
  contacted: number;
  replied: number;
  replyRate: number;
  resolved: number;
  rescued: number;
  rescuedPct: number;
  rto: number;
  optedOut: number;
  closedPolitely: number;
  needsOps: number;
  inProgress: number;
  humanTakeovers: number;
  timeToResolve: { medianMin: number | null; p90Min: number | null };
  firstResponse: { medianMin: number | null };
  outcomes: Record<string, number>;
  byReason: { reason: string; contacted: number; rescued: number }[];
  byLanguage: { lang: string; contacted: number; rescued: number }[];
  writebacks: { succeeded: number; retrying: number; rejected: number; blocked: number; failed: number; verifiedByReadback: number };
  cost: {
    llmCalls: number;
    llmInr: number;
    whatsappMessages: number;
    whatsappInr: number;
    totalInr: number;
    perRescuedInr: number | null;
    rtoCostAvoidedInr: number;
  };
}
