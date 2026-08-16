# Kapture Collections Voicebot — "Maya"

An outbound collections voice agent for Kapture Finance, built on Vapi.ai. Maya calls a customer with an
overdue EMI, authenticates them before disclosing anything, negotiates a promise-to-pay, and handles
already-paid / dispute / do-not-call / hardship paths gracefully.

**Test scenario:** Rahul Sharma · Personal Loan · ₹8,499 overdue · 12 days past due.

## Repo layout

```
kapture-collections-voicebot/
├── README.md
├── docs/
│   ├── HLD_Document.md / .docx    # full design doc
│   ├── System_Architecture.png    # pipeline diagram
│   └── state_machine.png          # conversation state diagram
├── vapi/
│   ├── system_prompt.txt          # production Vapi system prompt
│   └── tool_definitions.json      # tool/function JSON schemas
├── mock-server/
│   ├── server.js                  # Express webhook implementing the 5 tools
│   ├── package.json
│   └── .env.example
└── tests/
    └── test_cases.json            # evaluation matrix
```

## Setup

1. **Mock server**
   ```
   cd mock-server
   npm install
   cp .env.example .env
   npm start          # runs on http://localhost:3000/webhook
   ```
2. **Expose it publicly** (Vapi needs an HTTPS URL to hit):
   ```
   ngrok http 3000
   ```
3. **Vapi Assistant**
   - Create a new Blank Template assistant on the Vapi dashboard.
   - Transcriber: **Deepgram**, model `nova-2`, language `multi` (so it can pick up the EN↔HI switch).
   - Model: **OpenAI GPT-4o**, temperature `0.1` — low temperature was chosen deliberately so Maya sticks
     to the compliance script instead of improvising around the auth gate.
   - Voice: **ElevenLabs**, a calm, professional female voice (e.g. "Sarah") — collections calls land
     better with a measured, non-scripted-sounding tone than an obviously robotic one.
   - Paste `vapi/system_prompt.txt` into the system prompt field.
   - Under **Tools**, register the five functions from `vapi/tool_definitions.json`, each pointed at
     your ngrok `/webhook` URL.
   - First message: *"Hello, this is Maya calling from Kapture Finance. Am I speaking with Mr. Rahul Sharma?"*
4. **Test it** with Vapi's web call, walking through the happy path (PTP) and at least one edge case
   (already-paid / dispute / do-not-call).

## Design choices

- **Auth is state-enforced, not just prompted.** The system prompt bans debt-related words pre-verification,
  but the real backstop is that `log_promise_to_pay` / `send_payment_link` are only meaningful once
  `verify_customer` has returned `verified: true` in-session — see HLD §2 for how this would be hardened
  server-side in production.
- **Low temperature (0.1)** trades a bit of conversational flair for predictability — important on a
  compliance-sensitive script where the bot must never ad-lib a waiver or a threat.
- **Two-strike auth failure**, not one — a single mistyped digit shouldn't lock a legitimate customer out,
  but repeated failure ends the call rather than letting the bot fish for the right code.
- **DNC pre-empts everything**, including a negotiation already in progress — this was treated as the
  highest-priority branch in the state machine, matching the "instant opt-out compliance" requirement.

## What broke / how I debugged it

- Early versions of the prompt would sometimes acknowledge "yes, there's an overdue amount" when asked
  directly *before* verification, even though it wouldn't state the figure — a partial compliance leak.
  Fixed by adding an explicit scripted deflection line in STATE 1 ("I'll be able to share details once
  I've verified your identity...") rather than leaving the refusal open-ended for the LLM to phrase itself.
- The mock webhook initially returned raw JSON instead of the `{results: [{toolCallId, result}]}` envelope
  Vapi expects for tool responses — calls would hang waiting on a malformed tool result. Fixed by matching
  Vapi's documented tool-call response shape exactly (see `server.js`).

## What I'd improve with more time

- Move the "no debt words before verification" guarantee from prompt-level to a server-side regex/keyword
  filter on the outbound TTS text, as a second line of defense against prompt injection.
- Real KYC integration for `verify_customer` instead of a hardcoded mock code.
- Persist call transcripts + dispositions to an actual datastore (Postgres) instead of just returning mock
  JSON, so the observability metrics in HLD §9 could be computed from real data.
- A proper eval harness that runs `tests/test_cases.json` against recorded transcripts automatically,
  rather than manually checking pass/fail per test.

## Bonus

- **Bilingual handling:** Deepgram's `multi` transcriber mode plus an explicit prompt instruction lets Maya
  mirror the caller's language turn-by-turn (see TC-003 in `tests/test_cases.json`).
- **Test framework:** `tests/test_cases.json` covers the authentication guardrail, the do-not-call edge
  case, and the bilingual switch — see HLD §9 for how this would scale to a larger eval suite in production.
