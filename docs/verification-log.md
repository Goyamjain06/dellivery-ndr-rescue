# Verification log

What was found and fixed after the initial build. Each entry: symptom → root cause → fix → how it was verified.

## 1. Four TMS client tests failing

- **Symptom:** the rate-limit tests ran until they died with `Invalid array length`.
- **Root cause:** the tests faked `sleep` but the limiter still read the real clock, so simulated waiting never moved time forward and it looped forever.
- **Fix:** the client takes an injectable `now`, and the tests drive one fake clock for both. The assertion got stricter: it now checks the client really waits out `Retry-After`.
- **Verified:** full test suite, locally and in CI.

## 2. `.env` was not loaded

- **Symptom:** the app ignored `TMS_API_KEY` and `LLM_API_KEY` set in `.env`.
- **Root cause:** nothing read the file. Node doesn't load `.env` on its own.
- **Fix:** `process.loadEnvFile` at start-up, and Node 22+ in `engines`.
- **Verified:** started from a clean shell, then ran `smoke:live` against the real TMS sandbox (7/7).

## 3. The database would have expired before the end of the evaluation

- **Symptom:** none yet. Found by checking the hosting limits against the 31 January date.
- **Root cause:** Render's free Postgres is deleted after 30 days.
- **Fix:** external Postgres through `DATABASE_URL`. Neon was ruled out: the scheduler queries the database all day, which would use up the free plan's monthly compute hours. The deployment uses Supabase through its session pooler, with TLS and a small connection pool.
- **Verified:** `smoke:live` through a local TLS PgBouncer, then 7/7 on the deployment after the switch.

## 4. A dropped idle database connection could crash the app

- **Symptom:** never seen in production. Found in code review.
- **Root cause:** hosted poolers close idle connections. The Postgres pool reports that as an `error` event, and Node exits when nobody listens for it.
- **Fix:** an error listener that logs it. The pool opens a new connection for the next query.
- **Verified:** restarted the pooler underneath the running app. It stayed up and kept serving.

## 5. Wrong `TMS_BASE_URL` on Render

- **Symptom:** the deployment didn't load shipments. The boot log said `polling: false`, which led us to the environment settings.
- **Root cause:** a configuration mix-up. `TMS_API_KEY` was missing, which is what `polling: false` reports, and `TMS_BASE_URL` had been given the key instead of the URL.
- **Fix:** corrected both variables on Render. No code change.
- **Verified:** the first poll loaded all 2,000 NDRs, and `smoke:live` passed 7/7 on the deployment.

## 6. Conversations the agent had never seen

The sample and adversarial sets were at 100%, but the rules had been written while looking at them. So we wrote 80 new conversations before changing any code ([hidden_like_conversations.jsonl](../fixtures/hidden_like_conversations.jsonl): 20 per language, all five failure reasons, every outcome). We also had four blind sets written, and scored each one before reading it.

| Set                | Before (submitted build) | After     |
| ------------------ | ------------------------ | --------- |
| 300 sample         | 300 / 300                | 300 / 300 |
| 73 adversarial     | 73 / 73                  | 73 / 73   |
| 80 evaluator-style | 40 / 80 (50%)            | 80 / 80   |

| Blind set, first score                     | Before        | After             |
| ------------------------------------------ | ------------- | ----------------- |
| 1 (60), after the first fixes              | 40 / 60 (67%) | 52 / 60 (87%)     |
| 2 (80), after more fixes                   | 41 / 80 (51%) | 76 / 80 (95%)     |
| 3 (80), after confirmation was made strict | 48 / 80 (60%) | 66 / 80 (83%)     |
| **4 (80), just before the final fixes**    | 49 / 80 (61%) | **75 / 80 (94%)** |

**Blind set 4 is the fairest estimate for unseen conversations.** The 100% scores aren't, because the rules were fixed against those sets. After scoring, the misses in each blind set were fixed too. No label was changed to make a case pass. The blind sets were machine-written and no native speaker has reviewed them, so they aren't in the repo.

| Symptom                                                                               | Root cause                                                             | Fix                                                                                  |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| "after 6", "सात बजे के बाद" not understood                                              | Clock times needed am/pm                                               | Clock times read in all four languages, with delivery hours deciding am or pm        |
| "subah nahi, shaam ko" booked the wrong slot                                          | Ruled-out days and slots still counted                                 | Negated, unavailable and past-tense mentions are skipped                             |
| Spoken Tamil and Hindi spelling variants missed                                       | Only textbook forms were listed                                        | Spelling folding, native digits and spoken forms                                     |
| "I never refused", "cancel mat karna" treated as a refusal                            | The refusal word matched without its negation                          | Denied refusals are removed before refusal is checked                                |
| Opt-outs, insults, refusals and payment requests missed when reworded                 | Narrow phrase lists                                                    | Broader patterns, with counter-examples as tests                                     |
| "ok it should be 17/2 …" saved with the lead-in; 17/2 read as a date                  | Lead-ins weren't stripped, and address numbers reached the date reader | General lead-in rule; numbers in an address are not dates or times                   |
| "9B not 9A" ignored at the read-back                                                  | Only full addresses counted as corrections                             | The one house number that changed is swapped, then read back again                   |
| Landmark saved as "X ke saamne", or "near -" shown                                    | Position words kept; the empty landmark was printed                    | Landmark parser; the reply leaves out a missing landmark                             |
| "yes, tomorrow evening" read back again, "no thanks, take it back" cancelled a return | Any detail counted as a change, any "no" as a no                       | The answer is compared with exactly what was read back                               |
| "What's the courier's number?" and "how much?" counted as not understood              | No answer for side questions                                           | Two new reviewed templates, then the open question again                             |
| A discount request with a delivery day lost the day                                   | The discount reply ended the turn                                      | It declines the discount, keeps the day and still asks for a yes                     |
| Roman-script address switched a Hindi chat to English                                 | An address counted as English                                          | Addresses no longer change the language                                              |
| With Gemini on, "sorry, I was in a meeting" was handed to the desk                    | The model labelled an excuse as asking for a person                    | An explicit "excuse" label, and stricter definitions for anything that ends the chat |

### What the evals missed

With every eval green, an independent review of the change, before it was pushed, still found serious mistakes. Eval customers mostly cooperate, so the sets had few objections at the read-back.

| Symptom                                                                    | Root cause                                                                   | Fix                                                                                                      |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| "no need to cancel it" or "why return it" confirmed the return             | Any refusal word counted as a yes to the return                              | Negated, questioned or mistaken refusals never confirm                                                   |
| "yes but tomorrow I'm not available" confirmed tomorrow                    | The ruled-out day was dropped silently, leaving only the "yes"               | Ruled-out days and slots are remembered, and disagree with the booking                                   |
| "ok but the address is different", "yes but pincode is wrong" were written | A yes anywhere in the message was enough (partly in the submitted build too) | One gate for every write: a yes next to a negation, question, "but" or "wrong" makes the agent ask again |
| "online payment failed" switched the order to prepaid                      | Any mention of online payment counted as a yes                               | Only a clear yes or a request such as "send the link" confirms                                           |
| "I never got any message" opted the customer out for good                  | Broad opt-out patterns also matched stories                                  | Broad patterns don't apply to stories or to messages that ask for delivery                               |
| "yes 9A ring bell 2 times" changed the house to 2                          | Any second number replaced the house number                                  | Only with a correction word, and never for floors, times or counts                                       |

The strict gate first rejected some genuine yeses as well ("haan bhai, main wait kar raha hu"). Blind set 3 showed that, and harmless remarks after a yes are now recognised.

**How it was verified:** a unit test for each cause in [tests/robustness.test.ts](../tests/robustness.test.ts), using different wordings from the fixtures; every eval set, with the sample and evaluator-style sets also run with Gemini on; and a time limit on very long repeated input, because the new rules use many patterns. 192 short exchanges built from the review findings check what must and must not be written; the main ones are in the unit tests.

**Still true:** Gemini's free tier limits calls per minute. When it refuses or fails, the agent asks the customer to rephrase, and hands over to the desk if that doesn't help.

## 7. On Sundays the agent didn't offer Monday

- **Symptom:** checking the new version on the live site on a Sunday, the agent offered "day after tomorrow or Wed" and left out tomorrow. Asking for tomorrow still worked.
- **Root cause:** Sunday is already left out of the bookable days, and the step that drops today in the evening then removed the first remaining day. The evals couldn't show it, because their clock always starts on a Monday.
- **Fix:** that step now removes today by date, not by position.
- **Verified:** unit tests for Sunday, a late Monday evening and Saturday, then on the live site.

## 8. Evals: a random CI failure, and wrong outcomes that didn't fail CI

- **Symptom:** a CI run crashed while starting a conversation and passed when repeated. In 30 local runs, one conversation failed because its write was still pending, yet that run exited successfully.
- **Root cause:** the evals inject random 500s and lost responses, and now and then those use up all of the client's retries. In production the scheduler finishes such a write later, but the harness never ran that job. Separately, the harness only printed failures and never returned an error code.
- **Fix:** a start that fails with `503 tms_unavailable` is repeated once, and pending writes are finished by the same background job as in production. Both are counted in the output. Any other error, wrong outcome or wrong language now fails the run.
- **Verified:** repeated local runs, some with far more faults than CI uses, a deliberately wrong label (the run fails, as it should), and repeated CI runs on the same commit.

## 9. Gemini rate limits

- **Symptom:** testing in quick bursts got `429` from the free tier, and the agent asked the customer to rephrase straight away.
- **Root cause:** the fallback made a single attempt.
- **Fix:** one retry after a `429` or `503`. It waits for `Retry-After`, capped so that both calls fit within `LLM_TIMEOUT_MS`. The console timeline shows a single `LLM_RATE_LIMITED` event for the message.
- **Verified:** unit tests for the wait, the cap, the single retry and the timeline event.

## 10. `/healthz` looked empty, then showed only 28 shipments

- **Symptom:** after a deploy `lastPoll` was `null` for about four minutes. Later it showed `seen: 28` instead of about 2,000.
- **Root cause:** nothing was broken. The first scan reads all 41 pages at the TMS rate limit and only reported when finished. Later polls read just the newest page and replaced that report.
- **Fix:** `/healthz` also shows `lastFullPoll` and, while a scan is running, `pollInProgress`.
- **Verified:** unit test, then on the live site.
