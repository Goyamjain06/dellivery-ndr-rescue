# Walkthrough prep

## 1. Role-play: explaining a wrong reschedule to Ritu

> **Situation:** A customer in Pune wrote "kal nahi, parso shaam aana". The agent booked _tomorrow_ evening. The courier went, nobody was home, and the shipment is now on its second failed attempt.

**What I'd say:**

"Ritu, one of yesterday's reschedules was wrong, and it's on us. The customer said 'not tomorrow, day after tomorrow evening'. We booked tomorrow. The courier went to an empty house, and the shipment is now on its second failed attempt.

What I've already done: I re-booked it for today evening through the desk, by hand, with Fatima's team confirming with the customer on chat. Nothing went back to the brand.

How it happened: our date reader took the first date word in the message instead of the one the customer actually asked for. The read-back step should have caught it, but the customer replied 'haan' without reading closely.

What changes today: the date reader now uses the last date mentioned, and 'kal nahi' style negations are tested in all four languages. That case and its variations in all four languages are now permanent tests that run before every deploy. The read-back now leads with the weekday and date ('Wednesday, 23 Dec') rather than just 'parso'. I also checked every reschedule from the last 7 days against its transcript: this was the only one.

What I'd like from you: permission to keep the 50-a-day transcript audit running through the pilot, so we hear about the next one from our audit and not from a courier."

_Principles: own it first, lead with the customer impact and the fix already made, then the cause in plain words, then the systemic change and the evidence it's contained. No jargon, no blame on the customer or the TMS._

## 2. Scoping trade-offs I made

| Chose                                        | Over                                  | Because                                                                                              |
| -------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Rules-first NLU + masked LLM fallback        | LLM-first agent                       | Legal's PII line, predictability for brands, ~₹0 cost, and testability. The LLM covers the long tail |
| Templates for every customer-facing sentence | Generated replies                     | A model can't promise a refund if it never writes to the customer                                    |
| Read-back + explicit yes before every write  | Writing on first understanding        | A wrong reschedule costs more than one extra message                                                 |
| Changes after a booking go to the desk       | Bot re-booking                        | A second booking is the exact incident from last quarter                                             |
| Web chat channel                             | Real WhatsApp                         | WABA verification takes weeks. The transport is swappable                                            |
| Backlog waits for the desk at go-live        | Messaging all 2,000 open NDRs at once | No surprise messages about week-old deliveries. Desk capacity for the hand-offs                      |
| Single service + Postgres                    | Queues and microservices              | Pilot volume. Fewer moving parts to break on Friday                                                  |

## 3. What I'd measure in week 1

See the last section of `discovery.md`: time to first contact, reply rate by language, the wrong-write audit (target 0), hand-off reasons, the unknown-message review loop, cost per rescue, and RTO vs a control group.
