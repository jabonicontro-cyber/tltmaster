# AI runtime foundation

How Taviron calls AI models: the provider-independent interface, the OpenAI adapter, configuration, readiness gates,
evaluations, usage and budgets, tools and approvals. Master plan §12 B6. First built 2026-10-13.

**Status:** see §16 for Ask Taviron's current state (2026-10-24).
- Code: written, tested with mocked provider responses.
- Usage-ledger migration `20261110000100_ai_usage.sql`: applied to the local database only. The hosted database needs
  the owner's approval (DEPLOYMENT §2a).
- Real OpenAI calls: never made from this repository's tests. No evaluation evidence has been recorded, so every
  capability is **Blocked** until the owner configures it, and then **Needs review** until a live evaluation passes.

## 1. What exists

| Piece | File |
| --- | --- |
| Provider-independent types, errors and the `AiProvider` interface | `src/server/ai/types.ts` |
| OpenAI adapter (official `openai` SDK, Responses API; SDK retries and logging off) | `src/server/ai/openai.ts` |
| Configuration (server only) | `src/server/ai/config.ts` |
| Capabilities and readiness gates (pure) | `src/lib/ai/capabilities.ts` |
| Recorded evaluation evidence (empty) | `src/lib/ai/evidence.ts` |
| Tool registry: read / propose / execute, approval | `src/server/ai/tools.ts` |
| Orchestrator: gate, budget, rate limit, tool loop, validation, usage, fallback | `src/server/ai/run.ts` |
| Server wiring: provider, session ledger, gates | `src/server/ai/gates.ts` |
| First capability, "Explain this plan" | `src/lib/ai/plan-explanation.ts`, `src/server/ai/plan-explanation.ts`, `explainPlan` in `src/app/(app)/dispatch/plan/actions.ts`, `src/components/dispatch/plan-explanation.tsx` |
| Evaluation runner, and the opt-in live run | `src/server/ai/evals.ts`, `tests/live/ai-eval.live.test.ts` (`npm run ai:eval`) |
| Usage ledger | `supabase/migrations/20261110000100_ai_usage.sql` (rollback in `supabase/rollbacks/`) |
| Per-person limits and the platform pause switch | `supabase/migrations/20261120002400_ai_usage_limits.sql` (`public.ai_usage_limits()`, `private.ai_controls`; rollback in `supabase/rollbacks/`) |
| Status per capability | Company setup (`/setup`), "AI capabilities" section |

Ask Taviron (§15) is the second capability. Nothing else in the product calls a model. Smart Dispatch and Plan the day stay deterministic. The AI explanation
is an optional layer on top of the plan and never changes it.

## 2. Request flow

Every request follows these steps:

1. **Permission.** The server action checks the person's permission from their session (`assertPermission`).
2. **Recompute on the server.** The server recomputes the data the request is about. Numbers sent by the browser are
   never trusted.
3. **Readiness gate** (§4). Only Ready or Limited may continue.
4. **Ledger, limits and budget** (§6). If the ledger or the per-person limits cannot be read, nothing is sent. Nothing
   is sent either while the platform owner's pause switch is on, when the person's per-minute, daily or monthly limit
   or the company's per-minute, monthly token or estimated cost limit is reached, or when the request is larger than
   `AI_MAX_REQUEST_CHARS`.
5. **Sensitive-data check** (§10). Real names, email addresses and record ids found in the outgoing request stop it
   before it is sent.
6. **Provider call** (at most 3 rounds). Tool calls between rounds go through the registry (§8). Every call is recorded
   in the ledger, whether it succeeds or fails.
7. **Validation.** The final answer must be JSON in the capability's schema and pass its checks. For "Explain this
   plan" these are grounding, references, forbidden claims and leaks.
8. **Result.** Real labels are put back on the server and the answer is shown, labelled as AI-generated, with the
   model, the reported tokens and the estimated cost.

Application code depends only on `AiProvider`. A second provider would be one more adapter, with its own tests and
its own evaluation evidence (evidence is kept per provider and model).

## 3. Configuration

Server-side environment variables only. None is `NEXT_PUBLIC_`, and none is ever sent to the browser. Malformed values
are ignored, and only their *names* appear on the setup page.

| Variable | Meaning |
| --- | --- |
| `AI_PROVIDER` | `openai` (the only adapter). Unset means no AI. |
| `OPENAI_API_KEY` | Secret. Set it in Vercel's environment settings (owner action), never in the repository. Format `sk-…`. |
| `AI_CAPABILITIES` | Comma-separated capabilities to switch on, for example `plan_explanation`. **A key alone switches nothing on.** |
| `AI_MODEL_PLAN_EXPLANATION` | The model id for this capability. No model is hard-coded. Choose one that supports structured outputs on the Responses API. |
| `AI_FALLBACK_MODEL_PLAN_EXPLANATION` | Optional approved fallback. It is used only when it has its own passing evaluation evidence. |
| `AI_MONTHLY_TOKEN_LIMIT` | Required. Reported input plus output tokens per company per calendar month (UTC). |
| `AI_REQUESTS_PER_MINUTE` | Per company, default 6. |
| `AI_TIMEOUT_MS` | Per provider call, default 20000 (allowed range 2000–60000). |
| `AI_PRICING_JSON` | Optional prices, `{"<model>": {"inputPerMillion": n, "outputPerMillion": n}}` in USD per million tokens, entered from the provider's price list. Without it, costs are not estimated and the gate is Limited. |
| `AI_IN_DEMOS` | `on` lets demo companies call the model (default off; see §11). |
| `AI_COMPANY_ALLOWLIST` | **Customer activation.** Comma-separated company ids (UUIDs) of real companies allowed to use AI. Unset or empty: no real company can (fail closed). Demo companies follow `AI_IN_DEMOS` instead. |
| `AI_USER_MONTHLY_TOKEN_LIMIT` | Required. Reported tokens per person per calendar month (UTC). Without it every capability is Blocked. |
| `AI_USER_REQUESTS_PER_MINUTE` | Model calls per person per minute, default 6 (one question makes up to 3 calls). |
| `AI_USER_DAILY_REQUESTS` | Model calls per person per UTC day, default 150. |
| `AI_MONTHLY_COST_LIMIT_USD` | Optional estimated cost ceiling per company per month, from `AI_PRICING_JSON`. When set, a model without a price is Blocked (the ceiling could not be enforced). Unset: no cost ceiling (the token limits still apply). |
| `AI_MAX_REQUEST_CHARS` | Largest request sent to the provider (instructions, question, context and tool results), default 40000 characters. |

**Reasoning models** (`gpt-5…`, `o…`): they spend hidden reasoning tokens that count against the output cap. The
adapter sends `reasoning: { effort: "low" }` and adds a fixed allowance (`REASONING_ALLOWANCE`, `src/lib/ai/reasoning.ts`)
to each capability's answer budget; the token-budget checks use the same cap. Found by the first live evaluation
(gpt-5-mini, 2026-10-23): every answer was cut off at `max_output_tokens`.

## 4. Readiness gates

`evaluateGate` (pure) decides one of four states per capability and person. The same function serves the server and
the setup page.

| State | Meaning | When |
| --- | --- | --- |
| **Blocked** | Never calls a model | Any of: no permission, no provider or key, malformed AI settings, capability not switched on, no model, provider lacks structured output, no monthly token limit (company or per person), usage ledger or per-person limits unavailable (migration `20261120002400` not applied), platform pause switch on, demo company without `AI_IN_DEMOS=on`, real company not on `AI_COMPANY_ALLOWLIST`, company or personal monthly limit used up, cost limit reached or set for an unpriced model. Ask Taviron also: the company has not turned it on, the person has not read the first-use notice, or that choice cannot be read (§15b). |
| **Needs review** | Never calls a model | Configured, but the model's latest evaluation is missing, failing (pass rate under 90% or any critical failure), older than 90 days, or from an older test set. |
| **Limited** | Runs, with a stated limitation | No price for the model (cost not estimated), at least 80% of the monthly limit used, or a configured fallback without evidence (it will not be used). |
| **Ready** | Runs | Everything above is in place. |

## 5. Evaluations

- **Test set.** `EVAL_CASES` in `src/lib/ai/plan-explanation.ts` holds three fictional plans: one with partial coverage,
  urgent loads and a load without a rate; one with tractors and trailers; and one with an overdue load left open.
  `evalVersion` is bumped whenever the cases or checks change. Older evidence then no longer counts.
- **Grader.** `checkExplanation` checks the answer, the same as for live answers.
  - Critical checks:
    - schema;
    - invented numbers (every number must appear in the facts);
    - unknown codes;
    - forbidden claims ("optimal", "guaranteed", "verified", "compliant", profit, a margin estimate);
    - leaked names, email addresses or phone numbers.
  - Non-critical check: the hours-of-service caution is missing.
- **Running it (owner or operator, spends a few cents):**
  `OPENAI_API_KEY=… AI_MODEL_PLAN_EXPLANATION=<model> npm run ai:eval`. It prints each case and an evidence object.
  Only if it passed, copy the evidence into `src/lib/ai/evidence.ts` and commit it. Never write evidence by hand.
  The core suite never runs this: the `live` vitest project is empty unless `AI_LIVE_EVAL=1`.

## 6. Usage, budgets and cost

- **Ledger.** `public.ai_usage_events` gets one row per provider call. Each row holds:
  - company and user, both taken from the session by `public.record_ai_usage`;
  - capability, provider and model;
  - outcome and error kind;
  - **reported** input and output tokens (null when the provider did not report them, never estimated);
  - an **estimated** cost in micro-USD (null without a price);
  - latency.
- **What is never stored:** prompts, answers, names or any business content.
- **Rules:**
  - Rows are append-only.
  - Owners can read them through `settings.manage`.
  - Each request key is recorded only once.
- **Budget.** The monthly cap is checked before any call, against tokens already used plus a projection for this
  request. It is checked again before every round.
- **Rate limits.** Per company and per person, counted in the ledger over the last minute; per person also per UTC
  day. Counts are model calls.
- **Per-person budget.** `AI_USER_MONTHLY_TOKEN_LIMIT`, checked like the company budget, before the first call and
  before every round. A person who uses theirs up is Blocked for the rest of the month; the rest of the company is not.
- **Cost ceiling.** `AI_MONTHLY_COST_LIMIT_USD` stops new requests once the company's estimated cost this month reaches
  it. Estimates come only from the owner's `AI_PRICING_JSON`; no price is hard-coded. An unpriced model cannot run while
  a ceiling is set.
- **Size.** Requests over `AI_MAX_REQUEST_CHARS` are not sent; each capability also caps its output tokens.
- **Pause switch.** `private.ai_controls.paused` (§16) stops every request on every company at the next request.
- **Cost.** Shown as "estimated cost" and kept separate from reported tokens. It is null rather than guessed when no
  price is configured.
- **Known limits:**
  - Any member of a company can call `record_ai_usage`, so a member could inflate their own company's usage. That only
    uses up their company's AI budget sooner; it exposes nothing.
  - Simultaneous requests: fixed by `20261120002500`. Each model call is first reserved by `public.ai_reserve_call`,
    which takes a per-company advisory lock, recomputes the company's and the caller's usage **including calls still in
    flight** (their projected tokens), checks the pause switch and every limit, and refuses or reserves. Recording the call
    (`record_ai_usage`, same request key) replaces the projection with the reported tokens. A reservation left behind by a
    crashed request stops holding tokens after 15 minutes but still counts as a call. Without the migration nothing is
    reserved and nothing is sent. Proven with eight and six parallel connections in `tests/db/ai-usage-concurrency.test.ts`
    and with interleaved requests in `tests/unit/ai-assistant-security.test.ts`.

## 7. "Explain this plan" (first capability)

- **Where:** Plan the day (`/dispatch/plan`) has an "Explain this plan" section for the selected plan.
- **Who:** permission `dispatch.view`. Tools: read and propose only.
- **Facts.** `buildPlanFacts` produces pseudonymous facts:
  - Codes replace names: `L1` load, `C1` customer, `S1` site, `T1` truck, `R1` trailer, `D1` driver.
  - Free-text reasons are rewritten with the codes, longest label first.
  - Ids, order numbers, unit numbers, names and addresses stay on the server.
- **Answer:** `{summary, highlights[≤4], checks[≤4], loadsToReview[]}` in strict JSON. It must pass every check in §5.
  Any failure means the AI explanation is unavailable and the plan is unchanged.
- **Display.** Codes are mapped back to real labels on the server. The answer is labelled "AI-generated summary ·
  checked against Taviron's figures · it does not change the plan". Below it are the model, the reported tokens and
  the estimated cost.
- **Suggested priorities.** A `propose_priorities` result appears as a "Try them (nothing is assigned)" link. It only
  re-plans with those weights.

## 8. Tools and approvals

- **Registry entries.** Each tool has a name, a description, a kind (`read` / `propose` / `execute`), a permission, a
  strict JSON schema for the provider, and a zod schema used on the server.
- **Checks before a tool runs.** Model arguments are untrusted. A tool call must pass all of these:
  - the tool is registered;
  - its arguments are valid JSON and validate;
  - the person holds the tool's permission (from the session);
  - the capability's ceiling (`maxToolKind`) allows the tool's kind.
- **Refusals.** A refused call returns an error to the model, and nothing runs. Three refusals end the request.
- **Company scope.** Company ids are never tool arguments. Tools resolve only data the server prepared for the
  caller's company. For example, `get_load_details` takes a plan code (`L3`), not an id, so another company's load
  cannot be named.
- **`execute` tools.** They never run in the model loop. They become pending approvals, and
  `executeApprovedTool` runs one only for an approver who holds its permission, with arguments re-validated. **No
  execute tool is registered.** Consequential AI actions (assigning, sending, paying, exporting) are not enabled, and
  each would need its own explicit authorization.

## 9. Failures, retries and fallback

| Error kind | Retried by adapter | Fallback model |
| --- | --- | --- |
| `rate_limit` (429), `timeout`, `provider` (5xx, network, non-JSON) | once | yes, if an approved fallback has passing evidence |
| `auth` (401/403), `bad_request` (400/404/422) | no | no |
| `invalid_output` (schema, grounding, refusal, cut off), `tool`, `budget`, `disabled`, `not_configured`, `sensitive_data` | no | no |

Error messages never include the key, the request body, model arguments or the provider's own error text (which can
quote part of a key): the adapter maps each failure to a fixed message, and `publicMessage` (`src/server/ai/types.ts`)
gives people one fixed sentence per kind ("The AI service is not available right now. Nothing was changed.", "The AI
service is busy. Try again in a minute.", …). Limit messages are Taviron's own wording. Nothing in the AI path writes
prompts, answers or records to the console.

## 10. Privacy and sensitive data

- **Pseudonyms first** (§7).
- **Hard stop.** `findSensitive` blocks the request if any real label, email address or record id appears anywhere in
  it, including tool results. Nothing is sent.
- **Not stored at OpenAI.** Requests are sent with `store: false`, so OpenAI does not keep the response for later
  retrieval. OpenAI's own data-use and retention terms still apply. The owner should review them before switching a
  capability on.
- **Not stored by Taviron.** Prompts and answers are not stored; the ledger keeps counts only.

## 11. Demo companies

- **Default:** AI is Blocked in demo companies. The intentional difference is documented in DEMO_TENANTS §2: calling a
  model spends money and sends data to a third party, so that is the owner's choice.
- **What demos show:** the normal "AI explanations are not available" state on Plan the day and Company setup in every
  demo mode. The deterministic plan works exactly as everywhere else.
- **With `AI_IN_DEMOS=on`:** demos use the same gates, budget and checks as every company. No sample data is needed:
  the explanation uses the existing planning-day samples.

## 12. Turning on "Explain this plan" (owner actions, each needing approval)

1. **Apply the migration.** Apply `20261110000100_ai_usage.sql` to the hosted database (DEPLOYMENT §2a). Back it up
   first.
2. **Choose a model.** Pick a model, then run `npm run ai:eval` with a key. Commit the evidence only if it passed.
3. **Set the variables in Vercel.**
   - Required: `AI_PROVIDER=openai`, `OPENAI_API_KEY`, `AI_CAPABILITIES=plan_explanation`,
     `AI_MODEL_PLAN_EXPLANATION`, `AI_MONTHLY_TOKEN_LIMIT`.
   - Optional: `AI_PRICING_JSON`.
   - Set a spending limit on the OpenAI project as a second safeguard.
4. **Deploy and verify.** Deploy, open Company setup, and confirm the capability shows Ready or Limited. Then open Plan
   the day and verify one explanation.

## 13. Adding a capability

1. Add it to `AI_CAPABILITIES`, with its permission, tool ceiling, evaluation version and pass rate.
2. Add its configuration keys.
3. Define its facts, output schema and checks, plus fictional evaluation cases.
4. Register its tools and keep execute tools out unless explicitly authorized.
5. Write a server action that recomputes the facts on the server.
6. Write mocked tests (§14) and run a live evaluation.
7. Update this file, DEMO_TENANTS and the master plan.

## 14. Tests

- `tests/unit/ai-foundation.test.ts` covers, with mocked fetch and scripted providers:
  - configuration;
  - missing credentials;
  - every gate state;
  - the adapter: request shape, tool encoding, auth/429/5xx/400, timeout, malformed, incomplete, refusal and missing
    usage;
  - pseudonymization and the checks;
  - tools: unknown, malformed, invalid, permission, cross-tenant ids, the kind ceiling, execute versus approval;
  - the orchestrator: closed gate, ledger, rate limit, budget, sensitive data, invalid answers, round and refusal
    limits, fallback rules, refusal;
  - the evaluation runner.
- `tests/db/ai-usage.test.ts`: the ledger's company scope, read permission, append-only rule, idempotency and
  validation.
- `tests/db/ai-assistant-scope.test.ts`: the reads Ask Taviron makes (orders by id and reference, loads, fulfillment, the
  attention queue, trucks, the period report) as a person limited to one dispatch base and as another company's owner;
  the per-person usage summary (own and company totals, never another company's) and the pause switch (readable only
  through the summary, changed only by the database owner).
- `tests/unit/ai-assistant-security.test.ts` (mocked provider): cross-module summary, the period report's limits and
  totals-only output, another company's or base's reference, raw ids and unissued codes, role-based tools, prompt
  injection in customer names, notes and descriptions, answers that follow injected text, prohibited changes (assign,
  approve, permissions, SQL), missing configuration and the allowlist, provider errors and timeouts with fixed
  messages, per-person / company / cost / pause / size limits, cost tracking, and nothing written to the console.
- `tests/e2e/plan-the-day.spec.ts`: the Blocked state on Plan the day and Company setup in the presenter demo.
- `tests/unit/ai-assistant.test.ts` (Ask Taviron, mocked provider): what reaches the model (no names, references, ids or
  typed free text), relabelling and links, order lookups only from typed references, tool permissions per role, read-only
  tools, rejected invented figures / unknown codes / forbidden claims / leaks, provider failure, gates (switch, model,
  demo, evidence), and the evaluation runner. `tests/e2e/ai-assistant.spec.ts`: header entry, the Blocked state with and
  without configuration details, no entry or access for a driver, phone layout.

## 15. Ask Taviron (operational assistant, second capability)

**Status (2026-10-20):** code written and tested with a mocked provider (`tests/unit/ai-assistant.test.ts`, browser
`tests/e2e/ai-assistant.spec.ts`). **No real model call has been made**: no provider key exists in this environment, and
no evaluation evidence is recorded, so the capability is **Blocked** everywhere until the owner configures it (§12
steps, with the assistant's variables below), then **Needs review** until `npm run ai:eval` passes for its model.

- **Where:** `/assistant`, opened from the sparkle button in the app header. Shown to people with any of
  `orders.view`, `dispatch.view`, `maintenance.view`, `tickets.view`, `billing.view`; never to a driver-only login
  (the phone view stays free of distractions). While the gate is closed the page says why (reasons for people with
  `settings.manage`) and links to the Command Center, Dispatch, Maintenance and the Help Center; there is no question
  box that cannot answer.
- **Capability:** `ops_assistant` in `src/lib/ai/capabilities.ts`; tool ceiling **read**. It never assigns, sends,
  bills, approves or changes anything; asked to, it names the page where a person does it.
- **Tools** (`src/server/ai/assistant.ts`), each permission-checked on the server and offered only to people who may
  use it (`toolsFor`):

  | Tool | Permission | Reads |
  | --- | --- | --- |
  | `attention_queue` | any of orders/dispatch/tickets/billing/fleet view | the Command Center queue (`command_center_exceptions`, already permission-aware) |
  | `order_status` | `orders.view` | one order: status, requested date, loads by status, fulfillment, billing readiness (`billing.view` only) |
  | `maintenance_attention` | `maintenance.view` | open work orders and preventive maintenance overdue or due soon |
  | `week_outlook` | `dispatch.view` | the 7-day outlook (Taviron Live) |
  | `period_report` | any of tickets/billing/fleet/dispatch view | totals for up to 92 days from `report_operations` (security invoker, so row-level security and dispatch bases apply; each section only with its permission): tickets accepted/waiting/voided/corrected, the value of accepted tickets, billing handoff and loads without tickets, truck utilization. Totals only: the report's ranked lists (customer names, unit numbers) are not sent. |
  | `help_search` | any of the assistant's permissions | Help Center articles the person may read |

  Data is read with the person's own session (`src/server/data/assistant.ts`), so row-level security decides what is
  visible. `order_status` resolves only an order reference the person typed or an order already shown in this answer:
  a model cannot probe other records.
- **Privacy and injection:** the question's references (ORD-1042, ord1042…) and the names of customers and employees the
  person can see become codes; email addresses and phone numbers are removed. Tool results carry codes, catalog labels,
  dates and counts only. Free text people typed into records (urgency notes, driver report descriptions, work order
  titles) is never sent: it can carry names or instructions aimed at the model. The instructions also say tool results
  are data, never instructions.
- **Checks** (`checkAnswer` in `src/lib/ai/assistant.ts`): schema; every number must appear in what the model was given
  (0 and 1 allowed as words); every code must be one the server issued in this request; forbidden claims (optimal,
  guaranteed, verified, compliant, profit, margin); no real names, references, email addresses or phone numbers. Any
  failure means no answer is shown. Passing answers get real labels and links back on the server and are labelled
  "AI-generated … checked against them … it changes nothing", with the model, tokens and estimated cost.
- **Honest limits written into the instructions:** Taviron does not issue invoices or record payments (questions about
  overdue invoices answer *no data*); hours of service are not tracked; Smart Dispatch decides eligibility.
- **Not yet:** multi-turn conversation (each question stands alone), CRM summaries and drafted follow-ups, contextual
  entry points on individual pages, per-customer or per-truck breakdowns in reports (they would need pseudonymized
  ranked lists).
- **Configuration:** `AI_CAPABILITIES` must include `ops_assistant`; `AI_MODEL_OPS_ASSISTANT` (and optionally
  `AI_FALLBACK_MODEL_OPS_ASSISTANT`); the shared `AI_PROVIDER`, `OPENAI_API_KEY`, `AI_MONTHLY_TOKEN_LIMIT`,
  `AI_REQUESTS_PER_MINUTE`, `AI_TIMEOUT_MS`, `AI_PRICING_JSON`, `AI_IN_DEMOS`. Then
  `OPENAI_API_KEY=… AI_MODEL_OPS_ASSISTANT=<model> npm run ai:eval` and commit the printed evidence only if it passed.
- **Demo companies:** same page and code; Blocked unless `AI_IN_DEMOS=on` (DEMO_TENANTS §2, existing difference), so a
  demo shows the honest "not available" state. When allowed, it reads the demo's own sample records.

## 15b. Ask Taviron: the company's choice and the first-use notice (2026-11-14)

**Status:** code written and tested locally (unit, DB, browser); migration `20261120022000_ai_company_optin.sql` (rollback
in `supabase/rollbacks/`) applied to the local database only. Needed before Ask Taviron is switched on for anyone
(master plan §11a).

- **The company's choice.** Settings → Company and branding → **Ask Taviron**: off for every company until someone with
  `settings.manage` turns it on (a confirmation says what is sent). Stored on `company_settings.ai_assistant_allowed`
  with who and when; changed only through `public.set_ai_assistant_allowed(boolean)` (settings.manage of the caller's
  own company; no column grant, so nobody writes it directly). A **Taviron support visit is refused** (in the action
  and the database): sending questions to an AI provider is the company's own decision. Every change is in the
  company's audit log (the `company_settings` audit trigger). Turning it off stops every question at once.
- **The first-use notice** (`src/lib/ai/notice.ts`, shown by `src/components/assistant/ai-notice.tsx`): what it does
  (reads only), what is sent (the question and figures to OpenAI, names and order numbers replaced by codes, emails and
  phone numbers removed), what Taviron keeps (usage counts, never questions or answers), that answers are labelled
  AI-generated and can be wrong, and a link to the privacy notice (`/privacy#ai`). Each person accepts it once per
  company; `public.acknowledge_ai_notice(version)` records it in `user_preferences` (key `ai_notice`) for the caller in
  the current company only, members only (a support visitor is not a member and is refused). Raising
  `AI_NOTICE_VERSION` shows a changed notice to everyone again.
- **Server gate.** `ops_assistant` has `needsOptIn`; `capabilityGate` reads both with the person's own session on every
  page load and every question (`sessionOptIn`, `src/server/ai/gates.ts`), and `evaluateGate` blocks while either is
  missing, or when they cannot be read (migration not applied: fail closed). This is in addition to every switch,
  limit, the allowlist and the evaluation evidence above; on its own it enables nothing. The other capabilities (Explain
  this plan, Read a ticket photo) are unchanged; whether they should need the same company choice is an owner decision.
- **The page.** `/assistant` shows, in order: "turned off for your company" (owners get the Settings link, others are told
  an owner turns it on), then the notice once, then the usual Ready / Blocked state.
- **Demo companies:** the same code and rule, no demo branch: off until the demo's owner turns it on in Settings, then
  each person (the presenter in every role preview) sees the notice once. `AI_IN_DEMOS` still decides whether a demo may
  call the model at all (§11).
- **Tests:** `tests/unit/ai-optin.test.ts` (gate states, fail closed, demos, other capabilities unchanged, notice
  version and content), `tests/db/ai-optin.test.ts` (off by default, settings.manage only, own company only, no direct
  write, audited, support visit refused, the notice per person and company), `tests/e2e/ai-assistant.spec.ts` (off state
  for owner and dispatcher, Settings toggle, notice once per person, read-only for a dispatcher, turning off, phone).

## 16. Ask Taviron activation, evaluation and immediate disable (2026-10-24)

**Update 2026-10-25:** evaluation version 3 passed on `gpt-5-mini` (6/6, no critical failure; GitHub Actions run
40225336674 via the manual `AI evaluation (manual, paid)` workflow), and the evidence is recorded in
`src/lib/ai/evidence.ts`. The privacy notice and terms now describe the optional AI features and list OpenAI
(published as drafts, subject to change), and Ask Taviron shows the OpenAI notice under the question box. The owner
reports the Vercel variables are set. Real companies still need to be listed in `AI_COMPANY_ALLOWLIST`.

**Status:** code written and tested locally with mocked providers (no paid call). Migration `20261120002400` is applied
to the local database only. Evaluation version 3 (period report and injection cases) has **no evidence yet**, so Ask
Taviron is **Needs review** everywhere until a new `npm run ai:eval` passes, and **Blocked** for every real company until
it is listed in `AI_COMPANY_ALLOWLIST`. Nothing is activated for customers by this change.

**Authorization before retrieval.** The server checks the person's permission from the session (`askAssistant`), offers
only the tools their role allows (`toolsFor`), and every tool reads through the person's own Supabase session
(`src/server/data/assistant.ts`): row-level security limits rows to their company and dispatch bases before anything is
read, and `report_operations` runs as the caller. Tools take codes issued in this request or a reference the person
typed, never ids, company ids or base ids. Nothing unauthorized is fetched and then hidden from the model.

**Activation prerequisites (owner, each needing approval):**
1. Back up and apply `20261120002400_ai_usage_limits.sql` to the hosted database (after `20261110000100`; DEPLOYMENT §2a).
2. Run the evaluation with synthetic data: `OPENAI_API_KEY=… AI_MODEL_OPS_ASSISTANT=<model> npm run ai:eval` (spends a
   few cents; never part of CI). Commit the printed evidence only if every case passed with no critical failure.
3. In Vercel (server-side variables): `AI_PROVIDER=openai`, `OPENAI_API_KEY`, `AI_CAPABILITIES=ops_assistant` (plus
   `plan_explanation` if wanted), `AI_MODEL_OPS_ASSISTANT`, `AI_MONTHLY_TOKEN_LIMIT`, `AI_USER_MONTHLY_TOKEN_LIMIT`;
   recommended `AI_PRICING_JSON` and `AI_MONTHLY_COST_LIMIT_USD`; optionally `AI_USER_REQUESTS_PER_MINUTE`,
   `AI_USER_DAILY_REQUESTS`, `AI_MAX_REQUEST_CHARS`, `AI_TIMEOUT_MS`. Set a spending limit on the OpenAI project too.
4. Start with demo companies (`AI_IN_DEMOS=on`), then add real companies one at a time to `AI_COMPANY_ALLOWLIST`.
5. Deploy, open Company setup → AI capabilities, confirm Ready or Limited, and ask one question per role.

**Disable immediately (no redeploy):** in the Supabase SQL editor run
`update private.ai_controls set paused = true, reason = '<why>', updated_at = now();`. Every AI request on every company
stops at its next request ("AI is paused by the platform owner."); deterministic features are unaffected. Resume with
`paused = false`. Longer term: remove the capability from `AI_CAPABILITIES` or the company from `AI_COMPANY_ALLOWLIST`
and redeploy, or revoke the key in the OpenAI dashboard.

**Remaining gaps:** no live evaluation of version 3 yet; one question can make up to 3 model calls, so limits count calls
rather than questions; the privacy notice and customer terms do not yet describe AI processing (§17). Simultaneous
requests are limited atomically since `20261120002500` (§6). Activation also needs that migration, after
`20261120002400`.

## 17. OpenAI data handling and the disclosures needed before activation (2026-10-25)

What OpenAI states for the API (checked 2026-10-25 from OpenAI's published pages; the owner should re-read them and the
Data Processing Addendum before activation, because terms change):

- **Training:** data sent to the API is not used to train OpenAI's models unless the account opts in (OpenAI, "Data
  controls in the OpenAI platform" and "Enterprise privacy").
- **Abuse monitoring:** API inputs and outputs may be retained for up to 30 days for service delivery and abuse
  monitoring, longer only where legally required, then removed.
- **`store: false`:** Taviron sends every Responses API request with `store: false`, so OpenAI does not keep the
  response as application state for later retrieval. It does **not** turn off the 30-day abuse-monitoring retention.
- **Zero Data Retention / Modified Abuse Monitoring:** available only with OpenAI's prior approval for eligible endpoints
  and use cases (contact OpenAI sales); not something Taviron can switch on in code. Not assumed.
- **Processing location:** the API is operated by OpenAI (United States unless a data-residency arrangement is made).

What Taviron actually sends (by design, §10 and §15): the person's question with names, references, email addresses
and phone numbers replaced or removed; codes (O1, L2, T3 …), catalog labels, dates and counts from tool results;
period totals. Never record ids, company ids, typed notes or descriptions, customer or employee names, or the key.
Taviron stores no prompts or answers; the ledger keeps counts only.

**Disclosures required before Ask Taviron is switched on for any real company (owner decisions; legal review advised):**
1. **Privacy notice** (`src/app/(site)/privacy/page.tsx`, currently a draft that does not mention AI): add that optional AI
   features, when a company switches them on, send pseudonymized operational data and the user's question to OpenAI as
   a service provider; not used for training; retained by OpenAI up to 30 days for abuse monitoring; not stored by
   Taviron; how to ask questions about it. Also list OpenAI where providers are listed ("Where it is stored" promises the
   list before general availability).
2. **Customer terms / order form or DPA:** name OpenAI as a sub-processor for the optional AI features, and record the
   customer company's choice to enable them (the `AI_COMPANY_ALLOWLIST` entry should follow that written choice).
3. **In-app notice:** built 2026-11-14 (§15b): a first-use notice each person accepts once, and the company's own
   choice in Settings, before any question is answered.
4. **OpenAI account settings:** confirm data-sharing for training is off for the project, set a spending limit, and
   decide whether to apply for Zero Data Retention.

No public page was changed in this round: public wording is a person's decision (CLAUDE.md).

## 18. Read a ticket photo (B84, third capability, 2026-10-26)

**What it does.** On a delivery ticket with a paper-ticket photo, a reviewer (`tickets.review`) can press **Read the
photo**. The server downloads that photo with the reviewer's own session (RLS and storage policy), sends it to the
model with fixed instructions and a strict schema (ticket number, date, material, quantity and unit, gross / tare / net
weights, truck), validates the answer (`checkReading`: schema, calendar date, no contact details, nothing returned for
an unreadable photo) and cross-checks it (`crossCheck`, `src/lib/ai/ticket-reading.ts`) against what was entered and
the order: paper ticket number, delivery date (and the planned load date), material against the order line, quantity
and unit (never converted), gross − tare = net arithmetic, truck, and whether the paper number is on another live
ticket. Each row says Matches, Check, Not read or Nothing to compare.

**What it never does.** It never changes, accepts, flags or bills a ticket. The panel is labelled as an AI reading to
check against the photo; a difference is fixed by a person through **Correct** and accepted through the normal review.
Without AI the page works exactly as before.

**Gate (fail closed).** The usual gate (§4) plus one more condition: `AI_SEND_PHOTOS=on`. A photo cannot be checked for
names the way text is (§10) — a paper ticket can show a customer, a driver or a signature — so sending photos is a
separate, explicit owner decision. Off by default; any other value is ignored and listed as malformed. Model:
`AI_MODEL_TICKET_READING` (optional `AI_FALLBACK_MODEL_TICKET_READING`). Capability name for `AI_CAPABILITIES`:
`ticket_reading`. Demo companies follow `AI_IN_DEMOS` as for every capability; demo tickets show the "not switched on"
state until then.

**Images in the runtime.** `ConversationItem` has an `image` kind (JPEG, PNG or WebP as base64); the OpenAI adapter sends
it as `input_image` with `detail: "high"`. Only capabilities marked `sendsImages` may include images (`runCapability`
refuses otherwise, before any call). The text checks and `AI_MAX_REQUEST_CHARS` apply to everything except the image
data; the budget projection adds `IMAGE_TOKENS` (1600) per image, and the ledger records the tokens OpenAI reports.
Photos larger than 6 MB or in another format are not sent.

**Evaluation.** Five fictional tickets rendered by `scripts/ai/render-ticket-fixtures.mjs` into
`tests/fixtures/ai-tickets/` (scale ticket, load-count ticket, smudged date that must not be guessed, cubic yards
without a ticket number, a photo that is not a ticket). `gradeReading`: an invented or wrong value is critical; a
printed value left out fails the case without being critical. Run with `npm run ai:eval` or the "AI evaluation
(manual, paid)" workflow (it now sets `AI_MODEL_TICKET_READING`); copy the evidence only from a passing run.

**Owner steps to turn it on:** (1) decide that ticket photos may go to OpenAI (§17 disclosures apply, with photos named
explicitly); (2) run the evaluation and commit its evidence; (3) set `AI_SEND_PHOTOS=on`, add `ticket_reading` to
`AI_CAPABILITIES` and set `AI_MODEL_TICKET_READING`; the company must be on `AI_COMPANY_ALLOWLIST`.

**Tests:** `tests/unit/ai-ticket-reading.test.ts` (mocked provider: gate, image encoding, refusal for other
capabilities, checks, cross-checks, grading, evaluation runner), `tests/e2e/ticket-photos.spec.ts` (the panel's closed
state on a ticket with photos).

**Drivers' Scan ticket (SCAN1, 2026-11-29, branch `scan1-scan-ticket`).** The same capability reads the photo a driver
takes with **Scan ticket** on My Day (docs/COMPANION_APP.md §4). Instructions, schema, input text and `evalVersion` are
unchanged (`ticketReadingRequest`), so the recorded evidence still applies. The capability's permission is now
`tickets.review` **or** `driver.portal` (`anyPermission`); the office's Read the photo still asserts `tickets.review`
itself. The reading only fills in the driver's confirmation screen, labelled "Read by AI"; Taviron picks the load with
fixed rules and the driver confirms before anything is saved. Gate, budgets, per-person limits and the usage ledger
are the driver's own; `AI_SEND_PHOTOS`, the company allowlist and `AI_IN_DEMOS` apply unchanged. Tests:
`tests/unit/scan-ticket-ai.test.ts` (mocked provider), `tests/unit/scan-match.test.ts`, `tests/e2e/scan-ticket.spec.ts`
(reading mocked in the browser).

**Owners' and office Scan ticket (SCAN2, 2026-11-30, branch `scan2-office-scan`).** The same capability reads the photos
an owner or office person takes with **Scan ticket** on the phone's Today screen or the Tickets page, one ticket or a
stack (`src/components/tickets/office-scan.tsx`). Instructions, schema, input text and `evalVersion` are unchanged, so
the recorded evidence still applies; `tickets.edit` joins `anyPermission` (`tickets.review`, `driver.portal`,
`tickets.edit`), nothing else in the capability changes. Reading through `/tickets/scan` (tickets.edit; GET: available?,
POST: read), the same handler as `/driver/scan` (`src/server/ai/ticket-scan-route.ts`): the person's own gate, budgets,
per-person limits and usage ledger; `AI_SEND_PHOTOS`, the company allowlist and `AI_IN_DEMOS` apply; only the photo and
the fixed text are sent, never a name or id. **Taviron, not the AI, picks the load** (`matchOfficeScan`,
`src/lib/tickets/office-scan-match.ts`, pure): the company's planned loads of today and of the ticket's date with a
truck and driver, at the person's dispatch bases, without a live ticket; scored by a stop reference equal to the
ticket number, the truck, the date, the pickup (from the pit's own file, PT1, for ticket reviewers) and the material,
and the typed delivery time; picked only when it clearly wins, otherwise a short ranked list to choose from. A number
already on a live ticket (pad, paper / scale, or Taviron's own number) is warned as a possible second copy and needs
"Yes, this is a separate delivery". The reading only fills in fields labelled "Read by AI"; nothing is saved without
the person's Confirm, which goes through the normal office entry (`submitTicket`, `submit_delivery_ticket`) with the
load's own truck and driver, then the normal ticket scan upload for the photo. With AI off the person types the
numbers and the load is matched from them. Tests: `tests/unit/office-scan-ai.test.ts` (mocked provider),
`tests/unit/office-scan-match.test.ts`, `tests/e2e/office-scan.spec.ts` (reading mocked in the browser, and AI off).

## 19. Read a parts invoice photo (PINV1, fourth capability, 2026-12-28)

**What it does.** On **Parts → Scan invoice** (`/maintenance/parts/scan`), a person who enters parts
(`maintenance.manage`) photographs a supplier's parts invoice. The server sends the photo with fixed instructions and a
strict schema (`PARTS_INVOICE_JSON_SCHEMA`, `src/lib/ai/parts-invoice-reading.ts`: supplier, invoice number and date,
lines with part number, description, quantity, unit price and line total, tax, total) and validates the answer
(`checkPartsInvoiceReading`: schema, calendar date, positive quantities, at most 60 lines, no email addresses or phone
numbers, nothing returned for an unreadable photo). Route: `src/app/(app)/maintenance/parts/scan/read/route.ts` (GET:
available?, POST: read), through `readPartsInvoice` (`src/server/ai/parts-invoice-reading.ts`) and `runCapability`.

**What it never does.** It never saves anything. The reading only fills in the review screen, labelled "Read from the
photo by AI" with each line marked "Read from photo"; the person checks every line, matches it to a part (Taviron
matches part numbers by fixed rules, `matchPart`), chooses where it goes and presses **Save to parts**, which goes
through `parts_invoice_submit` like a typed invoice. A wrong reading is fixed by the person before saving. With AI off
the person types the lines; the screen and the result are the same.

**Prices (owner decision 2).** `splitReading` separates the lines (for everyone) from the prices. Prices reach the
browser only for people with `maintenance.costs`. Every reading is held on the server for the person who scanned
(`parts_invoice_hold_reading`); saving with its id is the only way an invoice is labelled "Read from the photo (AI)"
or "Sample reading (demo)", never a label from the browser. For people without cost access the server holds the prices in
`private.parts_invoice_readings` (`parts_invoice_hold_reading`, service role, for that person, one day, used once); when
the invoice is saved they become unconfirmed suggestions labelled "From the photo (AI)" on **Invoices to price-check**,
and count only after a cost holder's **Confirm prices**. A missing unit price is derived only from the printed line
total and quantity; nothing else is computed.

**Gate (fail closed).** The usual gate (§4) plus `AI_SEND_PHOTOS=on` (§18: a photo cannot be checked for names; a parts
invoice can show account numbers and a contact). Capability name for `AI_CAPABILITIES`: `parts_invoice_reading`;
model `AI_MODEL_PARTS_INVOICE_READING` (optional `AI_FALLBACK_MODEL_PARTS_INVOICE_READING`, only with its own
evidence); permission `maintenance.manage`; read only; `evalVersion` 1, minimum pass rate 0.9, evidence valid 90 days.
**No evidence is recorded, so the capability is off (`needs_review`)** until the owner runs the evaluation. Only the
photo and the fixed text are sent, never a name, email or id. The usage ledger records counts only.

**Demo companies.** A demo never sends the photo, whatever `AI_IN_DEMOS` says: the screen is filled with the fictional
`SAMPLE_READING` ("Sample Parts Supply (fictional)"), labelled **Sample reading (demo)** (docs/DEMO_TENANTS.md §2). The
database accepts a simulated held reading only for a demo company.

**Evaluation.** Four fictional invoices rendered by `scripts/ai/render-parts-invoice-fixtures.mjs` into
`tests/fixtures/ai-parts-invoices/` (a printed invoice, a counter slip with only line totals, a smudged invoice whose
date must not be guessed, a photo that is not an invoice). `gradePartsInvoiceReading`: an invented line or value, or a
wrong one, is critical; a printed line left out fails the case without being critical. Run with `npm run ai:eval` or
the "AI evaluation (manual, paid)" workflow (it sets `AI_MODEL_PARTS_INVOICE_READING`); copy the evidence only from a
passing run.

**Owner steps to turn it on:** (1) decide that parts invoice photos may go to OpenAI (§17 disclosures apply, photos
named explicitly); (2) run the evaluation and commit its evidence; (3) with `AI_SEND_PHOTOS=on`, add
`parts_invoice_reading` to `AI_CAPABILITIES` and set `AI_MODEL_PARTS_INVOICE_READING`; the company must be on
`AI_COMPANY_ALLOWLIST`.

**Tests:** `tests/unit/parts-invoice.test.ts` (mocked provider: gate off without evidence, configuration, request,
checks, split, grading, review rules), `tests/db/parts-invoices.test.ts` (held readings: service role only, own person,
once), `tests/e2e/parts-invoice.spec.ts` (reading mocked in the browser, and AI off).
