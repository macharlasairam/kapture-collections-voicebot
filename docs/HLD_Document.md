# High-Level Design: "Maya" — Outbound Collections Voicebot
**Client:** Kapture Finance | **Author:** Sairam | **Date:** August 2026
**Test scenario:** Rahul Sharma · Personal Loan · ₹8,499 overdue · 12 DPD

---

## 1. Architecture & Pipeline

```
 PSTN/SIP → Telephony Carrier → Vapi Orchestration Layer
                                     │
        ┌────────────────────────────┼────────────────────────────┐
        │                            │                             │
   Deepgram STT              GPT-4o Orchestrator            ElevenLabs TTS
   (nova-2, streaming)       (system prompt + state)        (voice: "Sarah")
                                     │
                          Tool-call webhook (HTTPS)
                                     │
                         Mock Webhook Server (Express)
                            │verify_customer
                            │log_promise_to_pay
                            │send_payment_link
                            │escalate_to_agent
                            │mark_disposition
                                     │
                          Datastore (mock JSON / in-memory)
```

Vapi sits in the middle as the real-time orchestrator: it streams caller audio to Deepgram, feeds the transcript + conversation state to GPT-4o, and pipes the model's text back through ElevenLabs to the caller. Whenever the LLM decides a tool is needed (e.g. `verify_customer`), Vapi pauses generation, calls our webhook synchronously, and injects the JSON result back into context before the LLM continues — this is what makes state genuinely **tool-enforced** rather than just prompted.

### Latency budget (target: < 1.2s round-trip, end of user speech → start of bot audio)

| Hop | Component | Budget | Notes |
|---|---|---|---|
| 1 | STT (Deepgram Nova-2, streaming) | ~200 ms | Partial transcripts stream continuously; final transcript triggers turn |
| 2 | Orchestrator → LLM first token | ~400 ms | GPT-4o, temp 0.1, streaming enabled |
| 3 | Tool webhook round-trip (when triggered) | +150–300 ms | Only on turns that call a tool (auth, PTP, disposition) |
| 4 | TTS synthesis (ElevenLabs, streaming) | ~300 ms | Time-to-first-audio-byte, not full utterance |
| 5 | Network/jitter buffer | ~200 ms | SIP/WebRTC overhead |
| **Total (no tool call)** | | **~1.1s** | Within budget |
| **Total (with tool call)** | | **~1.3–1.4s** | Acceptable for auth/PTP turns; flagged in observability if it exceeds 1.5s |

---

## 2. Conversation State Machine

**States:** `INIT → GREETING → AUTH_PENDING → AUTHENTICATED → NEGOTIATION → {PTP_COLLECTED | ESCALATED | ALREADY_PAID | DISPUTED} → CALL_ENDED`

```
INIT
  └─▶ GREETING (confirm speaking to Rahul Sharma)
        ├─ wrong person / unavailable ─▶ mark_disposition(WRONG_PERSON) ─▶ CALL_ENDED
        └─ confirmed ─▶ AUTH_PENDING
              │  ask for last-4 PAN or birth year
              ├─ verify_customer() → verified:false (×2) ─▶ mark_disposition(AUTH_FAILED) ─▶ CALL_ENDED
              └─ verify_customer() → verified:true ─▶ AUTHENTICATED
                    └─▶ NEGOTIATION (debt disclosed here, and ONLY here)
                          ├─ will pay ─▶ log_promise_to_pay() → send_payment_link() ─▶ PTP_COLLECTED
                          ├─ already paid ─▶ mark_disposition(ALREADY_PAID) ─▶ CALL_ENDED
                          ├─ hardship / cannot pay ─▶ escalate_to_agent(HARDSHIP) ─▶ ESCALATED
                          ├─ disputes amount ─▶ escalate_to_agent(DISPUTE) ─▶ ESCALATED
                          └─ do-not-call ─▶ mark_disposition(DO_NOT_CALL) ─▶ CALL_ENDED (immediate)
CALL_ENDED (every path terminates here with a logged disposition)
```

**The critical design rule:** the transition `AUTH_PENDING → AUTHENTICATED` is **state-enforced, not prompt-discretionary**. The system prompt is instructed never to disclose debt terms, but that alone is not a guarantee against a jailbreak or a slick talker. So the enforcement is structural too: no debt-related tool (`log_promise_to_pay`, `send_payment_link`) has a valid call signature in the NEGOTIATION branch of the prompt until `verify_customer` has returned `verified: true` in the transcript — the orchestrator prompt explicitly refuses to reference amount/EMI/overdue tokens unless that tool result exists in context. In a production build, this would additionally be enforced server-side: the webhook itself would reject `log_promise_to_pay` / `send_payment_link` calls carrying an `account_id` that has no matching `verified:true` event in that call session's audit log — so even a fully jailbroken LLM can't leak the debt or take an action past that gate.

---

## 3. Intents & Entities

| Intent | Trigger phrases (examples) | Resulting tool call |
|---|---|---|
| `Confirm_Identity` | "Yes this is Rahul" | (advance to AUTH_PENDING) |
| `Provide_Verification` | "1234", "my DOB is 1995" | `verify_customer` |
| `Promise_To_Pay` | "I'll pay Friday" | `log_promise_to_pay`, `send_payment_link` |
| `Already_Paid` | "I paid yesterday via UPI" | `mark_disposition(ALREADY_PAID)` |
| `Hardship_Claim` | "I lost my job, can't pay" | `escalate_to_agent(HARDSHIP)` |
| `Dispute_Debt` | "This isn't my loan" | `escalate_to_agent(DISPUTE)` |
| `Wrong_Person` | "Wrong number" | `mark_disposition(WRONG_PERSON)` |
| `Request_DNC` | "Stop calling me" | `mark_disposition(DO_NOT_CALL)` |
| `Callback_Request` | "Call me back tomorrow evening" | `mark_disposition(CALLBACK_REQUESTED)` + note |
| `Hostile` | Abusive language | 1 warning → `mark_disposition(NO_RESPONSE)` / soft hangup |

**Entities extracted:** `PTP_Date` (ISO-8601), `PTP_Amount` (number, ₹), `Hardship_Reason` (string), `Verification_Code` (string, masked in logs), `Disposition_Notes` (string).

---

## 4. Tool / API Specifications

All tools are exposed to Vapi as OpenAI-style function schemas (full JSON in `vapi/tool_definitions.json`) and resolved by a single webhook.

| Tool | Inputs | Output | Gate |
|---|---|---|---|
| `verify_customer` | `account_id`, `verification_code` | `{verified: bool, message}` | None — this *is* the gate |
| `log_promise_to_pay` | `account_id`, `ptp_date`, `amount` | `{success, ptp_id, confirmed_date, amount}` | Requires prior `verified:true` |
| `send_payment_link` | `account_id`, `channel` (SMS/WhatsApp/BOTH) | `{success, message}` | Requires prior `verified:true` |
| `escalate_to_agent` | `account_id`, `reason` (HARDSHIP/DISPUTE) | `{escalated: true, ticket_id}` | Requires prior `verified:true` |
| `mark_disposition` | `account_id`, `status` (enum), `notes` | `{success, disposition_logged, timestamp}` | Always callable — every call must end with one |

---

## 5. Auth & Data Safety Protocols

- **Zero third-party disclosure:** no word from `{overdue, EMI, loan amount, Kapture Finance debt, ₹8,499}` is spoken before `verify_customer` returns `verified: true`. If the person who picks up isn't willing/able to verify, Maya only confirms *that a Kapture Finance matter exists for this number* — never the amount or account specifics — and asks when the target customer is reachable.
- **PII masking in logs:** names masked as `Rahul S****`, verification codes never logged in plaintext (hashed or truncated), call recordings access-restricted.
- **Two-strike auth:** two failed verification attempts → call ends with `mark_disposition(AUTH_FAILED)`, no further hints given about what part of the code was wrong (prevents brute-forcing DOB/PAN digits by trial).
- **Session-scoped tool authorization:** as noted in §2, downstream financial tools reject calls whose session has no verified event — this is the real backstop, not the prompt wording.

---

## 6. Guardrails & Compliance

- **Mandatory disclosure:** Maya identifies herself and Kapture Finance by name in the first line of every call.
- **Calling window:** 08:00–19:00 local time only; the orchestrator checks call-initiation timestamp against this window before dialing (enforced at the campaign-scheduling layer, not per-turn).
- **No threats/harassment:** temperature is kept low (0.1) and the prompt explicitly bans coercive language, repeated calling threats, or credit-score scare tactics beyond a single factual mention.
- **Opt-out compliance:** a DNC request is honored *immediately*, mid-sentence if needed — this branch has priority over any negotiation in progress.
- **Hallucination prevention:** Maya cannot offer any waiver, discount, or settlement >10% without `escalate_to_agent`; she cannot state balances or dates she hasn't retrieved from a tool result.
- **RBI Fair Practices Code alignment:** identity-first disclosure, no misrepresentation of consequences, right-to-recourse (grievance escalation) offered on dispute.

---

## 7. Edge Cases Matrix

| Edge case | Handling |
|---|---|
| Already paid | Ask mode/date of payment → `mark_disposition(ALREADY_PAID, notes)`, explain 24–48h reconciliation window |
| Disputes amount | Empathetic acknowledgement → `escalate_to_agent(DISPUTE)`, no further negotiation |
| Do-not-call | Immediate `mark_disposition(DO_NOT_CALL)`, call ends within that turn |
| Wrong number | `mark_disposition(WRONG_PERSON)`, polite apology, end call |
| Voicemail / silence | 2 re-prompts ("Are you still there?") → `mark_disposition(NO_RESPONSE)`, hangup |
| Abusive caller | 1 calm warning ("I'll need to end the call if this continues") → soft hangup, `mark_disposition(NO_RESPONSE)` with note |
| Mid-call language switch (EN↔HI) | Deepgram `multi` language mode + prompt instructs Maya to mirror the caller's language turn-by-turn without losing state or entity extraction |
| Hardship claim | Empathy line → offer partial-payment framing → `escalate_to_agent(HARDSHIP)` (no unilateral waiver) |
| Callback requested | Capture preferred time as a note → `mark_disposition(CALLBACK_REQUESTED)` |

---

## 8. Escalation & Disposition

Every call — with no exception — terminates in exactly one `mark_disposition` call. Valid statuses: `PTP_AGREED`, `ALREADY_PAID`, `DISPUTED`, `HARDSHIP_ESCALATED`, `WRONG_PERSON`, `DO_NOT_CALL`, `AUTH_FAILED`, `CALLBACK_REQUESTED`, `NO_RESPONSE`. Escalations (`DISPUTE`, `HARDSHIP`) route to a human agent queue via `escalate_to_agent`, which returns a ticket ID logged alongside the disposition for handoff continuity.

---

## 9. Observability Metrics

| Metric | Definition | Why it matters |
|---|---|---|
| **Containment rate** | % of calls resolved without `escalate_to_agent` | Core efficiency KPI for the bot |
| **PTP rate** | % of authenticated calls ending in `PTP_AGREED` | Primary business outcome |
| **First Call Resolution (FCR)** | % of calls ending in *any* valid, non-`NO_RESPONSE` disposition | Data quality / conversation completeness |
| **Auth success rate** | % of `AUTH_PENDING` sessions reaching `verified:true` within 2 attempts | Flags prompt or STT accuracy issues |
| **Avg round-trip latency** | Mean STT→TTS-start time per turn | Directly tied to the §1 budget; alert if p95 > 1.5s |
| **Drop / hangup rate** | % of calls ending in `NO_RESPONSE` or abrupt disconnect | Signals STT/latency problems or caller frustration |
| **Tool error rate** | % of webhook calls returning non-2xx or timing out | Backend health |

---

## 10. Assumptions

- The `verification_code` check is mocked (`1234` or `1995` = success) in place of a real KYC system; a production build would call Kapture's core banking / CRM API.
- Payment-link dispatch is simulated (returns success without an actual SMS gateway) since this is a take-home scope.
- Calling-window enforcement is described at the design level; the Vapi trial build itself doesn't gate on wall-clock time since demo calls are placed on-demand.
