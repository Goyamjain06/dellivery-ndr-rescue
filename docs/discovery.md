# Discovery note: NDR rescue pilot

_Inputs: Ritu's brief, the kick-off call (Ritu, Karan, Fatima), 2,000 sandbox NDRs, 300 labelled conversations, and direct probing of the TMS sandbox._

## Users

| Who                                                                                                           | What they need from this                                                                                                      |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **COD customer** (north India mostly Hinglish in Roman script; UP/Bihar often Hindi script; Tamil Nadu Tamil) | Fix the failed delivery in one or two messages, in their language, with no runaround. Never be messaged again after STOP.     |
| **NDR desk** (Fatima's team, 40 people, Gurugram)                                                             | Stop cold-calling from a spreadsheet. See every conversation live, take over any of them, and only handle what the bot can't. |
| **Ops head** (Ritu)                                                                                           | A lower RTO rate, proof of rescue, and a cost-per-rescue number finance accepts (her line is ₹10).                            |
| **TMS team** (Karan)                                                                                          | Nobody breaks the sandbox, and no shipment is ever re-attempted twice.                                                        |
| **Brands**                                                                                                    | No promises made in their name (refunds, discounts, free delivery), and their tone respected.                                 |

## Today's process

Courier marks an NDR → it lands in a spreadsheet → an agent calls → **about 35% are reached**, usually after the courier has already marked the shipment for return → the agent types the fix into the TMS by hand. Each RTO costs the brand ₹150–200 in two-way freight. 18% of COD orders fail on the first attempt, and pilot brands sit at a 31% RTO rate.

**Why it fails:** contact is too late, by voice, at a bad time, in the wrong language, and the write-back depends on a person retyping it. Last quarter a vendor retried a reschedule and a courier got the same shipment twice.

## What the pilot changes

The TMS NDR feed is polled, with the webhook as a speed-up because it drops events. Within one poll cycle the agent messages the customer in their language. It understands the reply, reads the outcome back, gets a yes, and writes it to the TMS exactly once. The desk works only the exceptions.

## Success metrics

| Metric                 | Baseline      | 4-week goal   | How it's measured here                                                                                                        |
| ---------------------- | ------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| RTO rate, pilot brands | 31%           | **< 24%**     | Needs courier delivery outcomes (not in the sandbox). The proxy until then is the share of contacted NDRs that end in an RTO. |
| Re-attempt success     | unknown       | **> 70%**     | Needs the result of the courier's next attempt. It is wired as a follow-up metric.                                            |
| Median time to resolve | hours to days | **< 2 h**     | First message → TMS write (`resolved_at − first_contact_at`)                                                                  |
| Reach                  | ~35%          | ≥ 60% replied | `replied / contacted`                                                                                                         |
| Rescued                | –             | tracked       | Re-attempt, corrected address or prepaid switch written to the TMS, divided by contacted                                      |
| Cost per rescue        | –             | **≤ ₹10**     | (WhatsApp messages × ₹0.115 + LLM spend) ÷ rescued. Currently **₹0.52** on the sample set                                     |
| Safety                 | –             | 0             | Double bookings, promises made, messages sent after STOP, PII in LLM prompts                                                  |

## Scope (pilot)

- Five failure reasons → four fixes: re-attempt slot (today to 3 days ahead, never Sunday, morning/afternoon/evening), corrected address (house, landmark, pincode checked for serviceability first), switch to prepaid (the TMS sends the link), RTO when the customer insists.
- English, Hinglish, Hindi and Tamil, replying in the customer's script. One reminder, then hand-off to the desk. STOP calls the TMS opt-out. Abuse gets a polite close.
- TMS integration: per-key rate limiting, retries with backoff, pagination, idempotent writes that survive lost responses, plus our own guards against a double re-attempt and against a re-attempt after an RTO.
- Ops console: live queues, the full conversation, human takeover, agents recording outcomes through the same idempotent write path, a per-shipment timeline, and a pilot report.
- Per-brand settings: tone, allowed actions, languages and support number.

## Not in scope (and why)

- **Real WhatsApp Business API.** It needs Meta business verification and approved templates (2–3 weeks). The channel is a WhatsApp-style web chat behind a thin interface, so swapping in WABA is a transport change only.
- **Outbound voice for non-responders.** The hand-off to the desk covers it in the pilot.
- **Changing a booking after it's written.** That goes to the desk. A bot-initiated second booking is exactly the incident the TMS team fears.
- **Refunds or discounts in any form,** by design rather than as a limitation.
- **Payment links.** The TMS sends them; we only switch the payment mode.

## Risks and mitigations

| Risk                                  | Mitigation                                                                                                                                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Double re-attempt (courier penalised) | Deterministic `Idempotency-Key` per NDR+action+payload, reused on every retry and restart. Read-back verification when the response is lost. A local guard blocks a second, different re-attempt, because the TMS doesn't. |
| Wrong reschedule (misheard date)      | Every outcome is read back in the customer's language and written only on an explicit yes. Dates are resolved in IST, and the last date mentioned wins ("kal ghar pe nahi tha, aaj shaam aao").                            |
| Promise made in the brand's name      | Customers only ever see reviewed templates. The LLM classifies and never writes a reply. Discount and refund requests get a fixed "can't offer that" plus real options.                                                    |
| PII leak to a third-party AI          | Rules handle ~100% of the samples with no LLM call. When the LLM is used, phones, pincodes, house numbers, address parts and names are masked first. Logs are redacted.                                                    |
| Messaging after STOP                  | STOP is decided by rules first, and the LLM can never overrule it. The opt-out is stored locally before the TMS call, and every later message is dropped.                                                                  |
| TMS flakiness and rate limits         | 28/min per-key limiter, `Retry-After` honoured, backoff with jitter, and a background retry queue. The poller reads only the tail of the feed (~2 requests per cycle, not 40).                                             |
| Wrong language                        | Language is detected per message, script-aware, and falls back to the conversation's language for "ok" or "STOP".                                                                                                          |
| Customers distrust a chat link        | The bot uses the brand's name and item, never asks for an OTP, card or UPI PIN, and says so up front.                                                                                                                      |

## Week 1 of a real rollout: what I'd watch daily

1. **Reach and speed:** % contacted within 30 minutes of the NDR, reply rate by language and reason.
2. **Correctness:** sample 50 resolved conversations a day and check the TMS state against the transcript. Target 0 wrong writes. Track the TMS 422s (bad date or pincode) that reach the write step.
3. **Hand-off load:** % going to the desk and why (no reply, stuck, asked for a person), so the desk can be re-staffed.
4. **Unknowns:** messages the rules couldn't classify, reviewed daily and fed back as rules or tests. This is the main improvement loop.
5. **Money:** cost per rescue, and RTO for pilot brands vs a matched control group of brands.
