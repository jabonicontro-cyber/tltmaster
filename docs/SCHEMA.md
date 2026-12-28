# Database schema

Migrations: `supabase/migrations/` (apply in filename order). All IDs are UUIDs;
human-readable numbers (`C-00001`, `Q-2026-0001`) come from `document_sequences`.
Timestamps are `timestamptz`; calendar dates (quote date, expiration) are `date`.
Money is integer cents (`bigint`); quantities are `numeric(12,3)`; percentages are
basis points (`525` = 5.25%).

## Companies and access

Every business table below carries `company_id` (see docs/ARCHITECTURE.md →
Companies). Relations between business tables are composite foreign keys
`(company_id, …)`, so a row can only reference rows of its own company.

| Table | Purpose |
| --- | --- |
| `companies` | Tenant: name, unique slug, active. Top Line Trucking is `00000000-0000-4000-8000-000000000001`. |
| `company_memberships` | User ↔ company with `role` (`owner`/`office`/`dispatcher`/`mechanic`/`driver`, null = waiting for a role) and `active`. Unique per (company, user). |
| `profiles` | One row per Supabase Auth user: name, email, `active_company_id` (which company to work in when the user has several memberships). Created by trigger on `auth.users`. No role. |
| `permissions` | Global catalog of permission codes (`quotes.edit`, `pricing.override`, …). |
| `role_permission_defaults` | Global default grants copied to each new company. |
| `role_permissions` | Per company: which role has which permission. Owner always has all. |
| `company_settings` | One row per company: name/address/contact, timezone, default tax rate, quote validity and follow-up days, default terms, footer; branding (N15): `brand_logo` (PNG/JPEG/WebP data URL ≤400 000 chars), `brand_color`, `brand_sidebar_color` (hex or empty). |
| `document_sequences` | Per company: prefix, year handling, padding and next value for customer, quote, order and ticket numbers. |
| `audit_events` | Append-only log per company: who, when, action, entity, summary, JSON details of changed fields. |

### Early access and onboarding (private schema, not reachable through the API)

| Table | Purpose |
| --- | --- |
| `private.early_access_codes` | Operator-issued codes: `code_hash` (SHA-256 of the normalized code, unique — the code is never stored), `label`, `max_uses` (1–1000), `expires_at`, `revoked_at`, `revoke_reason`. |
| `private.early_access_redemptions` | One use of a code: `code_id`, `user_id`, `company_name`, `request_key` (unique; makes retries idempotent), `status` (`reserved` → `completed`), `company_id`. At most one pending reservation per account. |
| `private.access_attempts` | Failed and successful code attempts by scope (`ip`, `email`, `user`) and keyed hash, for rate limiting (failures in the last 15 minutes). |

Functions: `early_access_check`, `early_access_reserve`, `early_access_request`,
`early_access_create_code`, `early_access_list_codes`, `early_access_revoke_code`
(service role only); `my_onboarding`, `complete_company_onboarding`,
`create_company_with_access_code`, `my_companies`, `switch_company`,
`add_existing_member` (signed-in users, checked inside). `add_company_member` and
`set_user_access` let only owners grant or remove the Owner role. Migration
`20261020000100_company_onboarding.sql`.

### Coordination (N10)

| Table | Purpose |
| --- | --- |
| `order_urgencies` | An order flagged urgent: reason, optional `needed_by`, `state` (`awaiting_acknowledgement` → `acknowledged` / `evaluating` / `waiting_for_information` / `blocked` / `assigned` → `resolved` or `canceled`), who flagged and who acknowledged. One open flag per order; closed flags are read-only history. Read with `orders.view` or `dispatch.view`. |
| `order_urgency_events` | Append-only history of each flag (flagged, updated, state changed, closed with the order). |
| `user_preferences` | Per user and company: Command Center layout (`order`, `collapsed` section ids). Own rows only. |
| `exception_dismissals` | Per user and company: a non-urgent Command Center item hidden until `hidden_until`. Own rows only; never resolves anything. |

`company_settings.urgent_ack_minutes` (5–1440 or null) sets the escalation time. Functions:
`flag_order_urgent`, `update_order_urgency`, `save_my_preference`, `hide_exception`,
`unhide_exception`. Migration `20261021000100_command_center_coordination.sql`.

### Early-access gate (N12, private schema)

| Table | Purpose |
| --- | --- |
| `private.early_access_codes.purpose` | `company_signup` (N9) or `site_access` (gate); a code never works for the other purpose. |
| `private.site_access_grants` | One per admitted device: code, expiry (≤ code expiry), keyed hash of the address, last seen, revocation. |
| `private.early_access_audit` | Code created / revoked, devices revoked — who (database role) and when. |

Service-role functions: `site_access_redeem`, `site_access_validate`,
`site_access_revoke_grants` (plus `early_access_create_code` with a purpose,
`early_access_list_codes`, `early_access_revoke_code`).

## Customers

| Table | Purpose |
| --- | --- |
| `customers` | Number, name, type (commercial/residential), main email/phone, billing address, PO requirement + instructions, payment terms (informational), optional `price_list_id`, tax-exempt flag, notes, `active`, `is_sample`. |
| `customer_contacts` | People at the customer; at most one active primary contact; billing flag. |
| `customer_sites` | Delivery / job-site addresses with directions; latitude/longitude reserved for routing. |

## Catalog and pricing

| Table | Purpose |
| --- | --- |
| `units_of_measure` | Per company (key `(company_id, code)`): `ton`, `load`, `cu_yd`, `hour`, `mile`, `day`, `each` (+ your own). |
| `materials` | Name, optional code, default unit, taxable default. |
| `charge_items` | Non-material charges: hauling, service, surcharge, discount, other; per unit or % of subtotal. |
| `price_lists` | `Standard rates` (exactly one per company) plus customer-specific or shared lists. |
| `price_list_entries` | Rate (cents per unit) or percentage for a material/charge, with `effective_from`/`effective_to` for history. |

Price resolution for a quote line (`private.resolve_price`, `public.effective_prices`):
the customer's price list entry effective on the quote date → the standard
list entry → no configured price (rate entered manually).

## Quotes

| Table | Purpose |
| --- | --- |
| `quotes` | Header: number, customer, status (`draft`, `sent`, `accepted`, `declined`, `expired`, `canceled`), current revision, accepted revision, sent/accepted/closed times. |
| `quote_versions` | One row per revision: contact, job site, dates, project, PO, instructions, terms, internal notes, tax rate, computed totals, `locked_at` (issued), `sent_at`, and `bill_to_snapshot` / `company_snapshot` captured when issued. |
| `quote_lines` | Per revision: kind, calculation method, material/charge reference, description, unit + label, quantity, rate or percent, the configured rate at the time, price source (`customer`/`standard`/`manual`/`override`), taxable, amount. |
| `quote_status_events` | Append-only status history with notes. |
| `email_deliveries` | Every delivery attempt: channel (email/manual), status (`sent`/`failed`/`preview`/`test_sent`), recipients, subject, body, provider message id, error, linked document. Append-only. |
| `documents` | Generated PDFs that were sent: filename, SHA-256, size. Append-only. |
| `quote_list` (view) | Quote + customer + current revision for lists (security-invoker, so RLS applies). |

### Quote functions (all `SECURITY DEFINER`, permission-checked)

| Function | Does |
| --- | --- |
| `save_quote_draft(payload)` | Create quote (allocates number) or update the current draft revision; validates; resolves prices; enforces `pricing.override`; replaces lines; computes totals; optimistic concurrency via `edit_seq`. |
| `issue_quote_version(quote, edit_seq)` | Locks the current revision and captures snapshots (before emailing). |
| `record_quote_delivery(...)` | Records an email attempt; on success marks the quote Sent; on failure/test releases the lock. |
| `mark_quote_sent(quote, edit_seq, note)` | Issue + record a manual delivery in one transaction. |
| `revise_quote(quote, reason)` | New draft revision copied from the issued one. |
| `set_quote_status(quote, status, note)` | Accepted/declined/expired/canceled with transition rules. |
| `remove_sample_data()` | Owner-only cleanup of fictional records (including orders created from sample quotes). |

### Totals

```
per-unit line   amount = round(quantity × rate)                       (cents, half away from zero)
percent line    amount = round(base × percent / 100)                  base = Σ per-unit, non-discount lines
discount line   amount is negative
subtotal        = Σ non-discount lines
discounts       = −Σ discount lines
taxable         = max(0, Σ lines marked taxable)
tax             = round(taxable × tax rate)
total           = subtotal − discounts + tax
```

## Orders

| Table | Purpose |
| --- | --- |
| `orders` | Order number (`O-2026-0001`), customer, status (`draft`, `confirmed`, `scheduled`, `dispatched`, `in_progress`, `partially_completed`, `completed`, `on_hold`, `canceled`) and `status_note` (last reason), **`source_quote_id` (unique) + `source_quote_version_id`** — the permanent link to the quote and the exact revision accepted, null for direct orders — bill-to snapshot, contact (`contact_id` + copied name/email/phone), job site, project, PO, instructions, terms, internal notes, tax rate and totals. Scheduling: `order_date`, `requested_date`, `scheduled_start` / `scheduled_end` (date range), `window_start` / `window_end` (daily time window), `scheduling_notes`. `edit_seq` (optimistic concurrency), `confirmed_at`, `completed_at`, `canceled_at`, `updated_by`. |
| `order_lines` | Line items with pricing snapshots (rate, configured rate at the time, price source incl. overrides, discounts). Quote-linked orders: copies of the accepted revision's lines plus `source_quote_line_id`. |
| `order_status_events` | Append-only order status history (from, to, note, who, when). |
| `order_list` (view) | Order + customer + source quote number + scheduling fields + material summary for lists (security-invoker). |

### Order rules

- **Pricing protection** (triggers `orders_guard_pricing`, `order_lines_guard`, which
  also bind the database owner): lines, totals, tax rate, terms and customer can
  change only while the order is a **direct order in Draft**. Order number and
  source quote never change. Lines are otherwise written only by the quote
  conversion (`tlt.order_conversion` transaction flag) or removed by the owner-only
  sample purge.
- **Status transitions**: `private.order_transition_allowed` (table in
  docs/IMPLEMENTATION_PLAN.md §5a, mirrored by `src/lib/orders/status.ts`).
  Confirming a draft and canceling need `orders.edit`; every other move needs
  `orders.schedule`. `orders.create` also confirms a direct draft the person
  started themselves (`private.require_order_transition`, `20261120009900`). Scheduled / dispatched / in progress need a scheduled date;
  on hold and canceled need a reason; confirming needs a line. Completed and
  canceled are final: no further status, detail or schedule changes.
- **Checks**: scheduled end ≥ start (no end without a start); time window both or
  neither, end after start; requested and scheduled dates not before the order date.

### Order functions (all `SECURITY DEFINER`, company- and permission-checked)

| Function | Permission | Does |
| --- | --- | --- |
| `save_order_draft(payload)` | `orders.edit`, or `orders.create` for a new order and the person's own draft | Create a direct order (allocates number, status Draft) or update its draft: customer, contact, site, dates, terms, tax, lines priced like quotes on the order date; `pricing.override` for overrides and discounts; `edit_seq` conflict check. With only `orders.create` (`private.require_order_draft_save`, `20261120009900`): someone else's or a confirmed order is refused, and so is a customer on credit hold (new order or changed customer). |
| `update_order_details(order, edit_seq, payload)` | `orders.edit` | Contact, job site, project, PO, instructions, internal notes, requested date of any open order. Never prices. Audits a field diff. |
| `update_order_schedule(order, edit_seq, payload)` | `orders.schedule` | Scheduled date range, time window, scheduling notes. Audits a field diff. |
| `set_order_status(order, status, note, edit_seq)` | per transition | Applies the transition rules, sets timestamps, writes a status event and an audit entry. Draft to confirmed also with `orders.create` for the person's own direct draft. |
| `convert_quote_to_order(quote)` | `orders.edit` | See below. |

Audit entries of orders (`entity_type = 'order'`) are readable by everyone with
`orders.view` in the company (policy `audit_read_orders`); the rest of the audit
log needs `audit.view`.

`convert_quote_to_order(quote_id)` (`SECURITY DEFINER`, requires `orders.edit`):
locks the quote row, returns the existing order (`created: false`) if the quote
was already converted, otherwise requires status `accepted` and an issued
accepted revision, allocates an order number, copies header and lines, sets the
order to **Confirmed** (recording the order date, contact and confirmation time), and writes order history and audit events on both the
order and the quote. The unique `source_quote_id` is the final guard against
duplicates. Once converted, the quote's status can no longer change
(`quotes_guard_converted` trigger). Clients have read-only access to order
tables, and the pricing triggers above keep the accepted prices, so prices on an
order cannot be changed around the owner-only override rules. Orders created from
sample quotes, and direct orders of sample customers, are removed with the sample data.

## Fleet

| Table | Purpose |
| --- | --- |
| `trucks` | Unit number (unique per company, case-insensitive), `truck_type`, make, model, year, VIN, plate. `weight_capacity` + `weight_unit` (`ton` / `lb`) and `volume_capacity` + `volume_unit` (`cu_yd`), each pair both-or-neither, `NULL` = unknown; `capacity_source`, `capacity_verified_at/by`. `active`; `service_status` (`in_service` / `out_of_service`) with `out_of_service_reason` (required when out), `out_of_service_since`, `expected_return_date`. |
| `trailers` | Same as trucks with `trailer_type`, `compatible_truck_types truck_type[]` (empty = not recorded), `compatibility_notes`, `default_truck_id` (same company). Own service status. |
| `equipment_status_events` | Append-only service-status history (truck or trailer, from, to, reason, expected return, who, when). |
| `drivers` | Optional `user_id` → `company_memberships (company_id, user_id)` (one driver per account), or a `name`; employee number (unique per company), phone, hire date, active, notes. `hauler_id` set = a hired-truck driver (another company's, 20261120003700). |
| `employees.driver_id` (People link) | Every driver of the company's own has exactly one People record (`employees`, unique per company and driver; owner decision 2026-11-09, migration `20261120010000`). A one-time backfill created the missing ones, and the triggers `driver_person_insert` / `driver_person_update` on `drivers` (security definer `private.driver_person_insert` / `driver_person_update`, helper `private.driver_person_add`, `search_path = ''`, acting on the driver's own company only) keep it so however a driver is created (Fleet, import, demo seed): a driver with a login joins that login's record when it has no driver, else a new record (name as Fleet shows it, phone, hire date, `operations`, active or inactive from the driver). A Fleet rename follows while the People name still equals the old driver name; deactivating or reactivating a driver without a login sets the record inactive or active (on leave and terminated stay); a new driver record for a login whose record sits on a driver no longer that login's takes the record, and the earlier driver gets its own. Hired-truck drivers get no People record. Rollback (`supabase/rollbacks/20261120010000_driver_people.down.sql`) removes the triggers and functions and keeps the records. Because a People record references its driver (`on delete restrict`), an import revert keeps such drivers deactivated instead of deleting them. |
| `driver_qualifications` | `kind` (`cdl`, `medical_card`, `hazmat`, `twic`, `other`), `cdl_class` (required for CDLs), endorsements, description (required for other), issuing state, issued / expires (`NULL` = unknown), `verified_at/by`, notes. No license numbers. |
| `vehicle_document_rules` | Per company and document kind (registration, insurance, inspection, permit): `block` or `warn` for an expired document; no row = default (insurance and registration block, inspection and permit warn). Read by the company; set only through `set_document_rule` (settings.manage). `vehicle_documents.verified_at/verified_by`: a person confirmed the record (`verify_vehicle_document`, fleet.edit); only a verified expired document on a blocking kind blocks assignment (`assignment_eligibility`, `check_assignment`). |
| `pto_banks` | A company's time-off banks: name, the request categories that draw from it (one active bank per category; several categories = a combined bank), eligible employment types, waiting period in days from the hire date, active. Readable by the company; changed only through `pto_bank_save` (time_off.balances). |
| `pto_policies` | How a bank earns hours per employment type: method (`annual_grant` amount on a month/day; `hours_worked` amount per `per_hours`; `per_pay_period` amount each weekly/biweekly/semimonthly/monthly period from `anchor_date`), optional `max_balance`, plan-year start, `carryover_cap` (null = unlimited; requires `forfeiture_reviewed`), `effective_from`, active (one active per bank and type). |
| `pto_hours_worked` | Append-only eligible hours per employee and ended period (`source` manual or integration), the basis of hours-worked accrual; readable by the employee and time_off.balances. Accruals post into `pto_ledger` with a unique `period_key` so a repeated `pto_run_accruals` adds nothing. |
| `pto_ledger` | Append-only balance history per employee and bank: grant, adjustment (reason required), usage (posted when a request on the bank is approved), usage_reversal (when approved time off is canceled). Balance = sum of hours. Readable by the employee (own) and time_off.balances; written only by functions. `time_off_requests.pto_bank_id` records the bank a request draws from. |
| `driver_list` (view) | Drivers with a display name (the linked account's name, else the stored name; in a demo company the stored name first, so the presenter appears as the persona — migration `20261111000100`) and the account's active flag and role (security-invoker; names via `private.member_summary`, limited to the caller's company). |
| `private.demo_person_name(company, user)` (function) | Demo companies only: the person's employee name, else their driver name; null for real companies. Used first in history lines, field reports, My Day, operational exceptions and assignment labels (migration `20261111000300`; security definer, `search_path = ''`, not executable by API roles). |

### Fleet rules

- **Writes**: tables are written directly under RLS (`fleet.edit`), but the service
  columns have no client grants: `set_equipment_service_status(kind, id, status,
  reason, expected_return)` (`fleet.service`) changes them and writes the history.
  Trucks, trailers and drivers are never deleted (deactivate); qualifications may
  be deleted (audited).
- **Verification**: clients send any non-null `*_verified_at` to mean "verified";
  the trigger `private.stamp_fleet_row` records the time and the user, keeps the
  original stamp when the values are unchanged, and the app clears the flag when
  values are edited.
- **Eligibility**: `check_assignment_eligibility(truck, trailer, driver, on)`
  (`fleet.view`) returns `{eligible, blockers[], warnings[]}` — rules in
  docs/IMPLEMENTATION_PLAN.md §5b; helpers `private.qualification_check`,
  `private.cdl_class_rank`. Shop work (owner decision 2026-11-09, migration
  `20261120009800`): an open safety-critical work order (`*_safety_restricted`),
  a work order scheduled for the load date that is not finished
  (`*_shop_scheduled`), and shop work in progress or waiting for parts on any
  date (`*_shop_work_open`) are all blockers for the truck or trailer. The app
  applies the same rule everywhere through `src/lib/fleet/readiness.ts`
  (out of service: not ready today; on a later day ready from the expected
  return date, a planning projection only).
- **History**: audit triggers on every fleet table; fleet audit entries are
  readable with `fleet.view` (policy `audit_read_fleet`).

## Dispatch

| Table | Purpose |
| --- | --- |
| `order_loads` | Planned trips of an order: `load_number` (per order), `load_date`, `start_time`, `end_time` (local business time) and the derived `starts_at` / `ends_at` (timestamptz in the company's timezone), optional `planned_quantity` + `unit_code` (company units, both or neither), notes, `status` (`planned` / `canceled`, with reason). Must fall within the order's scheduled dates; the order must be Scheduled, Dispatched, In progress or Partially completed. |
| `dispatch_assignments` | Truck, optional trailer and driver for a load, with the load's interval copied in; `status` (`active` / `canceled` with reason), note, accepted eligibility `warnings`, `replaces_assignment_id`. One active assignment per load. Immutable except cancellation; never deleted. |
| `dispatch_recommendation_rejections` (N15) | A dispatcher's rejection of one Smart Dispatch truck–driver pair for a load, with an optional reason; `cleared_at`/`cleared_by` when reconsidered. One active row per pair. Written only by `reject_dispatch_recommendation` / `reconsider_dispatch_recommendations` (`dispatch.edit`); read with `dispatch.view`. |

### Dispatch rules

- **No double-booking**: `EXCLUDE USING gist` on `(truck_id | trailer_id | driver_id, tstzrange(starts_at, ends_at, '[)'))` for active rows — half-open intervals, so back-to-back loads are allowed; holds under concurrent requests.
- **Eligibility**: `assign_load` applies the fleet rules (`private.assignment_eligibility`) on the load date, plus "a tractor needs a trailer"; blockers refuse, warnings are stored.
- **Functions** (`dispatch.edit`): `save_order_load(payload)`, `cancel_order_load(load, reason)`, `assign_load(load, truck, trailer, driver, note, replace_assignment_id)`, `cancel_assignment(assignment, reason)`. Changing an assigned load's time re-checks eligibility and conflicts.
- **Order changes**: canceling an order, putting it on hold or moving it back to Confirmed cancels its active assignments that have not ended (trigger `orders_release_assignments`); canceling also cancels its planned loads.
- **Reading**: `dispatch.view` or `orders.view`; no client writes.

## Delivery tickets

| Table | Purpose |
| --- | --- |
| `delivery_tickets` | One row per **revision**. `ticket_number` (per-company `ticket` sequence, e.g. `T-2026-00001`) stays the same across revisions; `revision`, `supersedes_id`. `status` (`submitted`, `needs_review`, `accepted`, `voided`, `superseded`). References (same company): order, load, the assignment active at submission, order line (and its material), truck, trailer, driver, unit. Actual `delivered_at`, `quantity numeric(12,3)` + `unit_code` (explicit, never defaulted or converted), `external_reference` (paper/scale ticket number), notes, `review_reasons[]`, `snapshot` (order/load numbers, customer, line description and unit, truck/trailer unit numbers, driver name, planned quantity), `correction_reason`, review and void metadata, `submission_key` (idempotency). |
| `delivery_ticket_events` | Append-only history per ticket number: submitted, flagged, accepted, voided, corrected (with field changes). |

### Ticket rules

- **Writes** only through `submit_delivery_ticket(payload)` (`tickets.edit`),
  `correct_delivery_ticket(ticket, payload, reason)` (`tickets.edit`; an accepted
  ticket needs `tickets.review`) and `review_delivery_ticket(ticket, accept | flag
  | void, note)` (`tickets.review`; flag and void need a reason). Reading:
  `tickets.view` or `orders.view`.
- **Validation** (`private.prepare_ticket`): planned load with an active
  assignment; order Scheduled / Dispatched / In progress / Partially completed /
  Completed; per-unit order line of that order; quantity > 0 with ≤ 3 decimals,
  whole numbers for `load` and `each`; delivery time not in the future and not
  over a year ago; truck / trailer / driver of the company.
- **Review flags** (status `needs_review`): unit differs from the order line,
  delivered on another day than planned, equipment differs from the assignment,
  no external reference, another ticket on the load, reused external reference.
- **Immutability**: revisions never change except status and review/void
  fields along allowed paths (`guard_delivery_ticket`); never deleted (except
  with their sample order). A load with live tickets cannot be canceled
  (`order_loads_guard_tickets`), nor can its order.
- One current revision per number (partial unique index); repeated submissions
  return the same ticket (unique `submission_key`).

### Ticket processing (N11)

- `company_settings.ticket_reference_required` — flag tickets without a paper/scale number
  (default true).
- `begin_ticket_scan(ticket, upload_key, mime, size, sha256)` / `attach_ticket_scan(attachment,
  ticket)` — office scans of paper tickets into `ticket_attachments` (same rules as driver
  photos); history action `photo_added` on `delivery_ticket_events`.
- View `verified_delivery_inputs` — accepted current revisions: ticket, revision,
  `supersedes_id`, order, load (date, times), assignment, order line, material, driver,
  truck, trailer, delivered at, quantity, unit, paper #, verified by/at. Security invoker
  (tickets.view); no money.

## Billing readiness

Readiness is **derived**, not stored: four `security_invoker` views compute it
from the records on every read (the caller's RLS applies).

| View | One row per | Gives |
| --- | --- | --- |
| `billing_load_status` | planned load of an order that is Scheduled / Dispatched / In progress / Partially completed / Completed | `is_due` (planned end passed, or order Completed), live / accepted / pending ticket counts, `delivered_quantity` (live tickets in the load's planned unit), `other_unit_count`, voided ticket numbers, `documentation_state` (`missing`, `not_due`, `needs_review`, `documented`), `quantity_check` (`no_tickets`, `not_planned`, `units_differ`, `match`, `over`, `under`) and `quantity_difference`. Canceled loads are not listed. |
| `billing_line_status` | per-unit, non-discount order line of such an order | Ordered vs delivered (live tickets for the line in the line's unit); `quantity_check` evaluated once the order is Completed (`in_progress` before); `pricing_check` (`ok`, `zero_rate`). Prices are shown, never recalculated. |
| `billing_exceptions` | exception | `load_quantity`, `load_units_differ`, `line_quantity`, `line_units_differ`, `line_no_tickets`, `line_zero_rate`, `po_missing` (customer requires a PO, order has none), with expected / actual quantity, unit and difference, and a `key` holding the compared values. Since BILL1 (`20261120027300`) a hauling line with no tickets of its own that follows the order's one material line (same unit) is not a `line_no_tickets` exception, and a `line_no_tickets` key carries the marker `billed-delivered` (the line is billed $0), so acknowledgments made under the older meaning (billed as ordered) no longer count. |
| `billing_order_status` | order in scope | Counts, service dates (first/last load, else scheduled dates), `exceptions_fingerprint` (md5 of the exception keys), `documents_fingerprint` (md5 of current ticket ids and statuses), the current acknowledgment, the active handoff, `changed_since_handoff`, `readiness`, and (N15) `fulfilled` / `fulfillment_gap` from `order_fulfillment`. |
| `order_fulfillment` (N15) | every order | Planned loads, loads still to run, delivered loads without an accepted ticket, pending and accepted tickets, short and other-unit lines; `fulfilled` and the first `gap`. A fulfilled order can be billing-ready without being marked Completed. |

**Readiness precedence** (first that applies): `handed_off` › `missing_documentation`
(a due load without a live ticket, or a Completed order with no ticket) ›
`needs_review` (a live ticket not accepted) › `blocked` (exceptions without a
current acknowledgment) › `in_progress` (order not Completed) › `ready`.

| Table | Purpose |
| --- | --- |
| `billing_reviews` | Append-only office acknowledgment of an order's exceptions: `fingerprint`, the exceptions as reviewed (JSON), required `reason`, who and when. Counts only while the order's current fingerprint matches. |
| `billing_handoffs` | Batch: `batch_number` (per-company `billing` sequence, `B-2026-0001`), reference, notes, `submission_key` (idempotency), who and when, `export_count` / `last_exported_at/by` (file downloads). |
| `billing_handoff_orders` | Order in a batch with the `documents_fingerprint` and a frozen `snapshot` (order header and totals, all lines with accepted prices, accepted tickets). `reverted_at/by` + `revert_reason` when undone. Partial unique index: one active handoff per order. Since BILL1 the snapshot is billed by the delivered quantity (`billing_rule: "delivered"`, below): each line's `quantity` and `amount_cents` are what is charged, with `ordered_quantity`, `ordered_amount_cents`, `billed_from` and `follows_line_id` beside them, and the order's totals are the billed ones (`ordered_total_cents` keeps the order's). Older snapshots are kept as they were. |

**What is billed (BILL1, owner decision 2026-11-30, `20261120027300`).** One rule, `private.billing_line_charges(order)`
(with `private.billing_order_totals`), used by the handoff snapshot, the billing preview (`billing_charges(orders)`,
`billing.view`, the caller's company and bases), the ticket shares and the Profit report: a per-unit line billed from
tickets (not a discount, its charge item needs a ticket) charges the quantity of its **accepted** tickets in its own unit
× its rate (`billed_from = delivered`); a hauling line with no tickets of its own follows the order's one per-unit
material line in the same unit (`follows_material`); any other such line with nothing delivered is billed 0
(`not_delivered`, keeping its `line_no_tickets` exception, which must be acknowledged); discounts and charges billed
without a ticket keep their entered quantity (`as_ordered`); percentages are recomputed on the billed per-unit base.
Tax is the order's rate on the billed taxable amount. `private.invoice_lines_check` (trigger on `invoices`, on insert
and on issue) refuses a per-unit line whose amount is not round(quantity × rate), totals that do not add up, and lines
from a handoff made before the rule that charge a quantity other than the delivered one
(`private.lines_bill_ordered`); such handoffs are also left out of `invoice_combine_candidates` and refused by
`accounting_begin_send` (undo the handoff and hand the order off again).

### Billing functions (all `SECURITY DEFINER`, company- and permission-checked)

| Function | Permission | Does |
| --- | --- | --- |
| `acknowledge_billing_exceptions(order, fingerprint, reason)` | `billing.manage` | Records the acknowledgment if the fingerprint still matches (else `PT409`); reason required; audited on the order. |
| `hand_off_orders(order_ids, reference, notes, submission_key)` | `billing.manage` | Locks the orders, their loads and tickets; refuses orders outside the caller's dispatch bases (since `20261120027300`; owners and people without a base list are not limited); refuses orders already handed off (`PT409`) or not `ready`; allocates the batch number; stores snapshots; audits each order. Repeating the key returns the same batch. |
| `revert_billing_handoff(handoff_order, reason)` | `billing.manage` | Undoes one order's handoff once, with a reason; audited. |
| `record_billing_export(handoff)` | `billing.view` | Counts and logs a download of the batch file. |

Guards: batch rows change only by counting downloads; handoff rows only by being
undone once; acknowledgments are append-only; deletes only with a sample order.
Reading: `billing.view` (owner, office). Clients have no write grants.

**Handoff file** (`/billing/batches/[id]/csv`, format `tlt-billing-handoff-v2` since BILL1):
one row per order line from the frozen snapshot — batch number and reference,
order number and id, customer number and name, PO, project, service dates, line
number and id, description, unit, ordered quantity, accepted delivered quantity
(blank when none), billed quantity (what the line amount charges), unit rate, percent, line amount, taxable, price source, order
subtotal / discounts / tax / total, ticket numbers and paper ticket numbers.
Undone orders are left out. It is **not** a QuickBooks import format.

## Command center

Exceptions are **derived on every read** by `private.operational_exceptions(company)`
(SECURITY DEFINER, not callable by app users) from loads, assignments, tickets,
the billing views and equipment status. One row per underlying issue, keyed
`kind:entity`: `missing_ticket:<load>`, `unassigned_load:<load>`,
`ticket_review:<ticket number>`, `billing_blocked:<order>`,
`equipment_out_of_service:<truck|trailer>:<id>`, `assignment_problem:<assignment>`.
Each row has `priority` (1 urgent, 2 high, 3 normal), `since` (null when not
reliably known), the affected order / load / ticket / equipment / assignment,
`reasons` (codes) and `details`. Rules and deduplication: docs/IMPLEMENTATION_PLAN.md §5f.

| Function | Permission | Does |
| --- | --- | --- |
| `command_center_summary()` | any of dispatch / tickets / billing / fleet view | Counts per kind and overview figures; a figure the caller may not see is `null`. |
| `command_center_overview(kind, mine, limit, offset, hidden, mine_limit)` | same as the summary | The Command Center page in one call (20261120006400): `summary`, `urgent_by_kind`, `queue` and `mine` from one build of the exceptions list (`private.cc_exceptions`), identical to the separate calls, which now use the same helpers. |
| `command_center_exceptions(kind, mine, limit, offset)` | same | Visible exceptions, priority then oldest first, with the current assignee; `limit` clamped to 1–100; returns `total`. |
| `exception_assignee_options()` | `exceptions.assign` | Active members (name, role) and the kinds their role can resolve. |
| `assign_exception(key, user, note)` | `exceptions.assign` | Only for an exception that is open and visible to the caller, only to an active member whose role holds the resolving permission (`tickets.edit`, `dispatch.edit`, `tickets.review`, `billing.manage`, `fleet.service`); ends the previous assignee; audited. |
| `unassign_exception(key)` | `exceptions.assign` | Ends the current assignment; audited. |

Visibility per kind: missing tickets — `tickets.view` or `billing.view`; loads
without a truck and assignment problems — `dispatch.view`; tickets to review —
`tickets.view`; billing blocks — `billing.view`; equipment — `fleet.view`.

| Table | Purpose |
| --- | --- |
| `exception_assignments` | Who was asked to handle an exception: key, kind, `assigned_to` (same-company member; removed with the member), note, who/when; `ended_at/by` + `end_reason` (`reassigned`, `unassigned`). One current row per key. Not a status: the exception stays until its record changes. Readable by `exceptions.assign` holders and by the assignee. |

Order history entries whose action starts with `billing.` are readable only with
`billing.view` (policy `audit_read_orders`).

## Driver portal and field reports

A portal user is the active member of the current company whose account is
linked to an **active** driver record (`drivers.user_id`, same-company FK, one
driver per account). Drivers have no table access; they use these functions
(all SECURITY DEFINER, `driver.portal`), which resolve the driver from the
session and accept only the driver's own active assignments:

| Function | Does |
| --- | --- |
| `driver_portal_home()` | Own assignments (two days back without a ticket, today, tomorrow) with driver-safe order, site, load, truck/trailer and ticket fields — no prices, totals, internal or scheduling notes; own recent tickets and reports; own qualification dates. |
| `driver_assignment_form(assignment)` | One own assignment plus the order's per-unit lines (description, unit) and the company's units. |
| `driver_submit_ticket(payload)` | Through `private.create_ticket` (the same path as `submit_delivery_ticket`): own active assignment, load dated today or earlier, driver/truck/trailer from the assignment, required submission key (retry → same ticket; another user's key → refused). |
| `driver_submit_field_report(payload)` | Report on an own assignment (two days back to tomorrow), idempotent. |

| Table | Purpose |
| --- | --- |
| `field_reports` | `kind` (`delay`, `cannot_complete`, `breakdown`, `equipment_issue`, `inspection_issue`), `status` (`open` → `acknowledged` → `resolved`), driver, assignment, load, order, `equipment` (`truck`/`trailer` for equipment kinds) + ids, description, `snapshot` (order/load numbers, date, customer, units, driver name), `submission_key`, reporter, acknowledge/resolve actor, time and note (resolution note required). Guard: only review fields change, forward only; never deleted (except with a sample order). Read: `field_reports.view`; delay kinds also need `dispatch.view`. |

`review_field_report(report, acknowledge | resolve, note)` (`field_reports.manage`,
same kind rule) records the decision and audits it on the order (delays) or the
truck/trailer (equipment). Reports never change equipment status or
assignments. Open and acknowledged reports appear in the command center as
`delay_report` / `equipment_report`.

## Ticket photos and file storage

Supabase Storage, one **private** bucket `ticket-photos` (`public = false`, 5 MB,
`image/jpeg`, `image/png`, `image/webp`). Object paths are chosen by the database:
`<company_id>/ticket-photos/<attachment_id>.<jpg|png|webp>`.

| Table | Purpose |
| --- | --- |
| `ticket_attachments` | One row per photo: company, `status` (`pending` → `uploaded` → `attached`, or `discarded`), `object_path` (unique; first folder = company), detected `mime_type`, `size_bytes`, `sha256`, `upload_key` (unique per company: retries reuse the row), the driver's `assignment_id` / `load_id` / `order_id`, `ticket_id` + `ticket_number` once attached, uploader and times, discard reason. Guard: forward-only status, identity fields never change, never deleted (except with a sample order). Read (attached rows only): `tickets.view`, same company. |

Storage policies on `storage.objects` (bucket `ticket-photos`): **insert** when
`private.can_upload_ticket_photo(name)` — a `pending` row with exactly that path,
created by the caller, in the caller's company; **select** (read, sign a URL) when
`private.can_read_ticket_photo(name)` — an `attached` row of the caller's company and
`tickets.view`. No update or delete policies (app users can never replace or remove a
photo). Created by `private.setup_ticket_photo_storage()` (idempotent).

| Function | Who | Does |
| --- | --- | --- |
| `driver_begin_ticket_photo(assignment, upload_key, mime, size, sha256)` | driver portal | Own active assignment, load from two days ago to today; JPEG/PNG/WebP, ≤ 5 MB; at most 3 waiting photos per assignment; returns the reserved path. Same key → same row; another user's key → refused. |
| `driver_confirm_ticket_photo(attachment)` | driver portal | The object must exist in `storage.objects` with the declared size and type → `uploaded`; audited on the order. |
| `driver_submit_ticket(payload)` | driver portal | As before, plus `photo_ids` (≤ 3, own, same assignment, `uploaded`) attached in the same transaction; a retry returns the ticket and its photo count. |
| `abandoned_ticket_photos(hours)` / `mark_ticket_photos_discarded(ids)` | service role | Unattached uploads older than `hours` and objects without a record; marking only after the object is gone. Used by `scripts/cleanup-ticket-photos.mjs`. |

Photos belong to the ticket number: kept and shown through corrections (with the
revision they were attached to), voids and supersession. Viewing goes through
`/tickets/photos/[id]`, which checks access with the viewer's token and redirects to a
60-second signed URL.

## Platform owner, leads, demo and onboarding imports (N13)

Migration `20261024000100_platform_owner.sql`. All tables are in the `private` schema (no
direct access for app users); everything goes through the functions below.

| Table | Holds |
| --- | --- |
| `private.platform_admins` | The Taviron team: user, note, granted / revoked, `level` (`admin` or `support`, SA1). Not a company role. |
| `private.platform_staff_invites` | Team invitations (SA1): email, name, level, the link's SHA-256 hash only, expiry (7 days), accepted / withdrawn. |
| `public.support_access_grants` | A company owner's permission for Taviron support (SA1): 1, 3 or 7 days, ended early or by itself. Read through `support_access_status()` only (RLS on, no policy). |
| `public.membership_invitations` | A company's invitation to a person who already has a sign-in (security review M1, 2026-11-06): role, status (pending, accepted, declined, withdrawn). The person accepts through `answer_membership_invitation`; RLS on, no policy. |
| `private.support_change_requests` | Changes Taviron support asked for during a visit (SA2, `20261120009200`): kind, the action's stored arguments (only the fields it reads; never listed), plain summary and details, status pending → running → done/failed, or declined/withdrawn; expires after 3 days. Created by `support_change_request()` during a visit; listed by `support_change_requests()` (owners, visiting staff); a real owner claims it once (`support_change_claim`) and records the outcome (`support_change_finish`) or declines; the asker withdraws. All audited. |
| `private.delivery_proofs` | Verified deliveries (security audit L2, `20261120009300`): one-time proofs the server issues (`delivery_proof_issue`, service role only) after the email or accounting service confirmed a send; the person's request carries one in the `x-taviron-delivery-proof` header. Triggers on `invoices.sent_at`, `email_deliveries` (email channel, sent or test_sent) and `accounting_invoice_sends` (status sent, not simulated) refuse a signed-in person's success without a matching, unused proof from the last 10 minutes, and use it up. |
| `customer_payments`, `ticket_payment_applications` | Payments by delivery ticket (TP1, `20261120009400`): money a customer paid (amount, date, method, reference, note; voided with a reason, never deleted) and the tickets it pays (`handoff_order_id` + `ticket_number`, whole or part). A ticket's billed amount is its share of the billed handoff snapshot (`private.handoff_ticket_shares`: lines split by quantity, flat charges, tax and discount spread, exact to the cent, per billing business; since BILL1 a line is split over its tickets in its own unit and a hauling line that follows the material over the material line's tickets, so each ticket owes its quantity × the rates and the tickets add up to the invoice). Never more than a ticket's open amount, its issued invoice's balance or the payment; the rest is the customer's unapplied credit. With Taviron invoicing each application also creates an `invoice_payments` row (`customer_payment_id`), voidable only through `customer_payment_void`. RPCs: `customer_ticket_balances` (billing.view), `customer_payment_record` / `_apply` / `_void` (billing.manage); demo sample `demo_ticket_payment_samples`. |
| `order_documents` | Order documents (MK2, `20261120009500`): rate confirmation, bill of lading, proof of delivery or other, on an order and optionally one of its stops. Photos or PDFs (checked by content on the server), at most 10 MB and 30 per order, in the private `order-documents` bucket (service role only). `order_document_begin` (orders.edit; checks stop, type, size, count; reserves the path), `order_document_path` (orders.view; for a one-minute signed link), `order_document_remove` (orders.edit; kept with a reason). Audited. |
| `customers.is_broker`, `customers.mc_number` | Freight brokers (MK2, `20261120009600`): the broker is the invoiced customer; the shipper and receiver are the order's stops; `orders.customer_po` holds the broker's load number (shown as Broker load # / Load #). MC number: digits only, up to 8. |
| `private.support_sessions` | Taviron support visits (SA1): staff member, company, grant, reason, start, end. While open, `private.current_company_id()`, `has_permission()`, `current_app_role()` and `my_access()` resolve the visited company with owner permissions; never a membership, so staff are not listed, counted or emailed as people. |
| `private.platform_audit` | Append-only log of sensitive platform actions (grants, revocations, demo, company creation, import steps). |
| `private.leads` | Website demo requests and contact messages: kind, status (`new`, `contacted`, `demo_scheduled`, `demo_completed`, `converted`, `not_proceeding` — since 20261028000100), contact details, `truck_count` and `base_count` (required for new demo requests), `disposition` (`spam` flag, only on Not Proceeding; hidden from the queue), `onboarding_stage` (`in_progress`/`live`, only on Converted), `legacy_status` (the status before the consolidation, kept for reversal), owner, follow-up date, submission count. Older rows keep `role_title` and `fleet_size`. |
| `private.lead_emails` | Every confirmation/notification attempt for a lead: kind, recipient, mode (`preview`/`test`/`live`), status (`sent`/`failed`/`not_sent`), provider id, detail. Written only by `lead_record_email` (service role). |
| `private.lead_events` | Lead history: submitted, resubmitted, status / owner / follow-up changed, note added, company created. |
| `private.lead_attempts` | Keyed hash of the sender's address per submission (rate limiting); deleted after two days. |
| `private.import_batches` | One uploaded spreadsheet: company, entity (`customers`, `materials`, `trucks`, `drivers`), status (`review`, `approved`, `reverted`, `discarded`), column mapping, who/when, result. |
| `private.import_rows` | Each row: normalized data, status (`valid`, `error`, `duplicate`), messages, whether a duplicate may be overridden, decision (`import`/`skip`), created record id, outcome (`created`, `removed`, `kept_changed`, `kept_in_use`). |
| `public.companies.is_demo` | The company is a demo company (fictional data; never an import target). |

| Function | Who | Does |
| --- | --- | --- |
| `platform_admin_grant / _revoke(email, note)`, `platform_admin_list()` | service role (operator script) | The only way to change the platform team. Audited. |
| `lead_submit(lead, ip_hash)` | service role (`/api/leads`) | Validates, rate limits (5 / 15 min, 20 / day per address), merges a repeat from the same email into the open lead. |
| `platform_whoami()` | any signed-in user | Am I a platform admin? |
| `platform_leads(search, status, due_only)` (status `''` = all but spam, `'spam'` = spam only), `platform_lead(id)` (with history and email attempts), `platform_lead_update(id, status, owner, follow_up, spam, onboarding)`, `platform_lead_note(id, note)` | platform admin | Lead workspace; every change is a history event; the owner must be on the platform team. |
| `lead_record_email(lead, kind, recipient, mode, status, provider_id, detail)` | service role | Records one email attempt. `lead_submit` returns the lead id, whether it was new and whether a confirmation is due (at most one a day) — to the server only. |
| `platform_overview()`, `platform_team()`, `platform_audit_recent(limit)` | platform admin | Launchpad counts, team, audit log. |
| `platform_demo_start(timezone)`, `platform_demo_enter()` | platform admin | New demo company (earlier demos deactivated, never deleted), caller becomes its owner and switches to it. |
| `platform_companies()`, `platform_create_company(name, timezone, lead)` | platform admin | Customer companies (demos excluded) with counts; create one without users, optionally from a lead. |
| `platform_import_stage(company, entity, file, mapping, rows)` | platform admin | Stores rows for review (≤ 2,000), re-checks required fields and allowed values, flags duplicates against the company's records and earlier rows. Creates nothing. |
| `platform_import_decide(row, decision)`, `platform_import_discard(batch)` | platform admin | Reviewer's choice per row (errors never import; duplicates only where allowed); discard closes without creating. |
| `platform_import_approve(batch)` | platform admin | Creates the rows marked `import`, all or nothing (`tlt.platform_write` lets the customer-number trigger accept the target company inside this function only). |
| `platform_import_revert(batch, reason)` | platform admin | Removes records the batch created while untouched (no update in the audit trail) and unused; keeps and deactivates the rest; touches nothing else. |

## Maintenance (20261101000100)

| Table | Purpose | Access |
| --- | --- | --- |
| `work_orders` | Repair, inspection or preventive job on a truck; lifecycle reported → triaged → scheduled → in_progress ⇄ awaiting_parts → awaiting_inspection → completed → closed (or canceled); safety flag, clearance fields, `edit_seq`, `submission_key`. | Read `maintenance.view`; writes only through functions. |
| `work_order_events` | Append-only history (status, schedule, assignment, inspection, clearance, truck restricted/returned). | Read `maintenance.view`. |
| `work_order_costs` | Part, labor, vendor and other cost lines (quantity × unit cost in cents). Locked when the work order is closed or canceled. | Read/insert/delete `maintenance.costs` only. |
| `maintenance_schedules` | Preventive service per truck: interval days/miles/hours, warning windows, last done. | Read `maintenance.view`; write through `maintenance_save_schedule`. |
| `truck_readings` | Odometer / engine-hour readings; never lower than the latest; `source` and `source_id` say where each came from (20261120012200). | Read `maintenance.view`; write through `record_truck_reading` or the reading triggers (`private.feed_truck_reading`). |

Rules: a trigger on `trucks` refuses a return to service while an open safety-critical work order exists; one
open work order per schedule (unique partial index); work order numbers come from the `work_order` document
sequence. Functions: see IMPLEMENTATION_PLAN §5w.

### Shop records and fixes (20261120012000–20261120012600)

- **Units held by safety work orders (012000, bug fix).** `work_orders.restricted_truck` now marks every open
  safety-critical order that holds its truck or trailer out of service, not only the first: a second one joins the hold
  (`private.wo_restrict_truck`), and clearing, canceling or downgrading a holding order passes the hold to the orders
  still open (`private.wo_release_truck`). The unit returns to service when the last holding order clears; a unit a
  person took out of service by hand (no order holds it) is never returned automatically. The stored
  `out_of_service_reason` is rewritten to name the open safety-critical orders (`private.wo_hold_reason`, the same words
  as `currentRestrictionReason` in the app). The migration repaired units stuck by the old behaviour (the hold moved to
  their open orders); units with no open safety order left were not returned to service automatically.
- **Triage never lowers urgency (012100).** `maintenance_decide_triage('accepted')` keeps the higher of the current and
  suggested urgency and never clears the safety flag (the app's `acceptTriage`).
- **Readings from every entry (012200).** `truck_readings.source` (`manual` | `inspection` | `trip_sheet` | `fuel` |
  `work_order`) and `source_id`. Triggers on `vehicle_inspections`, `trip_sheets` and `fuel_purchases` (not voided) and
  on the work order's at-service odometer and engine hours call `private.feed_truck_reading`: a reading never lowers the
  current one; a lower value or an impossible jump (over 2,000 miles or 24 engine hours per day since the last reading)
  is not used and is written to `audit_events` (`truck.reading_ignored`, on the truck). Preventive status
  (`private.pm_due`) therefore follows real mileage. `record_truck_reading` (Preventive page) is unchanged.
- **Parts on order (012300).** `work_order_part_waits`: work order, optional stock `part_id`, description, part number,
  quantity, vendor, PO number, expected date, expected unit cost (column not granted: read through `part_waits()` with
  `maintenance.costs`), status `waiting` / `received` / `canceled`, received by/at, cancel reason, submission key. Read
  with `maintenance.view`; written only by `part_wait_add` (optionally moves the job to awaiting parts),
  `part_wait_update`, `part_wait_receive` (a stock part is received and used on the job through `part_movements` with
  the same cost line as `part_use`; a one-off part with a known cost becomes a part cost line; optionally back to the
  queue), `part_wait_cancel` (all `maintenance.manage`, through `private.wo_for_crew`). Lifecycle: reported, triaged
  and scheduled may go to awaiting parts; awaiting parts may go back to triaged. `demo_part_wait_samples()` (demo owner).
- **Annual inspection (012400).** `maintenance_record_inspection(work_order, p)` (`maintenance.manage`; a completed or
  closed `inspection` work order): archives the unit's current `inspection` vehicle documents and records the new
  certificate (inspected on, expires on, inspector as `issuing_authority`, reference; not verified), keyed by the work
  order (`submission_key`) so recording again corrects it. The report photo uses `work_order_photos`.
- **Outside repairs (012500).** `work_order_costs.invoice_number`, `invoice_date`, `warranty_until` (vendor lines only;
  warranty not before the invoice), with the existing insert grant (`maintenance.costs`). `vendor_warranties()`
  (`maintenance.view`, no amounts) lists repairs still under warranty. `demo_outside_repair_samples()` (demo owner).
- **Return to stock (012600).** `part_movements.kind` gains `returned` (positive quantity, `returned_from` = the use it
  reverses; never more than was used). `part_return(use, quantity, reason)` (`maintenance.manage`; not on closed or
  canceled work orders) adds the movement, puts the part back on hand and, when the use carried a cost, a credit line
  (`work_order_costs.returned_movement_id`, negative quantity, allowed only on such lines and not removable by hand).
- **Parts invoices (PINV1, 20261120027640).** A supplier's parts invoice entered through **Scan invoice**.
  `parts_invoices` (supplier, invoice number and date, optional dispatch base, `status` `needs_price_check` or
  `complete`, `source` `typed` / `ai_reading` / `sample_reading`, the photo's private path in `maintenance-photos`,
  `submission_key`; one invoice number per supplier and company) and `parts_invoice_lines` (part, the printed
  description, quantity, `disposition` `stock` / `truck` / `work_order` with its truck or open work order, and the
  work-order cost line it created): readable with `maintenance.view` and the dispatch-base limits; the `photo_path`
  column is not granted to anyone (`parts_invoice_photo_path(invoice)`, `maintenance.costs`, gives it to the photo route).
  `parts_invoice_prices` (one row per line plus one totals row: unit cost, line total, tax, total, `source`,
  `confirmed`): `maintenance.costs` only. No direct writes: `parts_invoice_submit(p)` (`maintenance.manage`; idempotent
  on the submission key; creates missing parts by part number; a received movement for every line, plus a used movement
  for a truck or a work order; prices, movement costs and a vendor cost line on the work order only when the caller has
  `maintenance.costs`, is not on a support visit and the app did not send `with_prices: false` for a role preview);
  `parts_invoice_confirm_prices(invoice, p)` (`maintenance.costs`, not on a support visit; every line priced; updates
  the movements' costs, including parts already returned from a line's use, and the work-order cost lines, adding the
  credit line `part_return` would have added for such a return, so the work order is charged the net quantity; marks
  the invoice complete). The `source` is set by the database: `ai_reading` or `sample_reading` only when the person's
  own held reading is used, otherwise `typed`. An AI reading's prices for someone
  without cost access are held in `private.parts_invoice_readings` (no grants; `parts_invoice_hold_reading`, service
  role only, one day) and become unconfirmed suggestions on the saved invoice. `parts_invoice_photo_begin` reserves the
  photo path (the person who entered it or a cost holder, once); `parts_invoice_photo_release(invoice, path)` (service
  role, the photo route after a failed upload) clears that exact path so the photo can be sent again. `part_movements` gains `truck_id` (a part used straight
  on a truck: kind `used`, no work order, never returnable) and `invoice_line_id`. Audit entries
  `parts_invoice_price.*` and `work_order_cost.*` are readable only with `maintenance.costs` as well as `audit.view`.
  `demo_parts_invoice_samples()` (demo owner).

The weekly shop report (`/maintenance/weekly`) needs no table: it reads work orders, labor time, part cost lines,
`equipment_status_events` and preventive status with the person's own access.

### Mechanic and dispatcher decisions (20261120015000–20261120015700, master plan MD1, SEC3)

- **Part on order, job not started (015000).** `work_orders.work_started_at`: the first move to in progress (or later),
  or the first time entry; set by triggers (`private.wo_mark_started`, `private.wo_mark_started_by_time`), never
  cleared. `private.assignment_eligibility`: waiting for parts blocks (`*_shop_work_open`) only once work started or
  for a safety-critical job; a job waiting for parts that never started is the warning `*_part_on_order`.
  `dispatch_shop_schedule` returns `work_started_at` and the job's waiting `parts` (description, expected date). The
  app's rule is `holdsUnit` / `partOnOrderNotes` in `src/lib/fleet/readiness.ts` (absent `work_started_at` counts as
  started).
- **Wrong reading set aside (015100).** `truck_readings.set_aside_at`, `set_aside_by`, `set_aside_reason`.
  `truck_reading_set_aside(reading, reason)` (`maintenance.manage` or `fleet.edit`; audit `truck.reading_set_aside`).
  `private.feed_truck_reading`, `private.pm_due`, `private.wo_complete_schedule` and `record_truck_reading` use only
  readings not set aside; since 015600 each takes the **highest** reading not set aside as the current one (the feed
  already did).
- **Certificate from the shop (015200).** `vehicle_documents.work_order_id` (read-only for app roles), set by
  `maintenance_record_inspection`; unverified ones are the office's list on the Fleet overview until
  `verify_vehicle_document` (`fleet.edit`). Since 015700 each one also raises the operational alert
  `documents.certificate_check` to the company's `fleet.edit` people (trigger `private.certificate_check_alert` on
  `vehicle_documents`, through `private.raise_certificate_check`), resolved when the certificate is verified or
  archived; acknowledging does not resolve it.
- **Truck parked by hand (015300).** `units_back_from_shop()` (`fleet.view`, caller's bases): out of service, no open
  work order, a work order finished since. `return_unit_after_shop(kind, id)` (`fleet.service`, `fleet.edit` or
  `maintenance.manage`; audit `fleet.returned_after_shop`) through `private.apply_service_status`, the step
  `set_equipment_service_status` now shares. Nothing returns by itself.
- **Parts on order by base (015400).** Restrictive read rule on `work_order_part_waits` (its work order must be
  visible); `private.wo_base_check` in `private.wo_for_crew` refuses another base's job for every crew function;
  `part_waits()` lists only the caller's bases.
- **Demo samples (015500).** `demo_shop_decision_samples()` (demo owner, once each).

## Fleet management (20261102000100)

| Table / column | Purpose | Access |
| --- | --- | --- |
| `vehicle_documents` | Registration, insurance, inspection, permit, lease, title and other documents per truck or trailer: number, issuer, issued/expires dates, notes, `archived_at`. Metadata only. | Read `fleet.view`; insert/update `fleet.edit`; no delete. |
| `truck_assignment_events` | History of drivers' primary trucks (assigned / unassigned, who, when), written by a trigger on `drivers`. | Read `fleet.view`. |
| `trucks.ownership`, `trailers.ownership` | owned / financed / leased / rented; NULL = not recorded. | Update `fleet.edit`. |

Function: `assign_truck_driver(p_truck_id, p_driver_id)` — `fleet.assign`; atomic assign/reassign/remove.

## Communications (20261105000100–0400)

See docs/COMMUNICATIONS.md for behaviour. All tables carry `company_id` and RLS; writes only through functions.

| Table | Purpose | Read access |
| --- | --- | --- |
| `comm_settings` | Company rules (edit window, history policy, retention, legal hold, away threshold, delivery notifications, archive delay). Audited. | Company members |
| `conversations` | direct / group / channel / operation; title, department, status active/closed/archived. | Members (current or former) |
| `conversation_members` | Membership periods: `joined_at`, `history_from`, `left_at`, role, source (manual/dispatch/creator), mute, delivered/read marks. | Members |
| `messages`, `message_revisions` | Messages (text/system, one level of replies, pinned, client key, edit/delete marks, `removal_kind` author/manager, `expired_at` after the 14-day retention); originals of edits and deletions with the manager's removal `reason` (deleted when the message expires). | Visible history within 14 days (legal hold: all); revisions `comms.admin` |
| `conversation_events` | Membership, title, sync and lifecycle history. | Members |
| `user_presence`, `comm_preferences`, `comm_notifications` | Presence choice and last activity; personal notification settings and quiet hours; in-app notifications (visible / deferred / superseded). | Company / own / own visible |
| `announcements`, `announcement_revisions`, `announcement_receipts` | Announcements (all or one department, acknowledgment), earlier versions, read/acknowledged marks. | Published + audience; revisions and others' receipts `comms.announce` |
| `operation_workspaces`, `comm_housekeeping_runs` | Workspace scope (orders / site + date / loads), sync status; throttle for housekeeping. | Members or `comms.operations`; company |
| `alert_event_types` (global), `comm_alert_settings`, `alerts`, `alert_recipients`, `alert_acknowledgments`, `alert_events` | Alert catalog with safety minimums; company policies (audited); alerts with dedup key, priority, scope, escalation; recipients and responsibility; acknowledgments; history. | `comms.alerts` or recipients |
| `message_attachments` | File records (pending → uploaded → attached / discarded; `expired` with `expired_at` and `file_removed_at` once retention removed the stored file) for the private `comm-attachments` bucket. | Those who can read the message |
| `telematics_settings`, `vehicle_positions`, `driver_hours` | GPS and hours (B101): the company's source (none / manual / feed), current-for minutes and feed key hash (never readable; `telematics_status()`); truck positions and driver duty status and clocks, each with source (manual / feed / demo) and time. | Settings: service only. Positions and hours: `dispatch.view` or `fleet.view`; a driver their own hours |
| `revenue_leak_reviews` | Revenue check (B110): findings a person marked as fine, by finding key (which includes the amount, so a changed amount reappears), with the reason and who. Findings themselves are computed by `revenue_leaks()`, never stored. | `billing.view` read; written only through `revenue_leak_check` / `revenue_leak_reopen` (`billing.manage`) |
| `wait_time_settings`, `load_stop_times` | Wait times (B111): the company's free minutes (null = none flagged); per load and stop (pickup / site) the arrival and departure, the pickup location, and the source (driver / office / demo). Track only: nothing is billed. | Read: `dispatch.view` or `billing.view`, or the load's own driver. Write: `load_stop_mark` (own driver or `dispatch.edit`), `load_stop_mark_at` (the same people; a time tapped without signal and sent later, at most 16 hours back, never in the future — 20261120006100), `load_stop_set` (`dispatch.edit`), `wait_time_save_settings` (`settings.manage`) |

## Customer self-booking (20261120005500)

| Table | Purpose |
| --- | --- |
| `booking_settings` | Per company: `enabled` (default off), `min_days_ahead`, `horizon_days`. Read by members; saved by `booking_save_settings` (`settings.manage`). |
| `booking_capacity` | Loads customers may request per company and day (0 = closed). `booking_set_capacity` (`dispatch.edit`); read with `dispatch.view`. |
| `booking_requests` | A customer's request: day, loads, material, optional saved site, time of day, notes, status `pending/approved/declined/canceled`, decision note, linked order. Read with `dispatch.view`; customers use `portal_booking_state/request/cancel` only. |

## Credit holds (20261120005600)

`customers` gains `credit_hold`, `credit_hold_reason`, `credit_hold_at`, `credit_hold_by`, `credit_limit_cents`.

| Table | Purpose |
| --- | --- |
| `credit_hold_settings` | Per company: `overdue_days` (null = automatic holds off). `credit_hold_save_settings` (`billing.manage`). |
| `credit_hold_overrides` | Each time someone created an order or dispatched a load for a customer on hold: context, record, reason, the hold's reasons, who and when. Read with `billing.view`; written only by `record_credit_override` (`orders.edit` / `dispatch.edit`). |

`private.credit_holds` computes who is on hold (manual, overdue past the set days, open issued invoices over the limit);
`customer_credit_holds` returns it to order, dispatch and customer staff (amounts only with `billing.view`).

Since `20261120016300` (financial review L2) `assign_load` (`p_credit_reason`), `assign_load_off_shift` (`p_credit_reason`)
and `hauler_offer_confirm` (`p_reason`) refuse a load for a customer on hold without a reason (hint `credit_hold`) and
write the `credit_hold_overrides` row (context `assignment`) themselves, in the same transaction as the assignment.

## Customer money fields (20261120016200, financial review L1 and L4)

`customers` is readable **column by column**: every column except `credit_limit_cents` and `detention_rate_cents`, which
come only from `customer_money_terms(customers)` (`billing.view`). Never `select("*")` on customers (the database
refuses it); use `CUSTOMER_COLUMNS` (`src/server/data/customers.ts`). **A column added to `customers` later needs its own
`grant select (column) on public.customers to authenticated`** (`tests/db/financial-review.test.ts` lists the columns
signed-in people cannot read). `private.customer_credit_guard` (insert and update): price list and tax exemption need
`pricing.edit`; payment terms and detention (rate and free time) `billing.manage`; credit hold and limit `billing.manage`.

## Price to be checked (20261120016100, financial review M1)

| Column | Purpose |
| --- | --- |
| `orders.price_check_requested_at/_by`, `price_check_fingerprint` | A price typed on a line without a price-list rate by someone with `orders.create` and without `orders.edit`, `pricing.edit`, `pricing.override` and `billing.manage` (set by `private.order_price_check_after_save`, called from `save_order_draft`). A confirmation stays valid while the typed prices (fingerprint) are unchanged. |
| `orders.price_checked_at/_by`, `price_check_note` | Set by `order_confirm_price` (`pricing.edit`, `pricing.override` or `billing.manage`; never during a support visit), audited as `order.price_checked`. |
| `order_lines.price_entered_by` | Who typed that line's price. |

For those people `private.require_order_draft_save` also refuses a tax rate other than the company default
(`company_settings.default_tax_rate_bp`, any rate for a tax-exempt customer) and a line `taxable` other than its
material's or charge's default (no item: not taxable). While a check is pending `billing_order_status.readiness` is
`blocked` and `price_check_pending` is true, `billing_line_status.pricing_check` is `manual_price` on the typed lines, and
`hand_off_orders`, `invoice_create` and `invoice_create_combined` refuse the order (`private.require_prices_checked`).
Since `20261120016400` (owner 2026-11-10) `order_confirm_price(order, note, corrections)` lets `billing.manage` correct
each typed per-unit price in the same step (`[{line_id, unit_rate_cents}]`, a reason of at least 3 characters), also
on a confirmed order: line amounts, percentage lines and totals are recomputed as a draft save does, the audit event
`order.price_corrected` keeps each old and new price, the old and new total, who and why. Refused for an order on an
issued invoice, a handed-off order (undo the handoff first), a canceled order and during a support visit. The order
guards allow it only inside that function (`tlt.price_correction`, transaction-local, updates only).

## Hauler settlements (20261120005700)

`haulers.commission_bp` (0–5000). `hauler_settlements` (number, hauler, period, status draft/approved/paid/void, gross,
frozen commission rate and amount, deductions, net, paid date and reference, void reason), `hauler_settlement_jobs`
(snapshot of each settled confirmed offer: quantity, unit, rate, amount; `released` when its settlement is voided; an
offer is in at most one unreleased row), `hauler_settlement_deductions` (description, amount, `removed`). Read with
`payroll.manage` or `billing.view`; every change through `hauler_*` functions (`payroll.manage`).

## Fuel and IFTA (20261120005800)

`fuel_purchases` (truck, driver, day, state/province, gallons, total, odometer, station, receipt number, void + reason) and
`trip_sheets` (truck, driver, day, start/end odometer, `legs` = miles per state summing to the difference; one live sheet
per truck and day; void + reason). Fleet staff read all; a driver reads their own. Written by `fuel_record_purchase` /
`fuel_record_trip_sheet` (fleet.edit, or a driver for a truck they drove that day or their own truck); `fuel_void`
(fleet.edit); `fuel_my_trucks(day)` for My Day. The quarter's IFTA summary is computed in `src/lib/fuel/ifta.ts`.

**Fuel dollars (20261120019800, SEC5):** `fuel_purchases` is readable **column by column**: every column except
`total_cents`, which comes only from `fuel_purchase_amounts(from, to, truck)` (`billing.view`: owner, office, outside
accountant). Never `select("*")` on fuel_purchases (the database refuses it); use `PURCHASE_COLUMNS`
(`src/server/data/fuel.ts`). **A column added to `fuel_purchases` later needs its own
`grant select (column) on public.fuel_purchases to authenticated`** (`tests/db/fuel-dollars.test.ts` lists the columns
signed-in people cannot read).

**Order and quote totals (20261120024700, SEC7):** `orders`, `order_lines`, `quote_versions` and `quote_lines` are
readable **column by column**: every column except the totals (`subtotal_cents`, `discount_cents`, `taxable_cents`,
`tax_cents`, `total_cents`) and each line's `amount_cents`. People with billing or pricing access
(`private.sales_money_ok()`: billing.view, billing.manage, pricing.edit, pricing.override) read them through
`order_totals(orders)`, `order_line_amounts(orders)`, `quote_totals(versions)`, `quote_line_amounts(versions)`; the views
`order_list`, `quote_list`, `billing_order_status` and `billing_line_status` keep their total columns, empty without money
access. Order and quote history entries that carry a total are read through `sales_history(type, id)`. Never
`select("*")` on these four tables; use `ORDER_COLUMNS` and the like (`src/server/data/sales-money.ts`). **A column added to
them later needs its own `grant select (column) ... to authenticated`** (`tests/db/order-totals-money.test.ts` lists the
closed columns). `crm_opportunities.value_cents` follows the same rule (owner 2026-11-18): read through
`crm_opportunity_values(ids)`, set only with money access (`private.crm_value_guard`).

**Invoicing choice (20261120024710, INV1):** `invoicing_settings.issuer_chosen_at` / `issuer_chosen_by`: when and by whom
the company answered "Who sends your invoices?"; empty (or no row) = never chosen. Written by `invoicing_choose_issuer`
(billing.manage); `invoicing_save_details` saves terms and footer without answering it.

**Ticket mistake reports (20261120024720, TM1):** `ticket_mistake_reports` (ticket, ticket number, driver, `field`
ticket_number/quantity/material/other, `correct_value`, `note`, one optional photo path, `status` open/resolved, who and
when). Read by tickets.view in the company and by the reporting driver (own only); written only through
`ticket_mistake_report` (the driver, own sent ticket), `ticket_mistake_photo_begin`, `ticket_mistake_resolve`
(tickets.review) and the correction trigger (a new revision handles open reports). Removed with its ticket.

**Pit ticket matching (20261120025500, PT1; Command Center 20261120025510):** a pit's ticket report compared with the
company's tickets. `pit_file_layouts` (per pit location: column name → field, the layout remembered), `pit_ticket_uploads`
(one per file, unique per pit + SHA-256 of the file; counts new / already uploaded / with other figures),
`pit_tickets` (one per pit ticket, unique per pit + normalized ticket number + date, so an overlapping report never adds a
row twice and the first upload's figures are kept; truck as written and its compare key, quantity with the unit as written
and as a company unit when it is one, optional time and material; people's decisions: `confirmed_ticket_number` with who
and when, `not_ours_reason` with who and when, `kept_quantity`/`kept_unit_code`/`kept_note` for "keep the ticket's figure"),
`pit_ticket_prices` (price per unit in cents from the file, read and written only through `private.pit_costs_ok()`: the
**FIN1 hook**, billing.view until FIN1's costs.view is merged) and `pit_ticket_rejections` (a suggestion or match a person
said is not this pit ticket). Read: tickets.review (prices also the costs check); written only through the functions.
**Matching is derived on every read** (`private.pit_ticket_states`): matched = one live ticket (submitted, needs review or
accepted, current revision) whose paper / scale number equals the pit's number (both `private.pit_key`: capitals, letters
and digits only, as `ticket_ref_key`; index `delivery_tickets_pit_ref`) for the same load (`private.pit_same_load`: the
ticket's order loads at that pit or has no pickup, delivered within a day of the pit's date in the company's time zone;
security review 2026-11-28; an equal number elsewhere is only a `same_number` suggestion), or the pair a person
confirmed; difference = a
match whose quantity or unit differs, not kept; suggested = no match, and live tickets of the same truck
(`private.pit_truck_key`), same day (company time zone), same unit and quantity within `private.pit_suggest_tolerance()`
(10 %, a display aid only), or more than one ticket with the number; not_ticketed = none of these; not_ours = marked.
Functions (tickets.review, own company): `pit_ticket_locations`, `pit_ticket_upload` (checks every row again, refuses
prices without the costs check, audits the upload and, separately, prices recorded), `pit_ticket_list`,
`pit_ticket_differences` (ticket review), `pit_ticket_confirm`, `pit_ticket_reject`, `pit_ticket_not_ours`,
`pit_ticket_not_ours_undo`, `pit_ticket_keep_difference` (each audited, entity `pit_ticket`), `pit_ticket_for_entry`
(also tickets.edit: the candidate loads for Create ticket; the ticket itself goes through `submit_delivery_ticket`).
Nothing changes a delivery ticket. Command Center kind `pit_not_ticketed` (one item per pit, priority 3, tickets.review).

## Vehicle inspections (20261120006000)

`vehicle_inspections` (truck, driver, kind `pre_trip`/`post_trip`, day, odometer, `items` = every DVIR item with OK and
a note, defect count, `safety_defect`, remarks, `work_order_id`; one per truck, day and kind). Fleet or maintenance staff
read all; a driver reads their own. Written only by `inspection_submit` (fleet.edit, or a driver for a truck they drive
today or their own truck — the fuel rule): defects open one work order (`source = 'inspection'`, a new value of the
work-order source check); a safety-item defect makes it safety-critical and takes the truck out of service
(`private.wo_restrict_truck`). `inspection_my_trucks()` for My Day; `inspection_missing_today()` (fleet or dispatch
view) lists today's working trucks without a pre-trip. Missing inspections never block dispatch. Since 20261120006100
`inspection_submit` takes an optional `inspected_on` (today or yesterday) for inspections saved on a phone without
signal and sent later.

## Work order photos and dump-body items (20261120006700)

`work_order_photos` (work order, path in the private `maintenance-photos` bucket, type, size, uploader). Maintenance
viewers read them; nobody reads the bucket directly (the server's service role stores and signs one-minute links).
Reserved only by `work_order_photo_begin` (maintenance.manage, open work orders, through `private.wo_for_crew`) and
`inspection_photo_begin` (the driver who recorded the inspection, that day, while its work order is open; or
maintenance.manage). JPEG/PNG/WebP, at most 5 MB, at most 8 per work order. `work_order_photo_path` answers maintenance
viewers or the uploader. `private.inspection_items_for(truck)` is the DVIR list plus five dump-body items on dump
trucks (`truck_type` ending in `_dump`; not safety items); `inspection_submit` checks that list and
`inspection_my_trucks` adds a `dump` flag.

## Accountant access (20261120006200, 20261120006300)

`company_memberships` gains `access_ends_at` (required for the role `accountant`) and `payroll_view` (accountants
only). `private.current_company_id()` and `current_company_id_any()` ignore a membership whose `access_ends_at` has
passed, so an ended accountant reaches nothing. The role `accountant` may hold only `accounting.view` and `billing.view`
(trigger `role_permissions_accountant_guard`). Owners only (`private.require_owner`): `accountant_grant`,
`accountant_set_access` (extend, payroll on/off, end now), `accountant_list`. `accountant_me`,
`accountant_record_visit` (audit `accountant.visited`), and payroll for an accountant whose invite includes it or
payroll staff: `accountant_payroll_periods`, `accountant_pay_statement` (approved periods only). Fuel purchases and trip
sheets are also readable with `accounting.view`.

## Support center (20261120006800)

Builds on the portal's `portal_support_requests` and `portal_messages` (20261120000700). A case gains `kind`
(`delivery`, `billing`, `material`, `other`), `assigned_to`, optional `ticket_id` and `invoice_id` (beside `order_id`;
each must belong to the case's customer), `opened_by_staff` (office-opened cases have no `account_id`),
`first_reply_at` and `closed_at`. A message gains `internal` (staff notes; never returned by the `portal_*` functions).
`portal_support_files` holds attachments (photos and PDFs, 10 MB, 5 per message) in the private `support-files`
bucket; `support_settings.first_reply_hours` is the company's target (null = off). Customer writes:
`portal_support_open`, `portal_support_send` (a closed case reopens only within 14 days of closing; the original
`portal_support_reply` follows the same rule), `portal_support_file_begin`. Staff writes (customers.edit):
`support_open_case`, `support_reply` (reply, internal note, close), `support_update`, `support_file_begin`;
`support_save_settings` (settings.manage). Reads: RLS on customers.view; `support_overdue()` for the Command Center;
`support_notice_recipients()` for the email notice the app sends (never from a demo).

## One invoice for several orders (20261120007000)

`invoice_orders` lists every order an invoice bills (`invoice_id`, `handoff_order_id`, `order_id`, `order_number`,
`position`, `total_cents`, `active`); existing invoices were backfilled with their one order. A unique index on
`handoff_order_id where active` allows one active invoice per handed-off order, alone or combined; triggers on
`invoices` list the invoice's first order on insert and set `active = false` when it is voided. `invoices.order_number`
holds the list of order numbers for a combined invoice, and each line carries its `order_number` and names it in the
description. Writes: `invoice_create_combined(handoffs[])` (billing.manage; one customer, Taviron issuing, none undone,
invoiced or sent to QuickBooks; locks the handoffs). Reads: RLS on billing.view; `invoice_combine_candidates()`
(security invoker). The dates check on `invoices` now applies to numbered invoices only, so a draft can be discarded.

`my_shift_offer_audiences()` (20261120007100): who each of the caller's own visible shift offers is for, so My Day
lists driver and everyone offers and My jobs shop and everyone offers. Read-only.

## Accessibility settings (20261120007300)

`user_accessibility` (personal, not business data, like `profiles`): one row per signed-in person (staff and portal
accounts), `settings` jsonb with `textSize` (100, 115, 130), `highContrast`, `reduceMotion`, `readableFont`. Readable
only by its owner; written only through `set_my_accessibility(settings)`, which keeps the four known keys and validates
them.

## Delete my account (20261120024900, APP1)

Personal account deletion (owner 2026-11-27; full rules, erased vs kept: COMPANION_APP §5a). The Auth user is never
deleted (24 foreign keys to `auth.users` cascade into company records, 247 set "by whom" to null); the app server closes
the sign-in with the Auth admin API instead.

- `private.account_deletions` (no API access): `user_id` (pk, references `auth.users`), `name` (the name kept on
  records), `companies uuid[]` (every membership at deletion), `deleted_at`, `sign_in_closed_at` (set only once
  `auth.users` shows the ban, the placeholder email and no authenticator).
- `public.my_account_deletion()` (state for the page), `public.delete_my_account(p_confirm)` (the data part, one
  transaction, `auth.uid()` only), `public.my_account_deletion_finish()` (confirms the closed sign-in). Internal:
  `private.account_deletion_refusal(user)` (support_visit, platform_team, demo, portal, only_owner),
  `private.account_only_owner_of(user)`, `private.deleted_account_email(user)` = `deleted-<id>@deleted.invalid`.
- Erased by `delete_my_account`: `profiles.email` (placeholder), `display_name`, `phone`, `photo_updated_at`,
  `active_company_id`; rows in `private.profile_photos`, `user_preferences`, `user_accessibility`, `comm_preferences`,
  `user_presence`, `comm_notifications` (own), `private.mfa_recovery_codes`, `mfa_recovery_confirmations`,
  `mfa_attempts`, `push_devices` (when installed); open `private.signin_qr_codes` closed (`cancelled`), pending
  `membership_invitations` declined, every `company_memberships` row inactive. `profiles.full_name` and every business
  record stay. One `audit_events` row per company (`account.deleted`, entity `account`), one `security_events` row, an
  in-app notice (`comm_notifications`, category `membership`) to each active owner of each company where the person had
  active access.
- Triggers `z_no_deleted_account` on `company_memberships` (active), `portal_accounts` (invited/active) and
  `membership_invitations` (pending) refuse a deleted account; `account_unblock_allowed` answers false for it.
  `profiles_audit` gained `when (current_setting('tlt.account_deletion', true) is distinct from 'on')`, set only inside
  `delete_my_account`, so the erased values are not copied into the audit history.

## Industry profile (20261120007600)

`company_settings.industry`: `aggregate` (default), `freight` or `both`. Changes words in the app (delivery tickets or
bills of lading), never rules. Updated through the existing company settings policy (settings.manage).

`company_settings.hidden_areas` (20261120007700, simple mode): optional menu areas the company hid; a check allows only
the nine optional areas, so safety areas can't be hidden. Menu only. A new company whose first plan is Starter starts
with eight of them hidden (all but Maintenance): trigger `z_starter_default_hidden_areas` on `private.company_lifecycle`
(20261120022200; only companies created from 2026-11-14, not live, menu still empty).

`private.established_companies` (20261120024640): every company that existed when the new-company rules were
installed (Top Line and every existing customer; on a database built from the migrations, Top Line, created that day).
Such a company is never "new": the Starter default never changes it and a Taviron Admin never sets its modules
(`private.modules_preset_allowed`), whatever its creation date. No API access; read only by those two functions.

## Ask Taviron opt-in (20261120022000)

`company_settings.ai_assistant_allowed` (default false), `ai_assistant_changed_at`, `ai_assistant_changed_by`: written
only by `public.set_ai_assistant_allowed(boolean)` (settings.manage, own company, refused during a support visit; no
column grant). The first-use notice is `user_preferences` key `ai_notice` (`{"version", "acknowledged_at"}`), written
only by `public.acknowledge_ai_notice(integer)` for the caller in the current company (members only).

## Repeat an order and standing jobs (20261120025100, master plan RO1)

| Object | Purpose |
| --- | --- |
| `orders.repeated_from_order_id` | The order a draft copied (Repeat this order, or a standing job's order). Same company (composite foreign key, set null if that order went). |
| `orders.standing_job_id`, `standing_job_date` | The pattern that prepared the draft and the day it is for. Unique per pattern and day (`orders_standing_job_day`), whatever the order's status later, so a day is never prepared twice (a skipped day is a canceled draft and stays). |
| `company_settings.standing_jobs_weekday` | ISO weekday (1 = Monday) from which the following week's drafts are prepared, company time; default 4 (Thursday). Column update grant, `settings.manage` (RLS), audited by the settings trigger. |
| `standing_jobs` | The weekly pattern: `name`, `source_order_id` (the order copied each week) and its `customer_id`, `weekdays` (ISO, 1 to 7 values), `job_type` (`loads` with `loads_per_day` and at most one first-load time, or `truck_day` with one `start_times` entry per truck, 1 to 50), `start_date`, optional `end_date`, `paused`, `skipped_dates`, `last_prepared_at`, `last_problem` (why a day was not prepared, for example a credit hold), `edit_seq`. Read with `orders.view` (and the dispatch-base rule through the copied order); written only through `save_standing_job`. |

Functions (all `SECURITY DEFINER`, `search_path = ''`, caller's company only, `orders.create` or `orders.edit`, Orders
switched on): `repeat_order(order, dates[])` makes one draft per date (1 to 14, today or later, within a year), all or
none, each through `save_order_draft` (its permission, credit hold, tax and price rules and totals). Copied: customer,
contact, site/address, project name, job instructions, terms, lines (item, description, unit, quantity, rate or
percent), job type. Never copied: the PO, internal notes, status, schedule, loads, assignments, tickets, billing state,
price checks; tax follows the current company default and item defaults. `save_standing_job(payload)` creates or changes
a pattern (edit counter), audited as `standing_job.created/updated/paused/resumed`. `prepare_standing_jobs()` prepares
the week after the latest chosen weekday (`private.standing_week`) for every active pattern: its weekdays within its
first and last day, not skipped, today or later, not prepared before (`private.standing_job_days`), as drafts through the
same path, with the pattern's plan in the scheduling notes ("Standing job X: 3 loads a day, first at 7:00 AM."); a
customer on credit hold is not prepared (`last_problem`); nothing during a support visit or while Orders is off; an
advisory lock per company and the unique day index make it idempotent; audited as `standing_job.prepared` and
`order.repeated`. There is no scheduled job: the app calls it (a server action) when someone who can create orders opens
the Command Center or the standing jobs pages, and the demo samples call it.

Copied rates (owner decision 2026-11-28): `save_order_draft` accepts, without `pricing.override`, a rate that differs from
the price list only when it is exactly the rate of a line of the order it was repeated from (`private.order_rates_copied`;
the source is `repeated_from_order_id`, or the transaction-local `tlt.repeat_source` set only inside the repeat functions).
`private.order_price_check_after_save` then marks such a line (`price_entered_by`), for everyone, and a copied discount
for people without `pricing.override`, so the order shows "Price to be checked" and billing waits for
`order_confirm_price`, as for a typed price. Rollback: `supabase/rollbacks/20261120025100_repeat_orders.down.sql`.

## Truck-day start times (20261120022100)

`public.truck_day_slots(order, date, time[], end, note)`: one truck-day slot per start time, all or none (dispatch.edit,
own company, a truck-day order, 1 to 50), each through `save_order_load`.

## Stops on an order (20261120007800, MK2 slice 1)

| Table | Purpose |
| --- | --- |
| `order_stops` | An order's stops in order (`seq` 1–25): `kind` (`pickup` / `delivery`), place `name`, address (`address_line1`, `city`, `state`, `postal_code`), `appointment_date` with an optional `window_start` / `window_end` (both or neither, end after start, needs a date), `reference` (pickup number, PO, BOL), `notes`. `removed_at` marks a stop taken off the order (never deleted). Read with `orders.view` or `dispatch.view`; no client writes. |

- `save_order_stops(order, stops jsonb)` (`orders.edit`): replaces the order's current stops with the list in order (ids of current stops are kept and updated, others added, the rest marked removed); the first stop must be a pickup and the last a delivery; refused on completed and canceled orders and for other companies' orders; audited as `order.stops_saved`.
- `driver_load_stops()`: the signed-in driver's own loads (two days back to tomorrow) keyed by load, each with its order's stops in order and a one-line address.
- `private.alerts_from_new_stops` (20261120024600, WK3): a deferred trigger on new stops; when the save commits, the drivers on active assignments of that order's loads from today on get one in-app notice per save (`dispatch.stop_added`, "Stop added: …" with the new stops in its detail). Nothing is sent by email or text.
- Truck health rules (`company_settings.truck_health_rules`): default `at_risk_repairs` 3 since 20261120024610 (was 2; companies that never changed their rules moved to 3).
- Aggregate orders without stops keep the order's pickup (`pickup_location_id`) and job site; the order page shows the Stops section for companies hauling freight (`company_settings.industry`) or when stops exist.

## Subscription notices (20261120008800, SUB1)

Private (platform) tables: `subscription_events` (one row per company, kind and period; customer `notice_status`
pending | sent | previewed | failed | not_needed), `subscription_grace` (one open grace per company),
`tier_changes` (due → scheduled → applied, or canceled; one open per company); `company_lifecycle.renewal_off`.
`private.subscription_run_core` (daily, idempotent) is called by `subscription_run_cron` (service role, from the
lifecycle cron) and `platform_subscription_run` (platform admins). Platform functions: `platform_subscription_state`,
`platform_set_renewal`, `platform_tier_change_schedule` (later date and agreed price required), `platform_tier_change_cancel`
(reason required). Service-role only: `subscription_pending_notices` (with owner emails), `subscription_notice_mark`.

## Trucks for the day (20261120008600, UX11)

- `orders.job_type` (`loads` default | `truck_day`) and `orders.truck_billing` (`tickets` | `hours`). Changing the job
  type is refused once the order has live tickets (`set_order_job_type`, orders.edit, audited).
- A truck for the day is an `order_loads` row without a planned quantity (a slot), planned in one step by
  `truck_day_plan(order, date, trucks, start, end, note)` (dispatch.edit; through `save_order_load`) and assigned with
  `assign_load` as any load. Tickets are trips: `private.prepare_ticket` skips the "already has a ticket" confirmation
  on truck-day slots.
- `order_loads.released_at / released_by / release_source (dispatch | driver | site) / release_note`. Release ends the
  active assignment at that moment (frees the truck and driver for a later job; overlap rules unchanged). Callers:
  `truck_day_release` (dispatch.edit, or the slot's own driver) and `portal_truck_release` (the customer's own order);
  the shared core is `private.truck_day_release_core`. Not before the planned start; once only.
- `truck_hours_settings` (company; `basis` null = off, `scheduled` | `arrived`; `minimum_hours`; `shortfall`
  `bill_minimum` | `review`), saved by `save_truck_hours_settings` (billing.manage).
- Read functions: `truck_day_hours(order)` (billing.view; per truck: start by the basis, release, trips, hours,
  billable, short, missing reason; rate from the order's hourly line, else the customer's then standard price list
  hourly hauling rate; nothing estimated), `driver_truck_days()` (the caller's own slots), `portal_order_trucks(slug,
  order)` (today's trucks of the customer's own order; truck unit only, never the driver).
- Rollback restores `private.prepare_ticket` (20261022000100) and removes the functions, table and columns.
- 20261120008700: `truck_day_hours` names the driver from their sign-in profile when the driver record has no name
  (as tickets do) and reports `billed` per truck; `order_loads.truck_hours_line_id`; `truck_hours_apply(order)`
  (billing.manage) adds one hourly line (charge item TRUCK-HOURS, billed without a ticket) for the counted trucks not
  billed yet, recomputes totals under `tlt.billed_extra`, marks the trucks, audits. Rollback restores the 008600 function.

## Portal: delivered and left per ordered line (20261120008500, UX5)

`public.portal_order` returns, for each ordered line, `tracked` (billed from delivery tickets: per-unit, not a
discount, and its charge item is not ticketless), `delivered` (live tickets for the line in the line's unit:
submitted, being checked or confirmed), `confirmed` (accepted only) and `remaining` (ordered minus delivered, never
below zero). Counted exactly like `billing_line_status`; tickets in another unit are not added. Nothing else changes;
the rollback restores the 20261120000700 definition.

## Extra charges after the work (20261120008400, MK2)

- `public.order_add_charge(order, charge_item, quantity, unit_rate_cents, note)` (billing.manage): only active per-unit
  charges with `ticket_required = false`; scheduled or completed orders before the billing handoff; uses the same
  `tlt.billed_extra` exception as detention; audited (`billing.charge_added`).

## Import: job sites, trailers, driver credentials (20261120008300, LR3)

- `private.import_batches.entity` also accepts `sites` and `trailers`; `private.import_fields`, `import_stage_core`,
  `import_approve_core` and `company_import_undo` handle them. Sites match exactly one existing customer by name
  (case-insensitive); drivers may carry `cdl_class` / `cdl_state` / `cdl_expires_on` / `medical_expires_on`, created as
  unverified `driver_qualifications`. The platform revert (deletes) is refused for the new kinds in the app; the company
  undo (made inactive) covers them.

## Detention and charges billed without a ticket (20261120008200, DT1)

- `charge_items.ticket_required` (default true): false for per-occurrence charges; `billing_line_status` leaves their
  order lines out, so they never wait for a ticket.
- `customers.detention_free_minutes`, `customers.detention_rate_cents`: both or neither (`customers_detention_pair`).
- `load_stop_times.detention_status` (`applied` / `dismissed`), `detention_order_line_id`, `detention_reason`,
  `detention_decided_by`, `detention_decided_at`: each stop is decided once.
- `private.detention_rows(company, order)` computes every proposal (wait in whole minutes, billable = wait minus free,
  hours rounded to 0.01, amount = hours x rate rounded to the cent); `detention_proposals(order)` (billing.view),
  `detention_apply(stop_time)` and `detention_dismiss(stop_time, reason)` (billing.manage). `detention_apply` sets
  `tlt.billed_extra` for its own transaction, the one exception to the confirmed-order guards: an inserted line and the
  totals it changes (never an update or delete of a line, never the customer, tax rate or terms).

## Freight equipment and places (20261120008100, MK4)

- Enum values `truck_type.straight_truck` and `trailer_type.dry_van`, `reefer`, `step_deck` (additive; the app offers
  each company only the types for what it hauls, `src/lib/fleet/labels.ts`). `company_locations.kind` also accepts
  `shipper`, `receiver` and `warehouse`. `private.import_stage_core` accepts `straight_truck`.
- `public.demo_freight_sample_wording()` (definer, demo owner only): rewords the exact sample text of portal bookings,
  the shift offer and safety findings when the demo hauls freight. `public.demo_support_samples()` writes its cases in
  freight words for a freight demo (support messages are append-only, so they are never reworded afterwards).

## Arrived / Left at each stop (20261120008000, MK2 slice 2)

- `load_stop_times.order_stop_id`: a stop's times use the key `stop:<order stop id>` in `stop` (check: `pickup` and
  `site` without a stop, or the key matching `order_stop_id`). `private.order_stop_for(order, key)` accepts only a
  current stop of the load's order. `load_stop_mark`, `load_stop_mark_at` and `load_stop_set` take the key; pickup and
  job site work as before. `driver_load_stops()` returns each stop's `id`.

## Driver, invoice, portal and Command Center fixes (20261120011000–20261120011600, owner 2026-11-09)

- `load_stop_undo(load, stop, event)` (`20261120011000`, definer): the load's own driver takes back their last Arrived
  or Left tap (their own, source `driver`, today, at most 10 minutes old; Left before Arrived; not once the office
  decided detention). The row stays: the time is cleared and the next tap records again. Audited
  (`wait_time.undone`). The office corrects with `load_stop_set` as before.
- `field_report_photos` (`20261120011100`): photos on a driver's report (JPEG, PNG, WebP, 5 MB, at most 4, within an
  hour of sending), in the private `field-report-photos` bucket (service role only). `field_report_photo_begin`
  (definer; the reporting driver; reserves the path), `field_report_photo_path` (invoker: visible exactly when the
  report is, base scope included; for a one-minute signed link). A failed upload is kept with `failed_at` and never
  shown. Read: the report's own policies.
- `invoices.sent_via` (`email` / `manual`), `sent_how` (`mail` / `own_email` / `handed_over` for manual), `sent_by`
  (`20261120011200`). `invoice_mark_sent(invoice, how)` (billing.manage, issued only; returns false when already sent)
  records a send the person made themselves, never as emailed (history `invoice.marked_sent`). The delivery-proof
  guard lets `sent_at` through without a proof only for that path (manual, no addresses, a transaction mark only the
  function sets); `invoice_record_sent` now sets `sent_via = 'email'`.
- `private.prepare_ticket` (`20261120011300`): the ticket snapshot's driver name follows `driver_list` (a demo
  company's driver record name first, else the login's profile name, else the record's name).
- Truck-only swap (`20261120011400`): a reassignment with the same driver, load and times raises one
  `dispatch.assignment_truck` notice ("Truck changed: …", new and old equipment) instead of a cancel and a new load
  (`private.is_truck_only_swap`). The cancel notice trigger `alerts_assignments` is a deferred constraint trigger (runs
  at commit, after the replacement exists).
- Portal (`20261120011500`): `portal_support_link_options` tickets carry `delivered_at`, `quantity`, `unit`;
  `portal_sites` lists each site's `pending_notes` (gate code, drop spot, contact, phone, notes, photo count,
  `created_at`). The signed-in customer's own records only, as before.
- Command Center (`20261120011600`): a past load no truck ran (no assignment and no voided ticket) is an
  `unassigned_load` item (priority 2, `details.past = true`, reason `not_assigned` or `assignment_removed`, key
  `unassigned_load:<load>`) for Dispatch instead of a `missing_ticket`; the summary's `unassigned_loads` counts today's
  loads only.

## Communications read speed (20261120007900)

- `private.my_alert_ids()` returns the alerts the signed-in person is a recipient of; the read policies of `alerts`, `alert_recipients`, `alert_acknowledgments` and `alert_events` use it once per query instead of `private.alert_is_recipient` per row (same access). Index `alert_recipients_user_idx (user_id, company_id, alert_id)`.
- `comm_inbox()` applies the message visibility rule inline (company, retention cut-off and legal hold read once) instead of calling `private.comm_message_visible` per message. Same results.

## Lock-screen notifications (20261120024800, APP1)

A push delivers an in-app notice that already exists (`comm_notifications`); nothing here decides who is told what.

- `push_devices` (personal, not business data, like `user_accessibility`): one row per phone token (`token` unique,
  32–1024 characters of `[A-Za-z0-9_:.-]`; an iPhone's is Apple's hex device token), `platform` (`ios` sent through
  Apple APNs, `android` through Firebase FCM), `created_at`, `last_seen_at`, `disabled_at` + `disabled_reason`
  (`signed_out`, `unregistered`, `replaced`). RLS: a person reads only their own rows, never the `token` column; no
  writes from the API. Written by `push_register_device(token, platform)` (auth.uid() only; refused during a Taviron
  support visit and without an active membership; a token that belonged to another sign-in moves to the caller and its
  waiting pushes are canceled; at most 10 active phones per person) and `push_unregister_device(token)` (own phone only,
  sign-out).
- `private.push_outbox`: one row per notice and person (`unique (company_id, user_id, dedupe_key)`, `alert:<id>`,
  `msg:<id>` or `catchup:<id>`, so an alert or message pushes at most once per person). Holds only `kind`
  (`load_new`, `load_changed`, `truck_changed`, `stop_added`, `message`, `critical`, `catch_up`), `time_label`
  (constraint: "Tue Dec 2, 6:00 AM", "Tue Dec 2" or empty), `item_count` and `path` (constraint: `/driver`,
  `/maintenance/my-jobs`, `/communications`, `/communications/c/<uuid>`, `/communications/alerts/<uuid>`): no customer,
  address or message text can be stored. `state` queued / held (`active_delivery`, `quiet_hours`) / superseded / expired.
- `private.push_deliveries`: one row per outbox row and phone (primary key), `status` pending / sending / retry / sent /
  failed / canceled / expired, attempts, lease. A send whose result never came back is failed, not repeated.
- Trigger `push_from_notification` (after insert on `comm_notifications`): queues dispatch updates (the four
  `dispatch.*` notice types My Day shows), critical alerts and messages whose author holds `dispatch.view`; never for a
  demo or inactive company or a person without an active membership; holds non-critical ones while the driver is on an
  active delivery (company setting `delivery_notifications = defer`) or in quiet hours.
- `push_claim(limit, platforms)`, `push_report(results)`, `push_housekeeping()`: service role only. Claim releases
  finished holds as ONE catch-up per person (notices already read in the app are not counted; holds older than a day
  expire), expires waiting pushes older than six hours, removes rows older than 30 days, and claims due deliveries for
  the phone types whose keys the server has. Report turns a phone off on a dead token.

Rollback: `supabase/rollbacks/20261120024800_push_devices.down.sql` (trigger first; notices keep working in the app).

## Costs, markup and profit (20261120025200–20261120025430, FIN1)

Owner decisions 2026-11-28 (master plan §12 FIN1). Financial data: its own permission on the server and in the
database, never widened, no AI tool, audited.

- **Permissions** `costs.view` ("Costs and profit") and `costs.manage`: owners by default (defaults and every existing
  company), grantable in Settings → Roles and permissions; money permissions (`private.money_permissions()` and every
  `costs.*` through `private.is_money_permission`: two-step verification, no QR or face sign-in). The accountant role
  can never hold them. `private.costs_ok()` (costs.view), `private.require_costs_view()`,
  `private.require_costs_manage()` (costs.view and costs.manage, never during a Taviron support visit). A support visit
  reads what the owner role may read, never changes costs. A demo role preview narrows in the app only
  (`canSeeCosts` / `canManageCosts`, src/lib/permissions.ts); the server asks for costs only when the preview has them.
- **Moved behind costs.view** (before: billing.view): `company_cost_rates` (read), `report_profit`, the cost per empty
  mile in Smart Dispatch, the cost per load in quote pricing help; `set_cost_rates` / `set_empty_mile_cost` need
  costs.manage (before: billing.manage). Audit entries whose action is `costs.*` or `cost_rates.*` are readable only
  with costs.view, also for audit.view (`private.cost_audit_action`, policy `audit_read`).
- `material_costs`: `material_id`, `location_id` (a `company_locations` pit or supplier; null = every location without
  its own cost), `unit_code`, `cost_cents` (0–$100,000), `effective_from`, `note`, `entered_by/at`; a correction or a
  second cost for the same day marks the earlier row removed (`removed_at/by/reason`), so the history stays. One live
  row per material, location, unit and day. Read: costs.view (RLS); no direct writes (`set_material_cost`,
  `remove_material_cost` with a reason; costs.manage; audited `costs.material_cost.*`).
- `markup_entries`: append-only; `material_id` / `customer_id` both optional (company default, material, customer,
  customer + material), `markup_bp` (0–1000%; null removes that level). The latest entry per scope is in force. Read:
  costs.view; written by `set_markup` (costs.manage; audited `costs.markup.set`).
- `fuel_price_entries`: `price_mills` per gallon (null = back to the receipts' average), `effective_from`, `note`.
  `truck_mpg_entries`: typed miles per gallon per own truck (null = back to receipts). Read: costs.view; written by
  `set_fuel_price` / `set_truck_mpg` (costs.manage; audited `costs.fuel_price.set`, `costs.truck_mpg.set`).
- Rules (internal, not granted): `private.material_cost_at(company, material, unit, location, day)` (the latest entry
  on or before the day at the location, else the every-location entry; without a location the every-location entry or
  the only location with a cost, else none: `choose_pit`); `private.markup_at` (customer + material, customer, material,
  company); `private.calc_price_cents(cost, bp)` = `(cost × (10000 + bp) + 5000) / 10000` (to the cent, halves up);
  `private.fuel_price_at` (latest entered price, else total dollars ÷ gallons of the company's non-void receipts of the
  14 days ending that day, minimum one receipt, else not known); `private.truck_mpg_at` (latest typed value, else
  (last − first odometer) ÷ gallons after the first fill over the truck's receipts of 90 days, at least two receipts,
  readings never going backwards, else not known with the reason); `private.fuel_cost_cents(miles, mills, mpg)`;
  `private.straight_miles` (great circle, 3958.8-mile radius, as src/lib/routing/route.ts).
- `material_prices(lines)`: quotes.edit, orders.create or orders.edit: the calculated price and `calculated` only.
  `cost_warnings(lines)`: with costs.view each line's cost, basis, markup, price, margin, below cost / below markup,
  the cost when the rate was set and the increase (`cost_increase`: rate set before an increase and now below cost +
  markup); without costs.view (people who make quotes or orders) only `price_to_check`. Lines are jsonb
  `{key, material_id, unit_code, unit_rate_cents, rate_date, customer_id, pickup_location_id, on}`; up to 200; a
  customer or location of another company is ignored. This is the check Repeat order and standing jobs (RO1) call.
- `orders_below_markup(limit)`: costs.view; open orders (draft to on hold) whose material line's rate, set on the
  quote's date (order from a quote) or the order date, is now below cost + markup after a cost increase, at the order's
  pickup location, the caller's bases only; newest orders first. The Command Center item and the Profit page.
- `profit_loads(from, to)` (costs.view, up to a year; read in pages by the app): one row per delivered load (accepted
  tickets by delivery day in the company's time zone): revenue, material cost (ticket quantity × the cost in effect that
  day at the order's pickup location; a ticket without a material costs nothing to buy), planned hours × truck and
  driver rates, the fixed cost per load, miles (GPS from a connected feed while the truck was on the load, else
  straight-line pickup → job site → the truck's next pickup that day or back to the yard; `miles_source`, `miles_note`),
  fuel price and miles per gallon with their sources, fuel, profit, margin, `complete` and `missing` (`revenue`,
  `unpriced_ticket`, `material_cost`, `hired_truck`, `cost_rates`, `hours`, `miles`, `fuel_price`, `mpg`). An
  incomplete load has no profit. `report_profit` (replaced) sums complete loads only and adds the new parts and counts.
- `demo_cost_samples()`: demo owner only, once per part (see DEMO_TENANTS §5).
- `20261120027200_owner_walk_fixes`: `private.profit_load_rows` / `public.profit_loads` gain `load_count` (a ticket written
  in the unit "load" counts as that many loads; at least 1). Time (planned hours × load_count × rates), fixed cost per load
  and fuel (miles × load_count) cover every load; `hours` and `miles` stay one trip's. `report_profit` counts loads and
  hours by load_count. `demo_material_samples()`: demo owner only, once (DEMO_TENANTS §5). Rollback
  `supabase/rollbacks/20261120027200_owner_walk_fixes.down.sql`.
- Data download (EX1): `material_costs`, `markup_entries`, `fuel_price_entries`, `truck_mpg_entries` are part of the
  owner's download only with costs.view (`private.data_export_cost_table`; summary leaves them out, rows refuse them).

Rollbacks, newest first: `supabase/rollbacks/20261120025430_export_costs.down.sql`, `…025420_demo_cost_samples`,
`…025410_profit_with_costs` (report_profit back to 20261120023100), `…025400_fuel_costs`, `…025300_material_costs_markups`,
`…025200_costs_permission` (rates and profit back to billing.view / billing.manage).
## Yard fuel tanks (20261120026500, FUEL3)

Owner decisions 2026-11-28 (master plan §12 FUEL3). All writes through SECURITY DEFINER functions; reads by RLS.

- `yard_fuel_tanks`: name, `fuel_type` (diesel / gasoline), `capacity_gallons`, optional `location_id`, `active`. Read:
  fleet.view, costs.view, drivers (active tanks). Written by `yard_fuel_tank_save` (fleet.edit).
- `yard_fuel_deliveries` (gallons, `delivered_on` / `delivered_at`, supplier, invoice number; no money) and
  `yard_fuel_delivery_prices` (same id: `total_cents`, `price_mills` when entered per gallon, invoice photo path). Money
  readable only with costs.view (RLS). Written by `yard_fuel_delivery_record` / `_void` (costs.manage, no support visit;
  audited as `costs.yard_fuel.*`, hidden from the history without costs.view).
- `yard_fuel_fills`: tank, truck, driver, `filled_at` / `filled_on`, gallons, optional odometer and meter photo, `source`
  (`my_day` / `office`), `submission_key` (unique per company: an offline replay records once). Read: fleet.view,
  costs.view, the driver their own. `yard_fuel_fill_record` (a driver only for a truck `private.fuel_writer` allows, at
  most 48 h back; fleet.edit for the office), `_correct` / `_void` (fleet.edit, reason kept, audited).
- `yard_fuel_fill_costs` (same id as the fill): `avg_mills`, `cost_cents`, recalculated per tank by
  `private.yard_tank_recost` (moving weighted average; null before the tank's first delivery). costs.view only.
- `yard_fuel_readings` (gallons, or `percent` converted with the capacity) and `yard_fuel_settings.gap_gallons` (null:
  only show the gap). `private.yard_fuel_check_rows`: expected = previous reading + delivered - pumped; gap = read -
  expected. `yard_fuel_check_reviews` (OK / follow_up with a note; latest counts; costs.view). `yard_fuel_to_check()`
  (costs.view) and `private.yard_fuel_open_checks` (Command Center "Fuel to check").
- `yard_fuel_status(days)`: tanks with estimated level, fills per truck, recent checks; average cost and dollars only
  with costs.view.
- Fuel type (owner decision 2026-11-28, Q1): `trucks.fuel_type` (diesel by default, or gasoline; fleet.edit, column
  grants) and `fuel_price_entries.fuel_type`. `private.fuel_price_at(company, day, fuel type)` replaces the two-argument
  one: the latest entered price of that type, else the 14-day gallons-weighted average of receipts for trucks of that
  type and yard fills from tanks of that type with a known cost (source `receipts`, `yard`, `receipts_yard`).
  `private.profit_load_rows` (025410's definition) uses the price of the load's truck's type. `set_fuel_price` gains
  `p_fuel_type` (default diesel). `fuel_cost_status` adds `prices` per type (and keeps `price` = diesel) and each
  truck's `fuel_type`. `private.truck_mpg_at` counts yard fills and every purchase between the first and last odometer
  reading.
- `yard_fuel_checks_due()`: tanks in use without a reading for 7 days (fleet.edit or costs.view; Command Center).
- Read-only (PAY1): guard attached; `yard_fuel_fill_record` and `yard_fuel_fill_photo_begin` open for drivers; while
  read-only a fill is always a My Day fill and only its own recorder adds its photo (security review 2026-11-29).
- Data download: tanks, deliveries, fills, readings; `yard_fuel_delivery_prices` only with costs.view.
- `demo_yard_fuel_samples()`: demo owner only (DEMO_TENANTS §5).

Rollback: `supabase/rollbacks/20261120026500_yard_fuel_tanks.down.sql` (restores the FIN1 fuel functions, the read-only
entry points and the export list).

## Taviron billing (20261120025700, 20261120025710, PAY1)

Taviron's own bill to its customer companies through Stripe (docs/BILLING.md). No card or bank numbers anywhere.

- Permission `taviron_billing.manage`: owners only (trigger `role_permissions_taviron_billing_guard` refuses any other
  role); a money permission (`private.money_permissions()`).
- `private.company_billing` (one row per company, created on first use): `never_bill` + reason (Admin),
  `agreement_signed_on/_at/_by/_via` (`console` or `owner`), `stripe_customer_id`, `stripe_subscription_id`,
  `subscription_status` (Stripe's), `price_lookup_key` (`taviron_<tier>_<monthly|annual>_<cents>`),
  `billing_starts_at` (Stripe trial_end), `current_period_end`, `cancel_at_period_end`, `onboarding_paid_at`,
  `onboarding_failed_at`, `payment_failed_at` (first failure of the current episode; cleared when paid),
  `open_invoice_url` (only Stripe's hosted invoice hosts), `last_payment_at`, `founding_percent_off` +
  `founding_coupon_id` + who/when (Admin), `upgrade_*` (the owner's confirmed plan change and whether Stripe got it),
  `stripe_mode` (`test`/`live`: which Stripe mode the ids belong to; another mode's call resets them,
  `private.billing_mode_reset`), `checkout_session_id` + `checkout_kind` (the one open payment page),
  `duplicate_onboarding_at` (a second onboarding payment, flagged for the team). Stripe ids are written only by the
  service role, and every service function takes the Stripe mode.
- `private.stripe_events`: every webhook event id once (`processing` / `done` / `failed`, attempts, outcome, company).
- `private.billing_payments`: what Stripe reported paid (`stripe_ref` pi_/in_ primary key, `kind` onboarding or
  subscription, cents, paid_at, `livemode`): the "collected" figures count live payments only; test ones are labelled.
- Rules: `private.billing_exempt` (demo, practice, never bill, free beta), `private.billing_start_on` (live day or
  signing + 30, whichever first), `private.billing_grace()` (14 days), `private.billing_read_only`,
  `private.billing_status`, `private.billing_next_plan` (SUB1 usage; `custom` above every plan).
- Functions: owner `taviron_billing()`, `taviron_billing_accept_agreement(plan)`, `taviron_billing_begin(kind)`,
  `taviron_billing_confirm_upgrade(plan)` (never a support visit); Admin `platform_billing(company)`,
  `platform_billing_mark_signed`, `platform_billing_set_never_bill`, `platform_billing_set_founding` (fresh password),
  `platform_billing_overview()`, `platform_billing_collected_by_month(months)`; either staff level
  `platform_billing_statuses()` (status words only); service role `billing_service_*`; any member
  `company_billing_notice()` (read-only for everyone; failed payment and grace end for owners).
- Read-only guard (`20261120025710`): trigger `a_billing_read_only` (before insert/update/delete, each row) on every
  public table with `company_id`, function `private.billing_write_guard()`; `private.billing_guard_attach()` adds it to
  any company table without it (**a migration that creates a company table calls it**; `tests/db/billing-read-only.test.ts`
  fails otherwise). Open while read-only: no signed-in person (service role), personal and bookkeeping tables
  (`private.billing_open_table`), changes that only remove access (membership turned off or ended now, portal account
  revoked, tracking link revoked; `private.billing_only_changed`), and the entry points in `private.billing_open_path`
  (drivers' day for people who drive; for everyone: safety reports, messages and alerts, unassigning and cancelling
  loads, and a few personal actions), read from PostgREST's
  `request.path`.

Rollbacks: `supabase/rollbacks/20261120025710_billing_read_only.down.sql` first, then
`20261120025700_taviron_billing.down.sql` (removes the billing records; Stripe keeps its own).

## Financial bundle hooks (20261120026000; FIN1 + PT1 + RO1 + PAY1 merged)

- `private.money_permissions()` is the union of FIN1's and PAY1's additions (`costs.view`, `costs.manage`,
  `taviron_billing.manage`), the same list as `MONEY_PERMISSIONS` in src/lib/permissions.ts. `costs.*` also stays
  money through `private.is_money_permission`'s `costs.%` prefix rule (20261120025200).
- `private.pit_costs_ok()` (pit prices, PT1 decision 4) is `costs.view` ("Costs and profit"; was billing.view);
  the app's mirror is `canSeePitCosts()`.
- Repeat order and standing jobs (RO1) call FIN1's `cost_warnings` before a draft is confirmed (the draft's page and
  Standing jobs to confirm; src/server/data/repeat-costs.ts): each copied material line with the source order's rate
  date (its quote's date, else its order date) and today's cost. Costs and profit sees the cost wording, everyone else
  "Price to be checked", and a check that cannot be read says "Could not check costs". Nothing is repriced.

Rollback: `supabase/rollbacks/20261120026000_fin_bundle_hooks.down.sql` (before the PAY1 or PT1 rollbacks).
## Two-step reset (20261120025900, MFA2)

- `private.mfa_resets` (RLS on, no grants): one row per reset. `user_id` (whose), `company_id`, `actor_id` (who),
  `by_platform` (a Taviron Admin), `note` (the Admin's identity check, ≤300), `status` (`started`, `done`, `failed`),
  `factors_removed`, `signed_out`, `email_status` (`pending`, `sent`, `test`, `not_sent`) and `email_note`, `created_at`,
  `finished_at`. Read by these functions and operators only.
- `private.mfa_move_tickets` (RLS on, no grants): `user_id` (primary key), `factor_id` (the new, not yet verified
  authenticator), `started_at`, `expires_at` (15 minutes).
- Functions: `private.mfa_reset_refusal(company, user, platform)`; owner `public.mfa_reset_member_check(user)`,
  `public.mfa_reset_member_begin(user)` (real owner of the current company, aal2, fresh password and code, refusals,
  10 per company per hour; `audit_events` `security.mfa_reset`); Taviron Admin `public.platform_mfa_reset_targets(company)`,
  `public.platform_mfa_reset_begin(company, user, note)` (`platform_audit` `mfa_reset` with the note; company
  `audit_events` `security.mfa_reset`); `public.mfa_reset_finish(reset, ok, removed, email_status, email_note)` (the
  actor, within 15 minutes, once: deletes the person's `auth.sessions`, `private.mfa_recovery_codes`,
  `mfa_recovery_confirmations` and move tickets; `security_events` `mfa.reset`; a `comm_notifications` notice, category
  `membership`); move `public.mfa_move_begin(factor)`, `public.mfa_move_finish(factor)` (old factor ids, nothing
  removed), `public.mfa_move_complete(factor)` (`mfa.moved`). `public.mfa_record_event` accepts `mfa.move_failed`
  (counted in `mfa_attempts`).
- `private.mfa_remove_permits` (`user_id`, `expires_at`, 2 minutes) and `private.mfa_known_factors` (`user_id`,
  `factor_ids` sorted, `updated_at`), RLS on, no grants. Trigger `taviron_mfa_factor_guard` (before delete on
  `auth.mfa_factors`, where the database allows it) refuses removing a verified factor outside a covered flow.
  `public.mfa_policy` (latest definition) adds `factors_changed` and `factors_unrecorded`;
  `public.mfa_factor_change_ack()` reports a change once; `public.mfa_remove_permit()`; service role
  `public.mfa_service_permit(user)` and `public.mfa_service_sync(user)`. `mfa_move_begin` requires the password check
  after this session started (`auth.sessions.created_at` of the token's `session_id`) and the second proof at or after it.

## Closed days for dispatch (20261120026200, CD1)

| Object | Purpose |
| --- | --- |
| `closed_days` | A day the company does not haul: `day`, `name` ("Thanksgiving"), `base_id` (null = company-wide; otherwise that dispatch base only, same-company key), `holiday_key` (when it came from a suggestion), `is_sample` (the demo sample), `created_by/at`, and `removed_at/by` (removing keeps the row). One active closure per day and scope. Read by every member; written only through the functions below. |
| `closed_day_keeps` | An authorized person's decision that one order works on one closed day: `order_id`, `day`, `closure_name`, `reason` (3 to 500 characters), `kept_by/at`. One per order and day. Read with `dispatch.view` or `orders.view`; written only by `keep_closed_day` / `repeat_order_closed_day`; removed with its order. |
| Permission `dispatch.closed_days` | "Schedule on closed days" (category Dispatch): owners by default; an owner can give it to another role. Not a money permission. |

Enforcement (from the company's today on; earlier days are history): triggers refuse a planned load dated on a closed
day of its order's base (new, or its date changed; loads recorded from a delivery ticket never), an order's scheduled
start or end on one (set, changed, or the order moved to the closed base), a new assignment on such a load, and a
customer portal booking request on a company-wide closed day. The message is "Closed: Thanksgiving (Thu Nov 26)."
(`hint = closed_day`, `detail` = the day). A keep for the order and day lets that order's schedule, loads and
assignments use it. `repeat_order` refuses closed dates; `repeat_order_closed_day(order, dates, reason)` (the
permission) makes the drafts and keeps each closed date. Standing jobs skip closed days (`private.standing_job_days`).
`portal_booking_state` marks each closed day (`closed`: its name; never open).

| Function | Permission | Does |
| --- | --- | --- |
| `closed_days_add(items, base)` | `settings.manage` | Adds `[{day, name, holiday_key}]` (today to two years ahead, at most 60) company-wide or at one active base; a day already closed in that scope is skipped. Returns each added day with the work on it (`closed_day_affected`). Audited `closed_day.added`. Nothing is moved, canceled or sent. |
| `closed_day_remove(id)` | `settings.manage` | Marks it removed; audited `closed_day.removed`. |
| `closed_day_affected(day, base)` | `settings.manage`, `dispatch.view` or `orders.view` | Open orders (confirmed through partially completed) of the caller's bases with planned loads, or a scheduled start or end, on the day and not kept: order, customer, load numbers, whether its dates are on the day. |
| `closed_day_suggestions(year)` | any member | `private.us_holidays(year)`: the US federal holidays plus the day after Thanksgiving and Christmas Eve, each with the federal observed weekday when a fixed-date holiday falls on a weekend, and the company-wide closure already on it. Only ticked ones are added. |
| `keep_closed_day(order, day, reason)` | `dispatch.closed_days` | Records the keep for an open order of the caller's company and bases on a day closed at its base; audited `order.closed_day_kept` (the order's history). |
| `demo_closed_day_sample()` | demo owner | One closure on the first suggested holiday more than three weeks ahead with no work on it, then one sample order booked on it ("Booked before the closed day (sample)", through repeat_order, set_order_status, update_order_schedule and save_order_load, let through for that transaction only; not kept), so the Command Center item shows; once per sample closure. A sample closure within three weeks moves to a later holiday and its sample order is canceled. Closures and orders people added are never touched. |

Command Center kind `closed_day_work` ("Scheduled on a closed day"): per order and closed day from today on, with its
planned loads or scheduled start or end on the day and not kept (`private.closed_day_work`); key
`closed_day_work:<order>:<day>`; priority 2 within a week, else 3; seen with `dispatch.view` or `orders.view`; resolved by
`dispatch.edit`. It goes when the work moves or the day is kept or the closure removed.
Rollback: `supabase/rollbacks/20261120026200_closed_days.down.sql`.

## Cash coming in (20261120026700, CASH1)

Money is read with `billing.view` only: row-level security on the tables and an explicit check in every function.

| Table | Purpose | Access |
| --- | --- | --- |
| `payment_reminder_settings` | The company's reminder days from the due date (`schedule`, negative = before; default `{-3,7,15,30}`, at most 6, −30 to 120; empty = no drafts). | `billing.view` read; `payment_reminder_save_schedule` (`billing.manage`) |
| `customer_reminder_settings` | Per customer "Don't remind" (`dont_remind`, `note`). Its invoices are never drafted and no reminder can be recorded for them. | `billing.view` read; `payment_reminder_set_customer` (`billing.manage`) |
| `payment_reminders` | Every reminder sent or tried: invoice, customer, step (`stage`), `mode` (`live`, `test`, `preview`, `demo`), `status` (`sending`, `sent`, `test_sent`, `preview`, `demo_simulated`, `failed`), `to_emails`, balance at the time, provider id, error, `sent_by` (required: a person), times. One `sending`/`sent`/`demo_simulated` row per invoice and step (unique index): a step is never sent twice. `sent` and `test_sent` need the server's delivery proof (kind `reminder.sent`, `private.payment_reminder_sent_guard`). A demo can only record `demo_simulated`, a real company never. | `billing.view` read; written only by `payment_reminder_begin` / `_finish` |

Functions: `payment_reminder_drafts()` (definer, `billing.view`): issued invoices with money owed that reached a step and were
not reminded at it or a later one, the latest step only, with the recipients (the customer's active billing contacts with
an email), `dont_remind`, whether the invoice was ever sent and the last reminder. `payment_reminder_begin(invoice, stage,
mode)` (`billing.manage`, a signed-in person, never a support visit to a real company) re-checks the draft, the list and
the recipients and holds the step (a send stuck for 10 minutes frees it); `payment_reminder_finish(reminder, ok, message_id,
error)` (the same person). Nothing sends on a schedule. `customer_paying_habits()` (invoker): per customer, invoices paid
in full in the last 365 days (the day the last payment arrived), the median days late (`typical_days_late`, null under 3),
earliest and latest. `cash_coming_in()` (invoker) returns one JSON value: open invoices with balances, open and overdue
totals, overdue by customer, the habits, and not invoiced (handed off without an issued invoice, Taviron issuer only;
delivered in billing review at the orders' rates, an estimate). `demo_cash_sample_timing()` (demo owner only) spreads the
cash samples' assignment and ticket times like `demo_speed_history`.

Rollback: `supabase/rollbacks/20261120026700_cash_coming_in.down.sql` (the reminder history is lost).
## End-of-day close-out (20261120026600, EOD1)
The checklist is **derived on every read** (`private.close_out_items(company, base, day)`), never stored: per dispatch
base and day, `no_ticket` (loads of the day that ran, a truck assigned or a ticket voided, and were delivered: planned end
passed, order completed, or the driver tapped Left at the site or a delivery stop, with no live ticket; the Command
Center's missing-ticket rule), `ticket_review` (current tickets of the base submitted or flagged, delivered on or before
the day), `not_released` (truck-day slots of the day with an active assignment and no release), `breakdown` (breakdown
reports of the base not resolved, sent by the day) and `no_truck` (orders of the base with planned loads the next day
and no active assignment, one line per order). Keys: `no_ticket:<load>`, `ticket_review:<ticket number>`,
`not_released:<load>`, `breakdown:<report>`, `no_truck:<order>:<next day>`. `private.close_out_list` adds the items
carried over on one of the 14 days before that are still open (listed first). No trigger reads these tables: closing
never blocks drivers, tickets or billing.
| Object | Purpose |
| --- | --- |
| `close_outs` | A closed day: `base_id`, `day`, `carried` (items carried over at close), `closed_by/at`. One per base and day. Read with `dispatch.view`, `tickets.view` or `settings.manage`, and only at the reader's bases (restrictive policy, as the other base-limited tables); written only by `close_out_close`. |
| `close_out_carries` | "Carry over" of one open item: `base_id`, `day`, `item_key`, `kind`, `label` (what it was), `note` (3 to 300 characters), `carried_by/at`. One per item, base and day. Same read rule, bases included; written only by `close_out_carry`. |
| `close_out_settings` | `remind_at` (default 19:00) and `show_from` (default 17:00), company time; read by members; written by `save_close_out_settings`. |
| `private.close_out_reminders` | One row per company and day a reminder went out (the bases not closed, the alert). Internal. |
| `private.close_out_install` | The UTC date the update was installed: no reminder for a day before it. |
| Alert type `dispatch.day_not_closed` | "The day was not closed by the set time"; informational by default (resolving it sends nothing). |
| Function | Permission | Does |
| `close_out_state(day, base)` | `dispatch.edit` or `tickets.review`, a base of the caller (`my_bases`), a day from 14 days back to today | The day's list with each item's carry-over (today) and earlier carry-over (`carried_from`), the caller's bases with their closed state, who closed it and when, `open`, the company's times. |
| `close_out_carry(base, day, key, note)` | same | Carries an item that is open now; note required; once per item (a repeat returns `carried: false`); audited `close_out.carried`. |
| `close_out_close(base, day)` | same | Refused while an item is open ("Fix or carry over the N open items first.", hint `close_out_open`); records the close once (a repeat returns `closed: false`); audited `close_out.closed`; resolves the day's reminder when every base with work that day is closed. |
| `close_out_glance()` | same (null without) | Today per base of the caller: closed, open count, the times. The Command Center row "Close today" (app-level). |
| `save_close_out_settings(remind_at, show_from)` | `settings.manage` | Saves the times (`show_from` at or before `remind_at`); audited `close_out.settings_saved`. |
| `close_out_remind_cron()` | service role | For every active company with work today or yesterday: `private.close_out_remind` (below). Called by both daily jobs. |
| `close_out_remind_check()` | dispatch or ticket permissions (else 0) | The same for the caller's company; run when the Command Center or the close-out page opens. |
| `private.close_out_remind(company)` | internal | For yesterday and today, once the company's `remind_at` has passed: if a base with planned loads that day is not closed and no reminder went out for that day, one alert to the active owners, linked to `/close-out?day=…`. Once per company and day. |
`private.daily_summary` (B97) adds `close_out: {bases, not_closed}` (bases with planned loads that day, and how many
did not close it). Rollback: `supabase/rollbacks/20261120026600_close_out.down.sql`.

## Planned tables (later phases)

Maintenance and work orders, drivers, dispatch assignments, route plans and
stops, delivery tickets and ticket lines, planning runs, integration records
(QuickBooks IDs, sync status, errors).

## Walkthrough fixes (20261120026900)

`public.portal_booking_state` also returns `offered` per day (the company offers loads that day: a capacity above zero), so
the customer portal says "full" only when offered loads are taken and "not available" otherwise. Same checks, same rows;
no data changes. Rollback: `supabase/rollbacks/20261120026900_walk_fixes.down.sql` (restores the earlier function).

## Phone location for drivers (20261120027500, PHONE1, owner 2026-11-30)

The driver's phone records Arrived / Left at the pit and the job site by itself and sends positions while on a load
(GPS1 rules; docs/COMPANION_APP.md §4). Additive; no row is removed by the migration.

| Table / column | Holds | Read / write |
| --- | --- | --- |
| `driver_location_consents` | Per driver: `sharing` (on / off), who and when decided. | Read: the driver's own row or `dispatch.view`. Write: `driver_location_set(sharing)` only (the caller's own driver record; audited `location.consent`). |
| `load_stop_times.arrived_how`, `departed_how` | `location` (recorded from the phone's location), `declined` (an automatic time taken back or changed another way: the phone does not record it again), or null (a tap, the office, a sample). A trigger (`private.stop_time_how`) turns a `location` time changed by anything else into `declined`. `declined_arrived_at`: the automatic Arrived that was cleared; `load_stop_mark_at` (redefined here) then refuses an Arrived earlier than it, so taking an arrival back never lengthens a wait (the office's `load_stop_set` is not limited). | As `load_stop_times`. |
| `vehicle_positions` (`source` `phone`, `driver_id`, `load_id`, `accuracy_m`) | The phone's positions, in the one truck position table (one per driver and moment). | Phone rows: `dispatch.view` only (provider and hand-entered rows: `dispatch.view` or `fleet.view` as before). Write: `driver_position_record` only. |
| `driver_daily_miles` | After 90 days: miles per driver, truck and day (company time zone), and how many positions they came from; jumps over 90 mph between two positions not counted. | Read: `dispatch.view`. Write: `driver_positions_rollup` (service role). |

| Function | Who | Does |
| --- | --- | --- |
| `driver_location_plan()` | the linked driver | Consent, `store` (false in a demo), `radius_m`, today, time zone, `window_open`, and today's own loads with the pit and job site (name, coordinates), whether the order has its own stops, truck day, tickets, and the pit and site times with how they were recorded. |
| `load_stop_auto(load, stop, event, at, lat, lng, accuracy)` | the load's own driver, with consent | Pit or job site only, today's load, accuracy at most 100 m; Arrived only within `private.location_area_radius_m()` (300 m) plus the accuracy, Left only outside 300 m; then `load_stop_mark_at` (every check of a tap) and marks the time `location`. Returns `recorded`, or `kept` (already recorded or declined). Audited `wait_time.automatic` (place, distance and accuracy, never coordinates). |
| `load_stop_auto_undo(load, stop, event)` | the load's own driver | Takes back an automatic time recorded today: Left before Arrived, not after detention was decided; the time is cleared and marked `declined`. Audited `wait_time.undone`. |
| `driver_position_record(load, points)` | the load's own driver, with consent | At most 60 positions; stored only for the driver's own load of today with a truck, from the first arrival of the day until every load of today is done (`private.location_window`), at most 30 minutes old; repeats kept once; a demo stores none; nothing while the driver's latest `driver_hours` record of the last 24 hours says `off_duty` (`private.location_off_duty`, also refused by `load_stop_auto`). Returns how many were stored. |
| `driver_positions_rollup()` | service role | Adds `driver_daily_miles` for phone-position days older than 90 days (a day already added is kept) and returns each company's cut-off; the nightly job (`/api/cron/comm-housekeeping`) then removes the phone positions before it with the service role. |

The read-only mode (PAY1) keeps `load_stop_auto`, `load_stop_auto_undo`, `driver_position_record` and
`driver_location_set` open for drivers (`private.billing_open_path`). Rollback:
`supabase/rollbacks/20261120027500_phone_location.down.sql` (removes the phone rows of `vehicle_positions` with the
added columns; recorded stop times stay).

## Delivery per mile from the base (20261120027700, 20261120027710, DLV1, owner 2026-12-28)

Delivery is charged **per load**: one-way miles from the order's dispatch base to the job site (doubled when the company
charges round trip) times the rate per mile of the charge item "Delivery (per mile)" (code `DELIVERY_MILE`, unit `mile`)
in the price lists (customer list before standard, `private.resolve_price`, at the order date). Additive; every table has
`company_id`, RLS, the company guard, the audit trigger and the read-only guard (PAY1).

| Table | Holds | Read / write |
| --- | --- | --- |
| `delivery_settings` | Per company: `trip` `one_way` (default) or `round_trip`. | Read: members. Write: `delivery_save_settings` (`settings.manage`, audited). |
| `delivery_towns` | Towns delivered to: name, state, optional location, `active`, `is_sample` (demo). Unique per company by name and state, case ignored. | Read: members. Write: `delivery_town_save` (`pricing.edit`). |
| `delivery_town_miles` | One-way miles (0 < miles ≤ 1000) from each dispatch base to a town. | Read: members. Write: `delivery_town_set_miles` (`pricing.edit`; empty removes). |
| `site_delivery_towns` | The town of a saved job site (one per site). | Read: members. Write: `site_set_delivery_town` (`pricing.edit`). |
| `order_delivery_miles` | One-way miles typed for one order, with a note. | Read: `orders.view` or `billing.view`. Write: `order_set_delivery_miles` (`billing.manage`; `log_event` `delivery.miles_typed` / `delivery.miles_cleared`). |
| `site_road_miles` | Automatic truck road miles from a base to a site: the miles only, `source` (`road` from the routing provider, `sample` in a demo only), the coordinates they were computed for and the date; never the provider's answer. Used only while both coordinates are unchanged. The base coordinates may be empty for a `sample` row only (20261120027710: demo bases usually have no location). | Read: members. Write: `record_site_road_miles` (service role only; the server, after asking the provider). |
| `delivery_load_charges` | Which delivered loads were charged, by which order line (each load once). | Read: `orders.view` or `billing.view`. Write: `delivery_apply`. |

Miles, most specific first: typed on the order, the job site's town (its miles from the order's base), stored road
miles. None of them: status `miles_missing`, no charge, and the next step. `private.delivery_facts(company, order)` is the
one computation; `order_delivery(order)` (`orders.view` or `billing.view`, base limits apply) returns it with the money
fields removed unless the person may see sales money (`private.sales_money_ok`). `delivery_apply(order, expected_cents)`
(`billing.manage`) adds one order line for the delivered loads not charged yet (unit `mile`, quantity = miles × loads,
the list rate, `price_source` customer or standard; refused when nothing is to charge, the amount changed since the
page was shown (`PT409`) or the order is handed off) and logs `billing.delivery_added`. `delivery_setup()`
(`materials.edit`) creates the unit and the charge item once. `demo_delivery_samples()`: demo owner only (see
docs/DEMO_TENANTS.md). Rollbacks: `supabase/rollbacks/20261120027710_delivery_demo_road_miles.down.sql`, then
`supabase/rollbacks/20261120027700_delivery_per_mile.down.sql` (delivery order lines, the charge item and its rates stay).

## Invoice from picked tickets (20261120027900, TKINV1, owner 2026-12-28)

An office person ticks accepted delivery tickets of **one customer** (from any of its orders) on Billing → Tickets ready
to invoice and makes a **draft** invoice: an ordinary row of `invoices`, issued, sent, paid and voided as any other.
Nothing is issued or sent by making it. Additive and reversible.

| Change | Holds | Read / write |
| --- | --- | --- |
| `invoices.source` | `order` (default, every earlier invoice: from a handed-off order) or `tickets`. A ticket invoice has no `handoff_order_id` (now nullable; check `invoices_source_handoff`); `order_id` is its first order, `order_number` lists every order. | Unchanged. |
| `invoice_orders.handoff_order_id` | Now nullable: one row per order of a ticket invoice (with its total), without a handoff. | Unchanged. |
| `invoice_tickets` | Which ticket is billed on which invoice: ticket number, order, load, the load whose delivery per mile (DLV1) it carries (`delivery_load_id`), position, amount, `active`. Unique per invoice and ticket; **one active row per ticket number** and **one active delivery per load** (partial unique indexes). Voiding (or discarding) the invoice sets `active = false`. | Read: `billing.view`. Write: only `invoice_create_from_tickets` (audit trigger `invoice_ticket.*`, company guard, read-only guard). |

Functions: `ticket_invoice_candidates(customer, from, to, order, site)` (`billing.view`, base limits) lists accepted
tickets not on an active invoice and not of an order handed off as a whole, oldest first (at most 1000), each with its
lines, amounts, the billing businesses its lines bill from, and `pickable` / `reason` in plain words (canceled, handed
off, already invoiced, price check pending, customer PO needed, line not billed per ticket, unit differs, no price, the
order also has charges not billed per ticket (percentages, flat or discount lines; DLV1 delivery lines excepted), or the
ticket's own charges bill from two businesses). `invoice_create_from_tickets(tickets[])` (`billing.manage`; refused
during a Taviron support visit; Taviron must issue the company's invoices) locks the orders and tickets, re-checks each
ticket with the same rules, refuses another customer ("One invoice bills one customer"), tickets already invoiced
(`PT409`) and lines of two billing businesses ("These tickets bill from two businesses; make one invoice per business"),
and builds one line per ticket at the order line's price (`per_unit`, quantity delivered; the `invoice_lines_check`
trigger re-computes every amount), a tied line for hauling that follows the material, and the load's delivery per mile
once per load (from its DLV1 order line when it was added, else from `private.delivery_facts`; never both). Tax per
order as `invoice_create_combined`. Logs `invoice.created`. The shared computation is `private.ticket_invoice_rows`.

Consistency guards: an order with tickets on an active ticket invoice cannot be handed off as a whole
(`b_handoff_not_ticket_invoiced` on `billing_handoff_orders`); an invoiced ticket cannot leave `accepted`
(`d_ticket_on_invoice` on `delivery_tickets`); `delivery_facts` and `delivery_apply` count loads billed on a ticket
invoice as charged. **Undo handoff** (`revert_billing_handoff`, redefined here, security review 2026-12-28) is refused
while the handoff is on an active invoice ("Void the invoice first, then undo the handoff") or was really sent to
QuickBooks (`accounting_invoice_sends` `sent`/`sending`, not simulated); and an order with an active whole-order invoice
or such a send is never offered or accepted for a ticket invoice, even if its handoff was marked undone. Known gap: the
revenue check's "voided invoice not replaced" finding follows handoffs, so a voided ticket invoice is not listed there.
Ticket invoices have no handoff, so Payments by ticket, the QuickBooks send and the revenue check
(which follow handoffs) do not list them. Rollback: `supabase/rollbacks/20261120027900_invoice_from_tickets.down.sql`
(refused while any invoice made from tickets exists).

## Learned trip times (20261120027800, CYC1, owner 2026-12-28)

Learned from `load_stop_times` (pickup and site Arrived / Left) and the load's active assignment (truck); nothing new is
recorded by drivers. Pit = the pickup row's `location_id`, else `orders.pickup_location_id`; job site = `orders.site_id`,
else the typed address (`private.trip_site_key`). Parts: load (left − arrived at the pickup), drive_out (site arrived −
pickup left), unload (left − arrived at the site), drive_back (the same truck's next pickup arrival at the same pit −
site left, within 6 hours). Last 90 days, the 50 most recent per part, parts under 1 minute or over 6 hours left out,
median; a part is null under 5 trips and the round trip only when all four have 5. Trucks-for-the-day orders, canceled
loads and freight stops are not learned from. Additive.

| Table | Holds | Read / write |
| --- | --- | --- |
| `trip_time_settings` | Per company: `late_minutes` (10 to 180, default 30): how far past the usual time a part must run before dispatch gets a note. Audited (`audit_row_change`, `trip_times.settings`). | Read: members. Write: `trip_time_save_settings` (`settings.manage`). |
| `trip_late_notes` | One running-late note per load and part (`unique (load_id, part)`: never repeated): title, when the part started, the usual minutes and trips, minutes over, the alert raised, `cleared_at` when the part ended. | Read: `dispatch.view`, only notes of loads in the caller's bases (restrictive `trip_late_notes_base_access`). Write: the running-late check only. |
| `trip_late_runs` | When the company's check last ran (throttle, 2 minutes). | Read: members. Write: the check only. |

| Function | Who | Does |
| --- | --- | --- |
| `trip_times()` | `dispatch.view` | Every pit and job site with trips: per part trips and minutes, round trip, the fewest trips among its parts, last trip. Only orders of the caller's bases (`order_base_ok`). |
| `trip_estimates(orders[])` | `dispatch.view` | For up to 500 of the company's orders (the caller's bases): the order's pit (its pickup, else the pit its loads last recorded) and job site with that pair's times; nulls when unknown. |
| `trip_late_check()` | `dispatch.view` | At most every 2 minutes per company, skipped while read-only (PAY1): clears notes whose part ended and adds a note (and an alert `dispatch.running_late` to `dispatch.edit` holders, the company's priority capped at Action required) for each part of today's trips now longer than usual + `late_minutes`. Returns the notes added. |
| `trip_late_check_all()` | service role | The same for every active company (pg_cron every 5 minutes when installed). |
| `trip_time_save_settings(minutes)` | `settings.manage` | Validates 10 to 180, saves, logs `trip_times.settings`. |
| `demo_trip_time_samples(note)` | demo owner | Recorded times for the demo's sample trip orders (instructions = note) and today's sample load (notes = note); only loads without times. |

A trigger on `load_stop_times` (`trip_late_on_stop`) clears a note as soon as a recorded time ends its part (never stops
the tap). Rollback: `supabase/rollbacks/20261120027800_trip_times.down.sql` (recorded stop times stay).
