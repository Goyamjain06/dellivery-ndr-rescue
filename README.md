# Dellivery NDR Rescue

An AI agent that rescues failed cash-on-delivery shipments. When the TMS reports a failed delivery (NDR), it messages the customer on a WhatsApp-style chat in their language (English, Hinglish, Hindi or Tamil), fixes the problem (new slot, corrected address, switch to prepaid, or a confirmed return), reads it back, and writes the outcome to the TMS exactly once. The NDR desk watches every conversation live and can take over any of them.

**Results on the labelled data**, through the same HTTP hooks the evaluators use, against a mock TMS throwing 25% random 500s and losing 38% of committed-write responses:

| Set                                                                                   | Outcome accuracy (checked in TMS state) | Replied in the customer's language | Cost per rescued shipment |
| ------------------------------------------------------------------------------------- | --------------------------------------- | ---------------------------------- | ------------------------- |
| 300 sample conversations                                                              | **300 / 300**                           | **300 / 300**                      | **₹0.52**                 |
| 73 adversarial conversations (paraphrases, typos, mind changes, Sundays, corrections) | **73 / 73**                             | **73 / 73**                        | ₹0.59                     |
| 80 evaluator-style conversations (20 per language, multi-turn, all outcomes)          | **80 / 80**                             | **80 / 80**                        | ₹0.69                     |

Zero double bookings, zero messages after STOP, zero promises, and zero LLM calls needed on any set. See [docs/eval-report.md](docs/eval-report.md).

The rules were tuned on these sets, so expect less on unseen conversations: the last blind set, scored before anyone read it, came out at **75 / 80 (94%), up from 49 / 80 before this work**. How that was measured, and every problem found after the initial build, is in [docs/verification-log.md](docs/verification-log.md).

---

## Try it

|                            |                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------- |
| Ops console                | https://dellivery-ndr-rescue-z70z.onrender.com/                                                           |
| Simulate a failed delivery | Console → **Simulate a failed delivery**. A customer chat opens in a new tab; reply there as the customer |
| Health                     | `GET /healthz`                                                                                            |

### Test hooks (enabled with `EVAL_HOOKS_ENABLED=1`)

```bash
# start the conversation for a shipment's NDR, read from the TMS with your key
curl -X POST $URL/api/eval/conversations -H 'content-type: application/json' \
  -d '{"awb":"DLV…","tms_api_key":"tms_…"}'
# → {"conversation_id":"cv_…","messages":[{"text":"Hi Kavya 👋 This is Dellivery…"}]}

# deliver one customer message; returns after any TMS write-back has finished
curl -X POST $URL/api/eval/conversations/cv_…/messages -H 'content-type: application/json' \
  -d '{"text":"parso shaam theek hai"}'
# → {"messages":[{"text":"Confirm kar dein: … Sahi hai?"}]}
```

Extras (not part of the spec): `POST /api/eval/conversations/{id}/silence` simulates no reply (the first call sends the reminder, the second hands off to the desk), and `GET /api/eval/conversations/{id}` returns the transcript and timeline.

---

## Requirements map

|        | What                                                                                                                                                                                                              | Where                                                                                                                          |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **M1** | Discovery note                                                                                                                                                                                                    | [docs/discovery.md](docs/discovery.md)                                                                                         |
| **M2** | TMS client: retries with jittered backoff, a 28/min per-key limiter honouring `Retry-After`, pagination, timeouts, idempotent writes                                                                              | [src/tms/client.ts](src/tms/client.ts), [rateLimiter.ts](src/tms/rateLimiter.ts), [docs/tms-contract.md](docs/tms-contract.md) |
| **M3** | Agent: an opening per failure reason, replies in the customer's language and script, collects slot, address + pincode check + landmark, or prepaid, reads it back, one reminder, polite close on refusal or abuse | [src/agent/](src/agent) (`rules.ts`, `machine.ts`, `templates.ts`)                                                             |
| **M4** | Write-back: idempotency key per decision, read-back after lost responses, a guard against double re-attempts and re-attempts after RTO, full per-shipment timeline                                                | [src/core/writeback.ts](src/core/writeback.ts), `timeline` table                                                               |
| **M5** | Ops console: live queues with filters, conversation + shipping label + timeline, human takeover, agent-recorded outcomes, metrics (contacted, replied, rescued %, time to resolve, ₹/rescue)                      | [web/src/console/](web/src/console)                                                                                            |
| **M6** | Safety: PII masked before any LLM call and in all logs; customers only see reviewed templates (no refund or discount promises possible); STOP → TMS opt-out, local suppression, silence                           | [src/core/pii.ts](src/core/pii.ts), [templates.ts](src/agent/templates.ts)                                                     |
| **G1** | Eval harness on the 300 samples + 73 adversarial + 80 evaluator-style cases, outcome accuracy checked in TMS state, ₹ per rescued shipment                                                                        | [eval/run.ts](eval/run.ts)                                                                                                     |
| **G2** | Per-brand tone (friendly/formal), allowed actions, languages, support number, auto-contact                                                                                                                        | Console → Brand settings, [src/core/brands.ts](src/core/brands.ts)                                                             |
| Bonus  | Pincode serviceability check before every address read-back; replies in Hindi (Devanagari) and Tamil script                                                                                                       | `orchestrator.checkPincode`, `templates.ts`                                                                                    |

## How it works

```
TMS NDR feed ──poll (tail-first)──┐
TMS webhook ──────────────────────┤
                                  ▼
                           Orchestrator ──► Rules NLU (4 languages) ──(unclear only, masked)──► LLM
customer chat ◄──────────►  │                     │
eval hooks    ◄──────────►  │              State machine (pure) ──► reviewed templates
ops console   ◄── SSE ────  │                     │
                            └──► Write-back executor ──► TMS client ──► TMS
                                 (idempotency key, read-back, guards)
```

- **Rules first, LLM second.** Every safety decision (STOP, abuse, discount) and every address is handled locally. The LLM (Gemini free tier by default, any OpenAI-compatible endpoint) only classifies messages the rules can't, after masking.
- **Nothing is written without a yes.** Each outcome is read back in the customer's language. Corrections during the read-back ("make it afternoon", "sorry, 411021") update it.
- **Exactly-once writes.** `dlv:{tenant}:{ndr}:{action}:{payload-hash}` is sent as `Idempotency-Key` on every retry. If retries run out, we read the shipment back before deciding. Probing showed the TMS accepts a second booking under a new key, so we refuse it locally.

More detail: [ARCHITECTURE.md](ARCHITECTURE.md).

## Run locally

Requires Node 22.

```bash
npm install
cp .env.example .env               # optional
npm run build:web                  # builds the console into web/dist (served by the API)

# fully offline, against the built-in mock TMS:
TMS_BASE_URL=mock TMS_API_KEY=local EVAL_HOOKS_ENABLED=1 npm run dev
# → http://localhost:8080   (console)   ·   npm run seed:demo  fills it with conversations

# against the real sandbox:
curl -X POST https://d2fx6o52qv8n2b.cloudfront.net/v1/sandbox/tenants -H 'content-type: application/json' -d '{"name":"me"}'
TMS_API_KEY=tms_… EVAL_HOOKS_ENABLED=1 npm run dev
```

For UI work: `npm run dev` (API on :8080) plus `npm run dev:web` (Vite on :5173, proxies `/api`).

## Tests and eval

```bash
npm test                    # 315 tests: rules, state machine, robustness, TMS client, write-back, PII, e2e hooks with a faulty TMS
npm run eval                # 300 sample conversations → docs/eval-report.md
npm run eval -- --set hard  # 73 adversarial conversations
npm run eval -- --set hidden  # 80 evaluator-style conversations
npm run eval -- --llm       # same, with the LLM fallback enabled (needs LLM_API_KEY)
npm run typecheck && npm run format:check
npm run smoke:live -- --url https://<deployment>   # 7 flows against the REAL TMS sandbox, checked in TMS state
```

## Deploy (Render, free)

1. Push this repo to GitHub.
2. Render → **New → Blueprint** → pick the repo. `render.yaml` creates the web service (Docker). The database is external, because Render's free Postgres expires after 30 days.
3. Fill the prompted values: `DATABASE_URL` (a hosted Postgres such as Neon; the pooled connection string with `sslmode=require` works), `TMS_API_KEY` (create one as above), `LLM_API_KEY` (free key from Google AI Studio, optional), `CONSOLE_TOKEN` (leave empty for an open demo console).
4. Optional: set the repo variable `DEPLOY_URL` so `.github/workflows/keepalive.yml` keeps the free instance awake.

Any Docker host works: `docker build -t ndr-rescue . && docker run -p 8080:8080 --env-file .env ndr-rescue`.

## Configuration

See [.env.example](.env.example). The main settings: `TMS_BASE_URL` (`mock` for offline), `TMS_API_KEY`, `DATABASE_URL` (empty = embedded Postgres), `EVAL_HOOKS_ENABLED`, `LLM_*`, `CONSOLE_TOKEN`, `REMINDER_AFTER_MIN` / `HANDOFF_AFTER_REMINDER_MIN`, `AUTO_CONTACT_NEW`, `BACKFILL_ON_BOOT`.

## Project layout

```
src/
  tms/        client (limiter, retries, pagination), types, mock TMS with fault injection
  agent/      lang detection, rules NLU, LLM fallback, state machine, templates
  core/       orchestrator, write-back executor, ingest, scheduler, metrics, PII, brands
  db/         schema + repository (Postgres or embedded PGlite)
  api/        HTTP: eval hooks, customer chat, ops console, webhook, SSE
web/src/      ops console + customer chat (React)
eval/         eval harness
fixtures/     pilot pack data + adversarial and evaluator-style conversations
docs/         discovery, TMS contract, eval reports, verification log, walkthrough prep
```

## Known limits

- The channel is a WhatsApp-style web chat; plugging in the WhatsApp Business API is a transport adapter.
- Outbound voice for non-responders is not built; silent customers go to the desk after one reminder.
- Single instance (in-process lock and event bus). That's enough for pilot volume. Multi-instance needs Postgres advisory locks and `LISTEN/NOTIFY`.
- RTO-rate and re-attempt-success goals need courier delivery outcomes, which the sandbox doesn't expose. The report shows proxies and says so.
