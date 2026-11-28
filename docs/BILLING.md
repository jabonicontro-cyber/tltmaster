# Taviron billing (PAY1)

How Taviron bills its customer companies through Stripe, by card or ACH bank debit (owner decisions 2026-11-28,
master plan §12 PAY1). **Test mode only** until the owner opens the Stripe account and approves going live. PAY2 (a
hauling company's own customers paying its invoices through Stripe Connect) is a separate feature and is not built.

Migrations `20261120025700_taviron_billing` and `20261120025710_billing_read_only`, each with a tested rollback in
`supabase/rollbacks/`. Code: `src/server/payments/` (the only place that talks to Stripe), `src/lib/payments/`,
`src/app/api/stripe/webhook/route.ts`, Settings → Your Taviron plan (`src/components/settings/taviron-billing.tsx`),
the console's billing card and `/admin/billing`, `scripts/stripe-setup.mjs`.

## 1. How it works

**Who.** Only a company's owner sees and manages Taviron's bill: the permission `taviron_billing.manage` belongs to
the owner role and a database trigger refuses it for any other role (the permission editor does not offer it). It is
a money permission (two-step verification). A Taviron support visit can never see or change billing, a demo role
preview only narrows, and demo companies are never billed (their page is a labelled sample, DEMO_TENANTS §2).

**Prices** come only from `src/lib/site/pricing.ts`: per tier a monthly price, the annual commitment (10% off, paid
monthly) and the onboarding fee. Each is a Stripe price found by its lookup key, `taviron_<tier>_<monthly|annual|
onboarding>_<cents>` (`src/lib/payments/price-keys.ts`), created by `scripts/stripe-setup.mjs`. A price change on the
website makes a new key; companies already billed keep theirs. Before anything is charged the server checks that the
plan version recorded in the console has the published price; a mismatch is stopped with a message. A **custom plan**
is not billed through Stripe here.

**Founding price.** A Taviron Admin sets a percentage off per company on the console's company page (password entered
again; audited in the platform audit). It becomes a Stripe coupon (`duration: forever`) on that company's subscription.
The percentage lives in the database and in Stripe, never in site code; the company's owner sees it on their own page.
It applies to the monthly plan, not to the onboarding fee. A subscription is never created without it: when the
percentage was saved before Stripe was set up, or a Stripe call failed then, the coupon is created and recorded first;
if that fails, no subscription is created and the webhook fails so Stripe retries later. **Sync with Stripe** also
sends a missing coupon.

**Never billed.** Demo and practice companies, any company on the **Free beta** offer, and any company an Admin marks
**Never bill** (with a reason and the Admin's password entered again, both ways; Top Line's beta arrangement). Every billing step is refused for them, in the database,
and they are never read-only. A company without a plan set by Taviron is never billed either.

**Decision 1: onboarding fee at signing, plan from go-live or day 30.**

1. Taviron sets the plan, terms and offer on the console's subscription card (existing lifecycle, `20261118000300`).
2. The agreement is signed: an Admin records it (company page → Taviron billing → **Record as signed**, with the date),
   or the owner accepts it in Settings → Your Taviron plan. (What existed before: the onboarding checklist's
   "Agreement and onboarding fee" task and the lifecycle's onboarding fee record; there was no signed-agreement record,
   so `company_billing.agreement_signed_on` is new.)
3. The owner presses **Pay with card or bank account**: Stripe Checkout (Stripe's own page) charges the onboarding fee
   and saves the card or bank account for later (`setup_future_usage = off_session`; ACH collects the mandate there).
   When the fee was received outside Stripe or waived, the button is **Add card or bank account** (Checkout in setup
   mode, nothing charged). Only one payment page exists at a time: an open one of the same kind is reopened, any
   other open one is expired first, and one that was just paid stops a new attempt until the webhook has recorded it,
   so the fee cannot be paid twice by pressing again. If Stripe still reports a second onboarding payment, it is
   recorded, flagged on the company's billing card and under **Notes for the team**, and never refunded automatically.
4. The webhook records the payment (the lifecycle's onboarding fee becomes paid, the stage moves to onboarding) and the
   server creates the subscription with that payment method and `trial_end` = the start date: **day 30 after signing**
   (company time zone, midnight). Stripe calls this a trial; it only means nothing is charged before that date, and the
   billing cycle is anchored on it. There is no free trial beyond the demo. The subscription is created with one
   idempotency key per company and signed agreement, so two Checkout sessions or a retried webhook cannot make two.
5. When the company **goes live** before day 30 (Go Live Now in the console, or the scheduled go-live), the plan starts
   at once: the server ends the trial (`trial_end = now`). It runs right after Go Live Now, in the daily lifecycle job
   and from the console's **Sync with Stripe**; `public.billing_service_starts_due()` lists who is due.

**Decision 2: a failed payment.** The owner sees a banner and the plan page says what happened. Stripe retries
automatically (Smart Retries) and sends its own reminder emails; **Taviron sends no email for billing.** The first
failure starts **14 days of normal use** (`private.billing_grace()`); after that the company is **read-only** until it
is paid. Only Stripe's subscription state ends it: when the webhook reads the subscription back as active (or
trialing), the failure is cleared at once and everything works again on the next click. A paid invoice alone records
the money; a failure notice for an invoice already paid or void, or while the subscription is in good standing, is
ignored, so the 14 days never start or restart by mistake.

Read-only is enforced on the server (`assertPermission` / `assertAnyPermission` in `src/server/auth.ts` refuse
anything but `*.view`, `driver.portal` and `taviron_billing.manage`) **and in the database**: a row trigger
`a_billing_read_only` on every public table with a `company_id` (insert, update and delete; it runs first), so direct
REST writes and every SECURITY DEFINER function are covered. What stays open, and why:

- reading everything, signing in and two-step verification (auth and private tables), the audit log;
- **Download all your data** (it writes only the audit log);
- writes without a signed-in person: the Stripe webhook, cron jobs, the server's service-role records;
- **drivers on the road are never stranded**: a person who drives for the company (`driver.portal` and an active driver
  record) keeps My Day's entry points: arrived/left at a stop and its undo (`load_stop_mark`, `load_stop_mark_at`,
  `load_stop_undo`), delivery tickets, ticket photos and locations, proof of delivery, ticket mistake reports, field
  reports, vehicle inspections (with the work orders and out-of-service they raise), releasing a truck day. They are
  open per entry point: the trigger reads PostgREST's `request.path` (`/rpc/<function>`, which a client cannot fake),
  so whatever those functions write on the way is written, while the same tables stay closed to direct writes;
- everyone (each function still checks its own permission; security review 2026-11-28, decided on safety grounds):
  reporting a **safety incident**, **messages** (`comm_send_files`) and read marks, **acknowledging and resolving
  alerts**, a dispatcher **unassigning a truck or cancelling a load** (taking work off is not new work; new assignments
  and mechanics' work orders stay closed), marking notifications read, registering a phone for notifications, personal
  preferences and presence, help and support requests, giving Taviron support access, deleting one's own account;
- **removing access always works**: a sign-in turned off or removed, an accountant's access ended now (role and payroll
  unchanged), a customer portal sign-in revoked, a tracking link turned off. Only changes that reduce access pass;
  extending or giving access back is refused;
- not covered by the guard: stored files (Supabase Storage) and the `companies` row itself (no `company_id` column).

Everything else (orders, dispatch, quotes, invoices, people, settings, prices) answers: "Your Taviron account is
read-only until the overdue Taviron bill is paid. Nothing was changed. Everything stays visible and downloadable, and
drivers can keep working." Nothing is deleted.

**Decision 3: growing past the plan never blocks.** Trucks (active, not hired) and dispatch bases are counted against
the plan (`private.subscription_usage`, SUB1). Over the plan, the owner's page shows the next plan that fits, its price
from `pricing.ts` (with the founding discount) and **Confirm the change**. Nothing changes or is charged before that
click; the confirmation is audited (company history and platform audit), the lifecycle gets the new plan and agreed
amount, and the Stripe subscription moves to the new price from the next bill (no proration). If the owner has not
confirmed after 30 days, the existing SUB1 daily run proposes the change to the Taviron team, and `/admin/billing`
lists it under **Notes for the team**. A fleet larger than every listed plan is told Taviron will price it.

**Decision 4: sales tax.** Stripe Tax is wired (`automatic_tax[enabled]` on Checkout and the subscription, address
collection in Checkout) behind `STRIPE_TAX_ENABLED`, **off by default**. Prices are created "before tax"
(`tax_behavior = exclusive`), so turning it on later needs no new prices.

**Idempotency and safety.** The webhook checks Stripe's signature over the raw body (HMAC-SHA256, 5-minute timestamp
tolerance, constant-time comparison, any `v1` during a secret roll; `src/server/payments/signature.ts`), stores every
event id once (`private.stripe_events`: a replay answers 200 and does nothing; a concurrent duplicate answers 409; a
failed one is retried by Stripe), ignores live events on test keys, finds the company only from the Stripe customer
Taviron recorded, and reads the subscription back from Stripe so event order does not matter. Every Stripe call that
creates or changes something carries an idempotency key. Taviron stores only Stripe ids, statuses, plan keys, dates
and the amounts Stripe reported paid; card and bank details are only ever typed on Stripe's pages.

**Test and live mode share one database.** Preview runs test keys and Production live keys against the same
database. Every Stripe id is stored with its mode (`company_billing.stripe_mode`) and every payment with Stripe's
`livemode`. A call from the other mode treats the stored customer, subscription, coupon and payment state as none and
sets it aside (`private.billing_mode_reset`, noted in the platform audit). Only **live** payments mark the onboarding
fee paid in the lifecycle and count as collected; test payments are labelled **Test** on the billing card, on
`/admin/billing` and on Revenue over time, and the owner's page says it is Stripe test mode. Read-only and the payment
banner follow the company's current billing record in either mode, so test only with a company made for testing
(never a real customer) while Preview and Production share the database.

**The console.** Admins: the company page's **Taviron billing** card (status, agreed against what Stripe charges,
collected so far, payments, failed events, Record as signed, Founding price, Never bill, Sync with Stripe) and
`/admin/billing` (every customer company, agreed and collected this month and in all, payment failed, read-only, notes
for the team). Revenue over time keeps its agreed figures and adds a **Collected through Stripe** table. Support staff
see only the status words (payment failed, read-only) on the company access desk.

## 2. What the owner of Taviron does (in this order)

1. **Create the Stripe account** (stripe.com) for Taviron's legal entity. Stay in **test mode**.
2. **Test keys into Vercel, Preview only first:** Vercel → Settings → Environment Variables, environment *Preview*:
   `STRIPE_SECRET_KEY` = the test secret key (`sk_test_…`, or a restricted `rk_test_…` key with write access to
   Customers, Checkout Sessions, Customer Portal, Subscriptions, Prices, Products, Coupons and read access to Payment
   and Setup Intents). Never paste a key into a chat; Claude never needs to see it. Do not set
   `STRIPE_LIVE_APPROVED`.
3. **Prices:** with the test key in your terminal (not in a file you commit), run
   `STRIPE_SECRET_KEY=sk_test_… node scripts/stripe-setup.mjs` to see what is missing, then the same with `--apply` to
   create the products and prices. Running it again changes nothing.
4. **Webhook:** Stripe Dashboard → Developers → Webhooks → Add endpoint `https://<preview or production address>/api/stripe/webhook`
   with the events `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed`, `invoice.paid`, `invoice.payment_failed`,
   `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`. Copy its signing
   secret (`whsec_…`) into Vercel as `STRIPE_WEBHOOK_SECRET` (same environment as the key). Redeploy.
5. **Customer Portal:** Stripe → Settings → Billing → Customer portal: allow updating payment methods and viewing
   invoices; turn **off** cancelling and switching plans (those go through the agreement and Taviron).
6. **Failed payments:** Stripe → Settings → Billing → Revenue recovery: turn on **Smart Retries** and the **customer
   emails** for failed payments and for expiring cards; when all retries fail, choose **mark the subscription as
   unpaid** (not cancel), so the bill can still be paid and the company is restored the moment it is.
   Also turn on Stripe's email receipts for successful payments (Settings → Customer emails).
7. **Payment methods:** Settings → Payment methods: card and **ACH Direct Debit** (US bank account) enabled.
8. **Test it:** on Preview, an Admin sets a real test company's plan and records the agreement; its owner pays with
   Stripe's test card `4242 4242 4242 4242` or a test bank account; check the console's billing card and Stripe.
9. **Sales tax (later, after the accountant's advice):** register in the states the accountant names in Stripe → Tax,
   set the origin address, then set `STRIPE_TAX_ENABLED=yes` in Vercel and redeploy. New Checkout sessions and new
   subscriptions then collect tax; existing subscriptions are changed in Stripe (or ask Claude for a one-off update).
10. **Before going live:** test only with a company made for testing. When the live keys are in, the first live
    action for each company sets its test records aside (customer, subscription, coupon, test payments' effect); check
    `/admin/billing` that no real company still shows **Test**, and keep Preview on test keys.
11. **Going live (only after you approve it):** activate the Stripe account, create live products and prices with the
    live key (`STRIPE_LIVE_APPROVED=yes node scripts/stripe-setup.mjs --live --apply`), add the live webhook endpoint
    and secret, then set in Vercel *Production*: `STRIPE_SECRET_KEY` (live), `STRIPE_WEBHOOK_SECRET` (live) and
    `STRIPE_LIVE_APPROVED=yes`. **Only the owner sets `STRIPE_LIVE_APPROVED`.** Without it a live key is refused and the
    pages say billing is not set up; nothing is charged.
12. Mark Top Line (and any other free arrangement) **Never bill** on its console company page, or keep it on the Free
    beta offer.

Without any Stripe key the owner's page says **Billing is not set up yet** (the plan is still shown, the agreement can
still be accepted, there is no button that would fail) and the console says the same.

## 3. Tests

- Unit: `tests/unit/stripe-webhook.test.ts` (signature: good, bad, other secret, changed body, old and future
  timestamp, malformed, secret roll; both API shapes; the handler's replay, busy, live-mode and unknown-customer cases),
  `tests/unit/taviron-billing.test.ts` (prices from pricing.ts, keys, founding not in site code, start date, trial_end,
  14 days, read-only rule, live-key refusal, tax switch, mock base only locally, Stripe-only hosted pages, encoding).
- Database: `tests/db/taviron-billing.test.ts` (owner-only permission and trigger, dispatcher/other company/support
  visit/signed-out refused, service role only for Stripe writes, agreement, never billed for demo, free beta and never
  bill, console Admin vs Support, founding with fresh password, idempotent events, onboarding fee once, failed payment →
  14 days → read-only → paid restores, go-live before day 30, owner-confirmed plan change, custom size, rollback and
  re-apply), `tests/db/billing-read-only.test.ts` (every company table guarded, REST insert/update/delete and a
  function refused, reads and the audit log open, drivers' stop, inspection with work order and safety report open,
  turning access off open and on refused, demo and never bill never read-only, service role writes),
  `tests/db/tenancy.test.ts` (reviewed definer list).
- Browser, Stripe mocked (`tests/e2e/taviron-billing.spec.ts` with the local mock `tests/e2e/stripe-mock.ts`; never
  Stripe): without settings, "not set up yet"; with `E2E_STRIPE_MOCK=1` and the app started with
  `STRIPE_SECRET_KEY=sk_test_e2emockkey0000000000 STRIPE_WEBHOOK_SECRET=whsec_e2emocksecret00000000
  STRIPE_API_BASE=http://127.0.0.1:12111`: Admin records the agreement, owner to Checkout, signed webhooks, active,
  Manage billing to the portal, failed payment banner, read-only and a refused change, paid again, upgrade confirm,
  console overview and founding price. `STRIPE_API_BASE` is accepted only for `127.0.0.1`/`localhost` with a test key.
- With real **test** keys (opt-in, by hand, never in CI): `node scripts/stripe-setup.mjs` (check mode) lists what
  exists in the Stripe test account; the Preview walkthrough in §2 step 8 checks the rest.
