# Architecture

```mermaid
flowchart LR
  subgraph TMS[Dellivery TMS sandbox]
    FEED[NDR feed<br/>GET /v1/ndr]
    WH[webhook ndr.created]
    API[shipments / pincodes / opt-out]
  end
  subgraph App[ndr-rescue: one Node service]
    ING[Ingestor<br/>tail-first poll + webhook]
    ORCH[Orchestrator]
    NLU[Rules NLU<br/>en · hinglish · hi · ta]
    LLM[LLM fallback<br/>masked, classify only]
    SM[State machine<br/>pure function]
    TPL[Reply templates<br/>4 languages]
    WB[Write-back executor<br/>idempotency + guards]
    CLI[TMS client<br/>limiter · retries · pagination]
    SCH[Scheduler<br/>reminder · hand-off · retries]
    DB[(Postgres<br/>conversations, messages,<br/>timeline, writebacks)]
    BUS((event bus))
  end
  CUST[Customer<br/>WhatsApp-style chat]
  OPS[NDR desk<br/>ops console]
  EVAL[Evaluator<br/>/api/eval/*]

  FEED --> ING
  WH --> ING
  ING --> ORCH
  CUST <--> ORCH
  EVAL <--> ORCH
  ORCH --> NLU
  NLU -. unclear only .-> LLM
  ORCH --> SM --> TPL
  ORCH --> WB --> CLI --> API
  ORCH --> DB
  SCH --> ORCH
  ORCH --> BUS --> OPS
  BUS --> CUST
  OPS --> ORCH
```

## One message, end to end

1. **In.** A customer message arrives from the web chat, the eval hook or (later) the WhatsApp webhook, and is stored with its detected language. Work is serialised per conversation by a keyed mutex.
2. **Understand.** `rules.ts` extracts intents (STOP, abuse, discount, refuse, prepaid, confirm…), an IST date (last mentioned wins), a slot, and the address (line, landmark, pincode) in four languages. Only if nothing actionable is found does the **masked** text go to the LLM, which returns intents, a day and a slot, never an address.
3. **Check.** Any pincode is validated with `GET /v1/pincodes` before it reaches a read-back.
4. **Decide.** `machine.ts` is a pure function `(state, analysis, context) → (state, replies, effects)`. Priority order: STOP → after-resolution → desk-owned → abuse → asked for a person → discount → confirmation → collect. Every outcome is read back and needs a yes.
5. **Act.** A `write` effect goes to the write-back executor (below). Its result feeds `afterWrite`, which produces the "Done" message or sends the customer back to fix a rejected pincode or date.
6. **Record.** Every step lands in the per-shipment timeline, and the event bus pushes it live to the console and the customer chat (SSE).

## Write-back: why there is never a double booking

```
key = dlv:{tenant}:{ndr_id}:{action}:{sha256(canonical payload)[:16]}
```

- The same key is used by HTTP retries (5xx, 429, timeouts), by the background retry worker, after a restart, and when an agent records the same outcome. The TMS dedupes on it.
- If retries run out, the executor **reads the shipment back**. If it already shows the outcome, the write is marked confirmed. Otherwise it's queued for background retry with the same key, and the customer is told "we're confirming" rather than "done".
- Because a _different_ payload is a different key, and the TMS accepts both, a local guard refuses a second re-attempt for the same AWB and anything but RTO after an RTO. Changes after a booking go to the desk.

## Safety by construction

| Requirement                            | Mechanism                                                                                                                                                                                                                                                                                |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PII never reaches third-party AI       | Rules first (the 453 eval conversations pass without any LLM call). `maskText` before any LLM call. `redactForLog` on every log line. API keys are redacted                                                                                                                              |
| No refunds, discounts or free delivery | Customers only see reviewed templates (`templates.ts`). A test scans every template in every language for promise phrasing                                                                                                                                                               |
| STOP                                   | Decided by rules first, and the LLM can never overrule it. If the rules find nothing in a message, the LLM fallback may still recognise an opt-out. Confirmed once, the opt-out is stored locally, then the TMS opt-out is called. Nothing is sent afterwards, by the bot or by an agent |
| Abuse                                  | A polite close with the desk number, no write-back, and no reply to further abuse                                                                                                                                                                                                        |

## Data model

`tenants` (one per TMS key) · `ndrs` (raw events, deduped on ndr_id) · `conversations` (state JSON, status, mode bot/human, timestamps for metrics) · `messages` · `timeline` (per AWB) · `writebacks` (one row per idempotency key: status, attempts, last error) · `optouts` (phone fingerprints, never raw numbers) · `llm_calls` (tokens and cost) · `brand_configs`.

## Deliberate trade-offs

- **Rules first, LLM second.** It's predictable, testable and free, and nothing about addresses leaves the box. The cost is maintaining phrase lists, which the adversarial eval set and the "unknowns" review keep honest.
- **Read-back before every write.** It costs one more message (about ₹0.12) and saves wrong reschedules, which are the most expensive error.
- **Single instance with an in-process mutex and event bus.** Right for a pilot (~1,000 NDRs/day). At scale, move to Postgres advisory locks and `LISTEN/NOTIFY` or Redis pub/sub.
- **Web chat instead of WABA.** The transport is isolated, so swapping it in later doesn't touch the agent.
