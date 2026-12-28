// Cross-company isolation tests. Top Line Trucking (company #1, seed data)
// and a throwaway second company ("Brookside Aggregates", fictional) created
// inside each rolled-back test transaction.
import { afterAll, describe, expect, it } from "vitest";
import { pgError, pool, sampleIds, saveQuote, TOP_LINE, withSession, type Session } from "./helpers";

afterAll(() => pool.end());

/**
 * Business tables that must carry a company_id (all except the global catalogs and per-person tables:
 * user_accessibility, and push_devices, a person's phones for lock-screen notifications, read only by that person).
 */
// telematics_settings holds the GPS feed key's hash: read through telematics_status() only.
const SERVICE_ONLY_TABLES = new Set(["accounting_connection_secrets", "telematics_settings"]);

const TENANT_TABLES = [
  "haulers", "hauler_documents", "hauler_offers",
  // FIN1 (20261120025300, 20261120025400): costs.view only.
  "material_costs", "markup_entries", "fuel_price_entries", "truck_mpg_entries",
  "dispatch_bases", "base_members", "customer_activities", "crm_opportunities", "crm_opportunity_events", "customer_tasks",
  "comm_settings", "conversations", "conversation_members", "messages", "message_revisions", "conversation_events",
  "user_presence", "comm_preferences", "comm_notifications", "announcements", "announcement_revisions", "announcement_receipts",
  "operation_workspaces", "comm_housekeeping_runs", "message_attachments",
  "comm_alert_settings", "alerts", "alert_recipients", "alert_acknowledgments", "alert_events",
  "ai_usage_events",
  "help_feedback",
  "help_searches",
  "help_support_requests",
  "portal_settings", "portal_accounts", "portal_quote_requests", "portal_quote_responses", "portal_support_requests", "portal_messages",
  "portal_help_articles", "portal_help_feedback", "portal_tracking_links",
  "payroll_settings", "pay_rules", "pay_rule_versions", "payroll_periods", "payroll_entries", "payroll_adjustments", "payroll_exports",
  "employees", "employee_compensation", "employee_work_schedules",
  "time_off_requests", "time_off_events", "time_off_approval_steps", "pto_banks", "pto_ledger", "pto_policies", "pto_hours_worked",
  "vehicle_documents", "truck_assignment_events", "vehicle_document_rules",
  "truck_readings", "maintenance_schedules", "work_orders", "work_order_events", "work_order_costs",
  "company_settings", "document_sequences", "role_permissions", "audit_events", "units_of_measure",
  "price_lists", "customers", "customer_contacts", "customer_sites", "materials", "charge_items",
  "price_list_entries", "quotes", "quote_versions", "quote_lines", "quote_status_events", "documents",
  "email_deliveries", "orders", "order_lines", "order_status_events", "order_stops", "company_memberships",
  "trucks", "trailers", "equipment_status_events", "drivers", "driver_qualifications",
  "order_loads", "dispatch_assignments", "delivery_tickets", "delivery_ticket_events",
  "billing_reviews", "billing_handoffs", "billing_handoff_orders", "exception_assignments",
  "field_reports", "field_report_photos", "ticket_attachments", "ticket_locations", "site_info_submissions", "site_photos", "daily_summary_log",
  "safety_incidents", "safety_incident_witnesses", "safety_incident_actions", "safety_incident_photos", "safety_incident_events", "company_cost_rates", "parts", "part_movements", "shift_offer_settings", "shift_offers", "shift_offer_targets", "shift_offer_responses", "invoicing_settings", "invoices", "invoice_payments", "customer_payments", "ticket_payment_applications", "order_documents", "telematics_settings", "vehicle_positions", "driver_hours", "revenue_leak_reviews", "wait_time_settings", "load_stop_times", "booking_settings", "booking_capacity", "booking_requests", "credit_hold_settings", "credit_hold_overrides", "billing_tolerance_settings", "truck_hours_settings", "support_access_grants", "membership_invitations", "hauler_settlements", "hauler_settlement_jobs", "hauler_settlement_deductions", "fuel_purchases", "trip_sheets", "vehicle_inspections", "work_order_photos", "support_settings", "portal_support_files", "invoice_orders",
  "order_urgencies", "order_urgency_events", "user_preferences", "exception_dismissals",
  "dispatch_recommendation_rejections",
  "onboarding_tasks", "onboarding_forms", "onboarding_form_versions", "onboarding_signoffs", "onboarding_events", "onboarding_documents",
  "company_locations", "saved_routes", "saved_route_stops",
  "work_order_mechanics", "work_order_time_entries", "work_order_tasks", "work_order_part_waits",
  "maintenance_shop_settings", "mechanic_skills", "work_order_triage",
  "shift_patterns", "shift_pattern_days", "shift_changes", "schedule_events", "assignment_shift_overrides",
  "billing_entities", "billing_entity_rules",
  "accounting_connections", "accounting_connection_secrets", "accounting_customer_links", "accounting_invoice_sends",
  "ticket_mistake_reports",
  "pit_file_layouts", "pit_ticket_uploads", "pit_tickets", "pit_ticket_prices", "pit_ticket_rejections",
  "standing_jobs",
  // TKP1 (20261120026100): read by tickets.edit or tickets.review; written only by ticket_pad_reserve / _set_start.
  "ticket_pad_counters", "ticket_pad_ranges",
  // Closed days (CD1, 20261120026200): read by members (keeps with dispatch.view or orders.view); written by functions only.
  "closed_days", "closed_day_keeps",
  // Yard fuel tanks (FUEL3, 20261120026500): gallons for fleet.view (drivers: active tanks, their own fills); the
  // delivery prices, fill charges and tank-check decisions for costs.view only. Written by functions only.
  "yard_fuel_tanks", "yard_fuel_deliveries", "yard_fuel_delivery_prices", "yard_fuel_fills", "yard_fuel_fill_costs",
  // PHONE1 (20261120027500): the driver's location consent and the daily miles kept after 90 days.
  "driver_location_consents", "driver_daily_miles",
  // PINV1 (20261120027640): parts invoices; the prices only with maintenance.costs.
  "parts_invoices", "parts_invoice_lines", "parts_invoice_prices",
  "yard_fuel_readings", "yard_fuel_settings", "yard_fuel_check_reviews",
  // FB1 (20261120026300): the reporter reads their own rows only; the Taviron team through platform_feedback_list.
  "feedback_reports",
  // CASH1 (20261120026700): billing.view reads; written only by the payment_reminder_* functions (billing.manage).
  "payment_reminder_settings", "customer_reminder_settings", "payment_reminders",
  // EOD1 (20261120026600): close-out records read with dispatch.view, tickets.view or settings.manage; times by members;
  // written only through the close_out_* functions.
  "close_outs", "close_out_carries", "close_out_settings",
  // DLV1 (20261120027700): delivery miles and towns read by members (typed order miles and charged loads with
  // orders.view or billing.view); written only through the delivery_* functions (pricing.edit, billing.manage,
  // settings.manage) and record_site_road_miles (service role).
  "delivery_settings", "delivery_towns", "delivery_town_miles", "site_delivery_towns", "order_delivery_miles", "site_road_miles", "delivery_load_charges",
  // TKINV1 (20261120027900): the tickets an invoice made from tickets bills, read with billing.view; written only by
  // invoice_create_from_tickets (billing.manage) and the void trigger.
  "invoice_tickets",
  // CYC1 (20261120027800): the running-late setting read by members; notes read with dispatch.view; the check's throttle.
  // Written only by trip_time_save_settings (settings.manage) and the running-late check.
  "trip_time_settings", "trip_late_notes", "trip_late_runs",
];

/** Every SECURITY DEFINER function has been reviewed for company checks. Adding one fails this test until it is reviewed. */
const REVIEWED_DEFINER_FUNCTIONS = [
  // Invoice from picked tickets (TKINV1, 20261120027900): require_company() and the caller's dispatch bases
  // (order_base_ok) on every ticket; ticket_invoice_candidates needs billing.view, invoice_create_from_tickets
  // billing.manage, Taviron issuing and no support visit; ticket ids only (never a company id), each checked against the
  // caller's company and locked.
  "public.ticket_invoice_candidates", "public.invoice_create_from_tickets",
  // Delivery per mile (DLV1, 20261120027700): require_company() and the order's base (order_base_ok) on every order
  // function; money (rate, amounts) only with private.sales_money_ok(); towns and town miles pricing.edit, typed miles and
  // adding the charge billing.manage, the trip setting settings.manage, setup materials.edit; record_site_road_miles is
  // service role only and takes the company from the site; demo_delivery_samples demo_owner_company() only.
  "public.order_delivery", "public.delivery_setup", "public.delivery_save_settings", "public.delivery_town_save", "public.delivery_town_set_miles",
  "public.site_set_delivery_town", "public.order_set_delivery_miles", "public.record_site_road_miles", "public.delivery_apply", "public.demo_delivery_samples",
  // TKP1 printable tickets (20261120026100): ticket_pad_reserve needs require_company() and tickets.edit and writes only
  // that company's counter and range (no company id argument; the per-company row is locked FOR UPDATE);
  // ticket_pad_set_start needs require_company() and settings.manage, once, before the first print;
  // ticket_print_details needs require_company() and tickets.view, finds the ticket only in that company and returns
  // the pit ticket number only with tickets.review; ticket_pad_prefix_ok is private (the given company's ticket prefix,
  // called with the caller's company); ticket_pad_prefix_guard is the document_sequences trigger (the row's own company).
  "public.ticket_pad_reserve", "public.ticket_pad_set_start", "public.ticket_print_details", "private.ticket_pad_prefix_ok",
  "private.ticket_pad_prefix_guard",
  // The pad ticket number (same migration): ticket_pad_number_apply is the delivery_tickets insert trigger (reads only
  // the new row's own company's ranges and tickets); the *_tkp1_base functions are the unchanged originals of
  // driver_submit_ticket, submit_ticket_without_dispatch and correct_delivery_ticket (reviewed under those names),
  // not granted to anyone, called only by their public wrappers.
  "private.ticket_pad_number_apply", "private.driver_submit_ticket_tkp1_base", "private.submit_ticket_without_dispatch_tkp1_base",
  "private.correct_delivery_ticket_tkp1_base",
  // Something's wrong / Suggest (FB1, 20261120026300): submit and the screenshot path use require_company() and the
  // caller's own rows (auth.uid()); company, role and demo come from the database; the screenshot path is the reporter's
  // own or the Taviron team's (staff, with two-step when enforced); list and update need require_platform_staff
  // (update audited); the delivery record and the email read are service role only.
  "public.feedback_submit", "public.feedback_screenshot_begin", "public.feedback_screenshot_path", "public.feedback_record_delivery",
  "public.feedback_for_email", "public.platform_feedback_list", "public.platform_feedback_update",
  // Two-step reset (MFA2, 20261120025900): mfa_reset_member_check/_begin act in the caller's own company
  // (require_company; begin needs a real owner, aal2 and a fresh password and code); the platform pair needs the Admin
  // level (require_platform_admin) and a fresh password and code; finish only for the person who began it (15 minutes);
  // the move functions act on the caller's own factors only; mfa_reset_refusal is internal (who may be reset).
  "private.mfa_reset_refusal", "public.mfa_reset_member_check", "public.mfa_reset_member_begin", "public.platform_mfa_reset_targets",
  "public.platform_mfa_reset_begin", "public.mfa_reset_finish", "public.mfa_move_begin", "public.mfa_move_finish", "public.mfa_move_complete",
  // Factor guard and outside-change report (security review 2026-11-28): the caller's own factors only
  // (mfa_remove_permit, mfa_factor_change_ack); mfa_service_* are service role only; the rest internal or the trigger.
  "private.mfa_factor_change_covered", "private.mfa_factor_delete_guard", "private.mfa_verified_ids", "private.mfa_known_sync",
  "public.mfa_remove_permit", "public.mfa_service_permit", "public.mfa_service_sync", "public.mfa_factor_change_ack",
  // Driver QR sign-in and passkeys (20261120017000, DS1): issue/status/cancel need users.manage in the caller's company
  // (require_company) and refuse demos and support visits; the driver is looked up with company_id = v_company and the
  // target must pass account_issue_allowed and signin_qr_refusal (this company's active driver username sign-in only);
  // redeem and failed are service-role only (the server makes the session); passkey check/removed follow
  // account_issue_allowed; my_passkey_added writes only the caller's own audit row.
  "private.signin_qr_refusal", "public.signin_qr_issue", "public.signin_qr_status", "public.signin_qr_cancel",
  "public.signin_qr_redeem", "public.signin_qr_failed", "public.signin_passkey_check", "public.signin_passkeys_removed",
  "public.my_passkey_added",
  // Money rule for QR and passkeys (20261120017100, SEC4): holds_money_permission reads one person's memberships and
  // role permissions (no company argument from a client; private, not granted); my_passkey_refusal reads only the
  // caller's own sign-in (auth.uid()).
  "private.holds_money_permission", "public.my_passkey_refusal",
  // Driver scorecard (20261120003800): read-only; a driver gets their own row, dispatch or employee access gets all.
  "public.driver_scorecard",
  // Proof of delivery (20261120004000): the ticket's own driver records its position once; the customer's portal reads
  // proof and photo paths only for their own confirmed tickets; demo owners place sample positions in their demo.
  "public.driver_record_ticket_location", "public.portal_ticket_proof", "public.portal_ticket_photo", "public.demo_ticket_locations",
  // Site notes from customers (20261120004100): portal functions act only on the customer's own sites and pending
  // submissions; review needs customers.edit; site_photo_path answers only staff allowed to see that photo.
  "public.portal_sites", "public.portal_site_info_submit", "public.portal_site_photo_begin", "public.site_info_review", "public.site_photo_path", "public.driver_site_photos", "public.demo_site_note",
  // Safety incidents (20261120004300): reads need safety.view; investigating, actions and closing need safety.manage; a
  // driver reports only as their own driver record and sees only their own reports' status (my_safety_reports);
  // photo paths answer only safety.view or the reporter; demo samples need the demo owner.
  "private.safety_incident_for_manage", "private.safety_log", "public.safety_report", "public.safety_investigate",
  "public.safety_add_witness", "public.safety_add_action", "public.safety_complete_action", "public.safety_close",
  "public.safety_photo_begin", "public.safety_photo_path", "public.my_safety_reports", "public.demo_safety_samples",
  // Profit per load (20261120004400): set_cost_rates needs costs.manage (billing.manage before FIN1, 20261120025200);
  // report_profit needs costs.view (billing.view before FIN1) and reads
  // only the caller's company; demo_cost_rates needs the demo owner.
  "public.set_cost_rates", "public.report_profit", "public.demo_cost_rates",
  // Parts inventory (20261120004500): stock changes need maintenance.manage on the caller's company; costs are kept
  // only from maintenance.costs and read through part_costs (maintenance.costs); part_use adds a cost line only with a
  // known cost; demo samples need the demo owner.
  "private.part_for_change", "public.part_save", "public.part_receive", "public.part_count", "public.part_use", "public.part_costs", "public.demo_parts_samples",
  // B106 company self-import (20261120004600): shared cores are internal; company_* check settings.manage and use the
  // caller's own company (never a company id argument); undo makes records inactive and never deletes.
  "private.import_stage_core", "private.import_approve_core", "private.company_import_batch_for", "public.company_import_stage",
  "public.company_import_batches", "public.company_import_batch", "public.company_import_decide", "public.company_import_discard",
  "public.company_import_approve", "public.company_import_undo", "public.demo_import_samples",
  // B102 shift offers (20261120004700): planners (schedules.manage) offer and decide; people answer for themselves
  // (their own employee record, never an id argument); the shift is written only after the checks run again.
  "private.shift_offer_problem", "private.my_employee", "private.shift_offer_notify_planners", "private.shift_offer_notify_person",
  "private.shift_offer_fill", "public.shift_offer_set_mode", "public.shift_offer_create", "public.shift_offer_decide",
  "public.shift_offer_cancel", "public.my_shift_offers", "public.shift_offer_respond", "public.shift_offer_withdraw",
  "public.demo_shift_offer_samples",
  // B99 invoicing (20261120004800): billing.manage on every change; one active invoice per handoff; payments never exceed
  // the balance; void with a reason, never delete.
  "private.add_invoice_sequence", "private.invoice_balance", "private.invoice_for_change", "public.invoicing_save_settings",
  "public.invoice_create", "public.invoice_issue", "public.invoice_record_sent", "public.invoice_void", "public.invoice_add_payment",
  "public.invoice_void_payment", "public.demo_invoice_samples", "private.accounting_send_not_invoiced",
  // B101 GPS and hours (20261120004900): settings.manage for the source and feed key (only its hash is stored, never
  // readable); dispatch.edit (or the driver for their own hours) for hand entry; the feed is service role only and
  // finds the company by the key's hash.
  "public.telematics_status", "public.telematics_save_settings", "public.telematics_set_feed_key", "public.telematics_revoke_feed_key",
  "public.telematics_record_position", "public.telematics_record_hours", "public.telematics_ingest", "public.demo_telematics_samples",
  // B110 revenue leakage finder (20261120005100): marking a finding checked or reopening it needs billing.manage; the
  // findings themselves (revenue_leaks) run as the caller (security invoker), so RLS and base access apply.
  "public.revenue_leak_check", "public.revenue_leak_reopen",
  // B111 wait times (20261120005200): the load's own driver or dispatch.edit marks Arrived / Left; office corrections
  // dispatch.edit; free time settings.manage. Track only: nothing is billed.
  "public.wait_time_save_settings", "private.stop_time_writer", "private.is_my_load", "public.load_stop_mark", "public.load_stop_mark_at", "public.load_stop_set", "public.demo_wait_time_samples",
  // B113 cost per empty mile (20261120005300): costs.manage since FIN1 (billing.manage before); demo sample for demo owners only.
  "public.set_empty_mile_cost", "public.demo_empty_mile_cost",
  // Priority customers (20261120005400): customers.edit; demo sample for demo owners only.
  "public.set_customer_priority", "public.demo_priority_customer",
  // Customer booking (20261120005500): settings.manage / dispatch.edit for staff; portal_* only for the caller's own
  // portal account (company from the slug, customer from the account); demo sample for demo owners only.
  "private.booking_used", "public.booking_save_settings", "public.booking_set_capacity", "public.booking_decide", "public.portal_booking_state", "public.portal_booking_request", "public.portal_booking_cancel", "public.demo_booking_samples",
  // Credit holds (20261120005600): billing.manage to hold, release, limit and set the rule; holds are read by order,
  // dispatch or customer staff (amounts only with billing.view); overrides need orders.edit or dispatch.edit.
  "private.credit_holds", "public.customer_credit_holds", "public.set_customer_credit_hold", "public.set_customer_credit_limit", "public.credit_hold_save_settings", "public.billing_save_tolerance", "public.set_order_pickup", "public.driver_load_pickups", "public.save_order_stops", "public.driver_load_stops", "private.my_alert_ids", "private.order_stop_for", "public.work_order_photo_begin", "public.inspection_photo_begin", "public.work_order_photo_path", "private.wo_photo_reserve", "private.inspection_items_for", "private.support_check_links", "private.support_file_reserve", "public.portal_support_open", "public.portal_support_send", "public.portal_support_link_options", "public.portal_support_file_begin", "public.portal_support_file_path", "public.support_open_case", "public.support_reply", "public.support_update", "public.support_file_begin", "public.support_file_path", "public.support_save_settings", "public.support_overdue", "public.support_notice_recipients", "public.demo_support_samples", "public.demo_freight_sample_wording", "private.detention_rows", "public.detention_proposals", "public.detention_apply", "public.detention_dismiss", "public.order_add_charge", "public.set_order_job_type", "public.truck_day_plan", "private.truck_day_release_core", "public.truck_day_release", "public.portal_truck_release", "public.portal_order_trucks", "public.save_truck_hours_settings", "public.truck_day_hours", "public.driver_truck_days", "public.truck_hours_apply", "private.subscription_usage", "private.lowest_fitting_plan", "private.subscription_run_core", "public.subscription_run_cron", "public.platform_subscription_run", "public.platform_subscription_state", "public.platform_set_renewal", "public.platform_tier_change_schedule", "public.platform_tier_change_cancel", "public.subscription_pending_notices", "public.subscription_notice_mark", "private.is_platform_staff", "public.my_membership_invitations", "public.answer_membership_invitation", "public.company_membership_invitations", "public.withdraw_membership_invitation", "private.customer_credit_guard", "public.account_unblock_allowed", "public.signin_allowed", "public.signin_failed", "private.forbid_during_support_visit", "private.require_fresh_reauth", "private.require_platform_staff", "private.staff_name", "private.support_audit", "private.support_company", "private.support_needs_grant", "private.support_open_grant", "public.platform_staff_accept", "public.platform_staff_invite", "public.platform_staff_invite_revoke", "public.platform_staff_invites", "public.platform_staff_list", "public.platform_staff_remove", "public.platform_staff_set_level", "public.platform_staff_whoami", "public.platform_support_companies", "public.platform_support_enter", "public.platform_support_leave", "public.staff_invite_peek", "public.support_access_end", "public.support_access_grant", "public.support_access_status", "public.support_actor_names", "private.is_real_owner", "public.support_change_request", "public.support_change_requests", "public.support_change_claim", "public.support_change_finish", "public.support_change_decline", "public.support_change_withdraw", "public.delivery_proof_issue", "private.require_delivery_proof", "private.invoice_sent_guard", "private.quote_email_sent_guard", "private.accounting_sent_guard", "private.invoice_payment_from_ticket_guard", "private.handoff_issued_invoice", "private.customer_ticket_rows", "private.customer_payment_unapplied", "public.customer_ticket_balances", "private.apply_customer_payment", "public.customer_payment_record", "public.customer_payment_apply", "public.customer_payment_void", "public.demo_ticket_payment_samples", "public.order_document_begin", "public.order_document_path", "public.order_document_remove", "public.portal_invoices", "public.portal_invoice", "private.portal_invoices_on", "private.invoice_paid_cents", "public.invoice_create_combined", "public.demo_combined_invoice_sample", "private.invoice_orders_on_insert", "private.invoice_orders_on_void", "public.my_shift_offer_audiences",
  // Platform console (PC1, 20261120020100 to 20261120020700): Admin only, or Admin and Support (private.require_platform_staff); reads only except the lead demo date and the support request update (both audited).
  "public.platform_lead_demo_date", "public.platform_lead_pipeline", "public.platform_company_health", "public.platform_company_timeline", "public.platform_company_usage", "public.platform_support_inbox", "public.platform_support_request", "public.platform_support_request_update", "public.platform_my_support_work", "public.platform_search", "public.platform_audit_search", "public.platform_audit_facets", "public.platform_security_overview", "public.set_my_accessibility", "public.record_credit_override", "public.demo_credit_hold_sample",
  // Platform console PC2 (20261120022300, 20261120022400): inviting a company's first owner is Admin only with a fresh
  // password and code; the invitation page reads or accepts only with the unguessable token, as the invited email with a
  // verified authenticator app; revenue by month is Admin only and read only.
  "private.company_has_owner", "private.owner_invite_blocked", "public.platform_owner_invite", "public.platform_owner_invite_withdraw", "public.platform_owner_invites",
  "public.owner_invite_peek", "public.owner_invite_accept", "private.agreed_monthly_on", "public.platform_revenue_by_month",
  // Security review 2026-11-16: whether a company ever had an owner (owner_invite_blocked); recording that the server
  // emailed an owner or team invitation to the invited address itself (service role only, once, within minutes).
  "private.company_had_owner", "public.owner_invite_mark_emailed", "public.platform_staff_invite_mark_emailed",
  // Driver proof of delivery (MK2, 20261120020800): private.portal_driver (driver.portal and the person's own linked
  // driver record); only their own active assignment, a delivery stop of its order, kind fixed; lists only their own.
  "public.driver_pod_begin", "public.driver_stop_proofs",
  // Demo ticket photo samples (UX13, 20261120020900): the owner of a demo company only (private.demo_owner_company).
  "public.demo_ticket_photo_targets", "public.demo_ticket_photo_begin", "public.demo_ticket_photo_attach",
  // Hauler settlements (20261120005700): payroll.manage for every change; totals recomputed in the database.
  "private.hauler_settlement_total", "private.hauler_settlement_draft", "public.hauler_set_commission", "public.hauler_settlement_create", "public.hauler_settlement_deduct", "public.hauler_settlement_remove_deduction", "public.hauler_settlement_set_status",
  // Fuel and IFTA (20261120005800): fleet.edit, or a driver for a truck they drove that day; demo sample for demo owners.
  "private.fuel_writer", "public.fuel_my_trucks", "public.fuel_record_purchase", "public.fuel_record_trip_sheet", "public.fuel_void", "public.demo_fuel_samples",
  // Pay statements (20261120005900): read-only; payroll.manage for any driver, a driver only their own approved periods.
  "private.pay_statement", "public.payroll_statement", "public.my_pay_statements", "public.my_pay_statement",
  // Inspections (20261120006000): fuel_writer rules; defects open work orders, safety ones restrict the truck.
  "public.inspection_submit", "public.inspection_my_trucks", "public.inspection_missing_today", "public.demo_inspection_samples",
  // Accountant access (20261120006300): owner-only grants, time limit in current_company_id, payroll only when invited.
  "private.require_owner", "private.end_of_company_day", "public.accountant_grant", "public.accountant_set_access", "public.accountant_list",
  "public.accountant_record_visit", "public.accountant_me", "private.accountant_payroll_allowed", "public.accountant_payroll_periods", "public.accountant_pay_statement",
  // End-of-day summary (20261120004200): figures are counts only; my_daily_summary needs dispatch or settings access;
  // daily_summary_due and daily_summary_record are service role only (the scheduled job, every company by design).
  "private.daily_summary", "public.my_daily_summary", "public.daily_summary_due", "public.daily_summary_record",
  // Hired trucks (20261120003700): add-on switch, haulers, documents, offers; a hired truck is assigned only via an offer.
  "private.guard_hired_assignment", "private.hauler_document_problems", "private.hired_trucks_on", "private.my_driver_id",
  "private.driver_person_insert", "private.driver_person_update", // every driver in People (20261120010000): acts on new.company_id only
  "private.require_hired_trucks", "public.hauler_add_driver", "public.hauler_add_truck", "public.hauler_offer_confirm",
  "public.hauler_offer_respond", "public.hauler_offer_send", "public.hauler_offer_withdraw", "public.hauler_record_document",
  "public.hauler_save", "public.hired_trucks_enabled", "public.my_hauler_offers", "public.platform_hired_trucks_entitlement", "public.platform_hired_trucks_set",
  "public.demo_speed_history", "private.demo_timing_allowed",
  "public.demo_sample_timeline", // demo sample times (20261120013000): demo_owner_company() only, times of demo rows only
  // Communications hardening (20261108000100): legal-hold lookup is internal; housekeeping_all and the expired-file
  // functions are service role only (no company argument; they act on every company by design, from the scheduler);
  // seed_demo_samples needs require_company(), comms.admin and a demo company.
  "private.comm_legal_hold", "public.comm_housekeeping_all", "public.comm_expired_attachment_files",
  "public.comm_mark_attachment_files_removed", "public.comm_seed_demo_samples",
  // Prospect demo tenants (20261106000100): create needs the platform role; add_owner is service role only and
  // accepts only an active prospect demo company and an existing login.
  "public.platform_prospect_demo_create", "public.platform_prospect_demo_add_owner", "public.platform_prospect_demo_retire",
  // Communications attachments (20261105000400): reserve/confirm/discard/send need require_company(), comms.message,
  // current membership and the caller's own upload; readability follows the message's visibility; storage policies
  // only allow the reserved path; abandoned_comm_attachments is service role only.
  "private.can_read_comm_attachment", "private.can_upload_comm_attachment", "private.comm_attachment_readable",
  "public.abandoned_comm_attachments", "public.comm_begin_attachment", "public.comm_confirm_attachment",
  "public.comm_discard_attachment", "public.comm_send_files",
  // Communications (20261105000100): every public function uses require_company() and a comms.* permission or
  // active membership of the conversation; coworkers are checked with comm_require_coworker; history before a
  // member's history_from is never returned; admin search needs comms.admin and a reason and is audited.
  // Private helpers take a company id only from server-side callers (not executable by app users).
  "private.comm_active_member", "private.comm_add_member", "private.comm_apply_retention", "private.comm_can_manage",
  "private.comm_ever_member", "private.comm_in_quiet_hours", "private.comm_message_visible", "private.comm_my_department",
  "private.comm_notify", "private.comm_presence", "private.comm_require_coworker", "private.comm_settings_of",
  "private.comm_user_name", "private.comm_work_status",
  "public.comm_add_members", "public.comm_admin_search", "public.comm_announcement_receipt", "public.comm_create_channel",
  "public.comm_create_group", "public.comm_delete_message", "public.comm_directory", "public.comm_edit_announcement",
  "public.comm_edit_message", "public.comm_inbox", "public.comm_mark_notifications_read", "public.comm_mark_read",
  "public.comm_mute", "public.comm_open_direct", "public.comm_pin_message", "public.comm_publish_announcement",
  "public.comm_receipts", "public.comm_release_deferred", "public.comm_remove_member", "public.comm_save_preferences",
  "public.comm_save_settings", "public.comm_search", "public.comm_send", "public.comm_set_member_role",
  "public.comm_set_presence", "public.comm_set_title", "public.comm_withdraw_announcement",
  // Operational workspaces (20261105000200): comms.operations; scopes resolve orders and loads of require_company()
  // only (another company's ids are "not found"); dispatch triggers sync inside the same company.
  "private.comm_archive_finished", "private.comm_on_dispatch_change", "private.comm_scope_drivers", "private.comm_scope_from",
  "private.comm_scope_loads", "private.comm_sync_operation", "private.comm_sync_safely", "private.comm_workspaces_for_load",
  "public.comm_create_operation", "public.comm_housekeeping", "public.comm_operation_close", "public.comm_operation_preview",
  "public.comm_operation_reopen", "public.comm_operation_resync", "public.comm_operation_update_scope",
  // Operational alerts (20261105000300): actions need require_company() plus responsible recipiency (acknowledge) or
  // comms.alerts / comms.admin; recipients are always members of the alert's company; source triggers are internal.
  "private.alert_is_recipient", "private.alert_outstanding", "private.alert_policy", "private.alert_users_with",
  "private.alerts_from_announcement_receipts", "private.alerts_from_announcements", "private.alerts_from_assignments",
  // Driver schedule notices (20261114000500): triggers; recipients are the load's own drivers in the same company.
  "private.alerts_from_new_assignments", "private.alerts_from_load_changes", "public.verify_site_directions", "public.platform_launchpad", "public.platform_company", "public.platform_company_directory", "public.platform_record_demo_refresh", "public.payroll_settings_save", "public.payroll_rule_draft", "public.payroll_rule_activate", "public.payroll_rule_end", "public.payroll_period_create", "public.payroll_period_work", "public.payroll_record_entries", "public.payroll_entry_set", "public.payroll_adjust", "public.payroll_period_approve", "public.payroll_export_record", "public.payroll_export_outcome",
  // Platform customer lifecycle (20261118000300): platform admins only (private.require_platform_admin); the cron entry is service_role only.
  "private.company_today", "private.lifecycle_activate_due", "private.lifecycle_for_update", "private.lifecycle_json", "public.lifecycle_activate_due_cron", "public.platform_attention_ack", "public.platform_console", "public.platform_lifecycle", "public.platform_lifecycle_cancel", "public.platform_lifecycle_fee", "public.platform_lifecycle_go_live_now", "public.platform_lifecycle_go_live_on", "public.platform_lifecycle_terms", "public.platform_plan_version_create", "public.platform_plans", "public.platform_outreach_list", "public.platform_outreach_get", "public.platform_outreach_import", "public.platform_outreach_record", "public.platform_outreach_update", "public.platform_outreach_convert", "public.platform_outreach_settings", "public.platform_outreach_settings_save", "public.outreach_unsubscribe",
  // Sample-data removal releases open payroll entries of sample tickets (20261118000400); only under tlt.sample_purge.
  "private.payroll_release_sample_ticket",
  // Customer portal (20261120000700): a portal account is not a membership. Customer functions derive company and
  // customer from auth.uid() via private.portal_me (active account, portal entitled + enabled) and re-check every record
  // id against that customer; staff functions require the caller's company and a permission; invitation, public card,
  // public help and tracking take only an unguessable token or a slug and return nothing unless the company publishes it.
  "private.portal_company_card", "private.portal_entitled", "private.portal_feature", "private.portal_help_company", "private.portal_log",
  "private.portal_me", "private.portal_open", "private.portal_unit", "private.portal_order_summary", "private.portal_rate", "private.portal_require_feature",
  "public.platform_portal_entitlement", "public.platform_portal_set_entitlement", "public.portal_accept", "public.portal_admin_state",
  "public.portal_context", "public.portal_help", "public.portal_help_save", "public.portal_help_vote", "public.portal_invite",
  "public.portal_invite_peek", "public.portal_my_accounts", "public.portal_order", "public.portal_orders", "public.portal_public",
  "public.portal_quote", "public.portal_quote_request_update", "public.portal_quote_respond", "public.portal_quote_response_handle",
  "public.portal_quotes", "public.portal_request_quote", "public.portal_revoke", "public.portal_save_settings", "public.portal_staff_reply",
  "public.portal_support_create", "public.portal_support_list", "public.portal_support_reply", "public.portal_support_thread",
  "public.portal_ticket", "public.portal_tickets", "public.portal_track", "public.portal_tracking_create", "public.portal_tracking_revoke",
  // Testing Lab (20261120000800): platform admins only (private.require_platform_admin); portal previews only for demo
  // companies, one customer, one hour; preview state answers only about the caller's own preview.
  "private.portal_preview_account", "public.platform_portal_preview_start", "public.platform_portal_preview_stop", "public.portal_preview_state",
  "public.platform_testing_checks", "public.platform_testing_record", "public.platform_testing_demo",
  // Two-step verification (20261120000900): about the caller only (auth.uid()); recovery codes hashed and rate
  // limited; the company policy needs settings.manage and an aal2 session; the platform switch is read-only here.
  "private.security_log", "private.platform_mfa_enforced", "public.mfa_policy", "public.set_company_mfa_policy",
  // Money access always needs two-step verification (20261120018000): about the caller only (auth.uid()), not callable
  // by app users. QuickBooks (20261120018100): refusal during a support visit, a business name for the caller's own
  // company's history line, and the disconnect history line (only for a person working in that company).
  "private.money_mfa_required", "private.forbid_accounting_during_support_visit", "private.accounting_business_label",
  "private.accounting_connection_removed",
  // Recovery codes required for money access, and no QuickBooks sends during a visit (owner 2026-11-10): the caller's
  // own confirmation only (aal2, codes must exist); the send refusal reads only the visit's company.
  "public.mfa_recovery_confirm", "private.mfa_recovery_ready", "private.forbid_accounting_send_during_support_visit",
  "public.mfa_recovery_generate", "public.mfa_recovery_redeem", "public.mfa_record_event", "public.my_security_events",
  // Who has set up two-step verification (20261120019900, SEC4b): users.manage in the caller's own company
  // (require_company); per member only money access here, a verified factor yes/no and recovery codes confirmed yes/no.
  "public.company_mfa_status",
  // Sample driver reports (20261120020000, DP1): the demo owner's own demo company only (demo_owner_company), once.
  "public.demo_field_report_samples",
  // Guided onboarding (20261120001000): company side needs settings.manage in the task's own company (current
  // company); Taviron side needs require_platform_admin (aal2); generation reads only the target company; documents
  // at database-chosen paths; demo samples is_demo only.
  "private.onboarding_staff", "private.onboarding_customer", "private.onboarding_unmet", "private.onboarding_notify",
  "private.onboarding_json", "private.onboarding_summary", "private.onboarding_generate", "private.onboarding_change",
  "private.can_upload_onboarding_document", "private.can_read_onboarding_document",
  "public.onboarding_state", "public.onboarding_set_status", "public.onboarding_comment", "public.onboarding_assign",
  "public.platform_onboarding_generate", "public.platform_onboarding", "public.platform_onboarding_overview",
  "public.platform_onboarding_set_status", "public.platform_onboarding_comment", "public.platform_onboarding_remind",
  "public.platform_onboarding_import_staged", "public.onboarding_document_path", "public.onboarding_begin_document",
  "public.onboarding_confirm_document", "public.onboarding_demo_samples",
  // Security hardening (20261120001100): the caller's own company before the two-step check, the caller's own
  // factors, and the per-account duplicate guard on portal requests.
  "private.current_company_id_any", "private.mfa_enrolled", "private.portal_request_dedupe",
  // Account provisioning (20261120001200): username sign-ins for employees and portal contacts, setup state as a
  // password-hash fingerprint, permission and company checks, audit without secrets.
  "private.password_fingerprint", "private.provision_staff", "private.account_audit", "private.account_issue_allowed", "private.setup_pending",
  "public.account_username_available", "public.account_provision_begin", "public.account_provision_attach", "public.account_setup_check",
  "public.account_setup_issue", "public.account_delivery_record", "public.my_account_setup", "public.account_setup_complete",
  "public.company_account_states", "public.account_events", "public.account_block_allowed", "public.account_access_record",
  "public.portal_create_login", "public.portal_reactivate", "public.account_employee_created",
  // Reference numbers (20261120001300): is a reference already used by the company (never reissue).
  "private.reference_in_use",
  // Onboarding kit (20261120001500): forms, versions, go-live acceptance rules, sign-offs and the activation gate.
  "private.go_live_blockers", "private.go_live_accepted", "private.go_live_gated", "private.onboarding_kit_json",
  "private.onboarding_form_save", "private.onboarding_signoff", "public.onboarding_kit", "public.onboarding_form_save",
  "public.onboarding_go_live_sign", "public.platform_onboarding_kit", "public.platform_onboarding_form_save",
  "public.platform_onboarding_go_live_sign",
  // Company CRM (20261119000100): membership check for owners/assignees; opportunity rules and history; prospect → customer.
  "public.command_center_urgent_by_kind", "public.command_center_overview", "private.is_company_member",
  // Dispatch bases (20261120000100): plan limit, rules, default base on insert, default base for new companies.
  "private.base_limit", "private.dispatch_base_rules", "public.set_default_dispatch_base", "private.default_base", "private.company_default_base", "private.my_bases", "private.base_unrestricted", "public.set_person_bases", "public.set_order_base", "public.dispatch_base_allowance", "public.platform_demo_set_plan", "public.platform_help_overview", "public.platform_company_classify", "public.platform_company_archive", "public.platform_company_restore", "public.platform_company_delete_preview", "public.platform_company_delete", "private.company_record_counts", "private.company_delete_enabled", "private.crm_opportunity_rules", "private.crm_opportunity_after", "private.crm_customer_on_order",
  "private.alerts_from_field_reports", "private.alerts_from_time_off", "private.alerts_from_work_orders",
  "private.comm_document_alerts", "private.comm_escalate_due", "private.comm_operation_can_archive",
  "private.comm_raise_alert", "private.comm_resolve_alert",
  "public.comm_alert_acknowledge", "public.comm_alert_counts", "public.comm_alert_reassign", "public.comm_alert_resolve",
  "public.comm_alert_set_priority", "public.comm_save_alert_setting",
  // Time off (20261104000100): own-employee check for RLS; conflict helpers are internal; save/decide/cancel check
  // the caller's company, own record or time_off.approve, and never let anyone decide their own request;
  // dispatch_time_off needs dispatch.view and returns no category or reason.
  "private.is_own_employee", "private.driver_time_off_conflict", "private.time_off_assignment_conflicts",
  "public.time_off_save", "public.time_off_decide", "public.time_off_cancel", "public.time_off_set_chain", "public.dispatch_time_off",
  // PTO balances (20261112000100): bank_save and adjust need time_off.balances in the caller's company; balances
  // returns the caller's own, or another employee's only with time_off.balances; overview needs time_off.balances.
  "public.pto_bank_save", "public.pto_adjust", "public.pto_balances", "public.pto_balance_overview",
  // PTO accruals (20261112000300): policy_save/end, record_hours and run_accruals need time_off.balances and act only
  // on the caller's company.
  "public.pto_policy_save", "public.pto_policy_end", "public.pto_record_hours", "public.pto_run_accruals",
  // Vehicle document policy (20261112000200): document_rule and expired_vehicle_documents are internal (not executable
  // by API roles) and called with the caller's company by eligibility checks; verify needs fleet.edit, set_document_rule
  // settings.manage, dispatch_document_issues dispatch.view (no document details), document_rules the caller's company.
  "private.document_rule", "private.expired_vehicle_documents", "public.verify_vehicle_document", "public.set_document_rule",
  "public.document_rules", "public.dispatch_document_issues",
  // Dispatch maintenance (20261103000100): shop schedule needs dispatch.view, caller's company only, no costs.
  "public.dispatch_shop_schedule",
  // Fleet management (20261102000100): assignment history trigger (internal, not executable by app users);
  // assign_truck_driver needs fleet.assign and checks truck and driver against require_company().
  "private.record_truck_assignment", "public.assign_truck_driver",
  // Maintenance (20261101000100): every public function uses require_company() and a maintenance.* permission;
  // truck restriction/release helpers are internal (not executable by app users); driver notices read only the
  // caller's own driver record; the sequence trigger only inserts the new company's own row.
  "private.add_work_order_sequence", "private.wo_restrict_truck", "private.wo_release_truck",
  "public.record_truck_reading", "public.maintenance_save_schedule", "public.maintenance_create_work_order",
  "public.maintenance_update_work_order", "public.maintenance_set_status", "public.maintenance_start_inspection",
  "public.maintenance_record_clearance", "public.maintenance_generate_due", "public.driver_maintenance_notices",
  "public.maintenance_pm_status", "public.maintenance_assignee_options",
  // Profile self-service (20261030000100): own row only; photos only within the caller's current company.
  "public.my_profile", "public.update_my_profile", "public.set_my_photo", "public.profile_photo", "public.profile_photo_versions",
  // Employees (20261031000100): compensation audit without amounts; primary truck needs fleet.assign, same company.
  "private.audit_compensation_change", "public.set_driver_primary_truck",
  "private.assign_customer_number", "private.audit_row_change", "private.business_timezone", "private.business_today",
  "private.create_company", "private.current_app_role", "private.current_company_id", "private.handle_new_auth_user",
  "private.has_permission", "private.is_company_member", "private.issue_current_version", "private.log_event",
  "private.next_document_number", "private.purge_sample_quote_orders", "private.recompute_quote_totals",
  "private.record_status_change", "private.require_company", "private.require_permission", "private.resolve_price",
  "private.stamp_updated_by", "private.apply_order_details", "private.customer_bill_to", "private.recompute_order_totals",
  "public.add_company_member", "public.convert_quote_to_order", "public.effective_prices", "public.issue_quote_version",
  "public.mark_quote_sent", "public.my_access", "public.record_quote_delivery", "public.remove_sample_data",
  "public.revise_quote", "public.sample_data_counts", "public.save_quote_draft", "public.set_quote_status",
  "public.set_role_permission", "public.set_user_access", "public.user_directory",
  "public.save_order_draft", "public.update_order_details", "public.update_order_schedule", "public.set_order_status",
  // orders.create (20261120009900): called only from save_order_draft / set_order_status; require_company(), the
  // person's own draft (created_by = auth.uid()) and private.credit_holds of that company; no company id argument.
  "private.require_order_draft_save", "private.require_order_transition",
  // MD1 / SEC3 (20261120016000): called only from flag_order_urgent / save_order_stops and portal_support_open;
  // require_company() and created_by = auth.uid() (own order), private.portal_feature of the portal account's company
  // (from portal_me, never the caller) before the shared support_check_links; no company id from the client.
  "private.require_own_order_change", "private.portal_support_check_links",
  // Financial review M1 (20261120016100): order_price_check_after_save only from save_order_draft, require_prices_checked
  // only from hand_off_orders / invoice_create(_combined), both scoped by require_company(); order_confirm_price needs
  // pricing.edit, pricing.override or billing.manage, refuses support visits, require_company(); demo_price_check_sample
  // demo_owner_company() only. L1 (20261120016200): customer_money_terms needs billing.view, require_company().
  "private.order_price_check_after_save", "private.require_prices_checked", "public.order_confirm_price",
  "public.demo_price_check_sample", "public.customer_money_terms",
  // SEC5 (20261120019800): fuel_purchase_amounts needs billing.view, require_company(), and only receipts the person
  // reads anyway (fleet.view / accounting.view, or a driver's own); no company id argument.
  "public.fuel_purchase_amounts",
  // SEC7 (20261120024700): sales_money_ok reads the caller's own permissions; the visible_* helpers return only rows with
  // company_id = current_company_id() and nothing without money access; order_totals / order_line_amounts /
  // quote_totals / quote_line_amounts need orders.view or quotes.view plus money access, require_company(), and the
  // order's base for base-limited people; sales_history needs orders.view (and the order's base) or quotes.view,
  // require_company(), billing entries only with billing.view, totals taken out without money access. No company id
  // argument anywhere.
  "private.sales_money_ok", "private.visible_order_totals", "private.visible_order_line_amounts", "private.visible_quote_totals",
  "public.order_totals", "public.order_line_amounts", "public.quote_totals", "public.quote_line_amounts", "public.sales_history",
  // INV1 (20261120024710): invoicing_choose_issuer / invoicing_save_details need billing.manage, require_company(), write
  // only the caller's company row; invoicing_demo_chosen only marks a demo company's own new row chosen.
  "public.invoicing_choose_issuer", "public.invoicing_save_details", "private.invoicing_demo_chosen",
  // TM1 (20261120024720): ticket_mistake_report / ticket_mistake_photo_begin go through portal_driver() (driver.portal,
  // the caller's own linked driver in require_company()) and only the driver's own tickets and reports;
  // ticket_mistake_photo_path needs tickets.view or the report's own driver, require_company(); ticket_mistake_resolve
  // needs tickets.review, require_company(); ticket_mistake_corrected touches only reports of the new revision's
  // company and ticket number.
  "public.ticket_mistake_report", "public.ticket_mistake_photo_begin", "public.ticket_mistake_photo_path",
  "public.ticket_mistake_resolve", "private.ticket_mistake_corrected", "public.demo_ticket_mistake_sample",
  "private.ticket_mistake_base_ok",
  // PT1 pit tickets (20261120025500): every public function starts with require_company() and tickets.review
  // (pit_ticket_for_entry also tickets.edit), reads and writes only that company's pit rows and tickets (no company id
  // argument; a pit must be one of its own active pickup locations), and the ticket of another dispatch base only as
  // "other base" (ticket_mistake_base_ok). pit_costs_ok (the FIN1 hook) only answers has_permission for the caller;
  // pit_unit_code reads the given company's units for the caller's own upload; pit_ticket_states, pit_ticket_brief,
  // pit_row_json, pit_person, pit_state_of and pit_row_for_change are private, called only with the caller's company.
  // 20261120025510 adds the pit kind to operational_exceptions_all (gated by tickets.review, the caller's company).
  // demo_pit_ticket_samples: demo_owner_company() (a real company is refused).
  "private.pit_costs_ok", "private.pit_unit_code", "private.pit_ticket_states", "private.pit_ticket_brief", "private.pit_row_json",
  "private.pit_person", "private.pit_row_for_change", "private.pit_state_of", "public.pit_ticket_locations", "public.pit_ticket_upload",
  "public.pit_ticket_list", "public.pit_ticket_differences", "public.pit_ticket_confirm", "public.pit_ticket_reject",
  "public.pit_ticket_not_ours", "public.pit_ticket_not_ours_undo", "public.pit_ticket_keep_difference", "public.pit_ticket_for_entry",
  "public.demo_pit_ticket_samples",
  // Opportunity values (owner 2026-11-18, 20261120024700): crm_opportunity_values needs customers.view and money access,
  // require_company(); crm_value_guard refuses a value change without money access.
  "public.crm_opportunity_values", "private.crm_value_guard",
  // BL1 (20261120024730): quote_accept needs quotes.status, the quote in require_company(), fills only an empty PO on
  // that quote's current revision, then set_quote_status.
  "public.quote_accept",
  // APP1 "Delete my account" (20261120024900): own account only (auth.uid(), no person or company argument). The refusal
  // checks a support visit, an active platform_admins row, working inside a demo company while also having an active
  // real company (a demo-only sign-in may delete itself, owner decision 15; role previews are refused by the app
  // server), a portal account and only-owner real companies; delete_my_account locks the owner memberships, re-checks,
  // needs DELETE, THIS session's own fresh proof (private.account_session_fresh, not definer and not granted: the
  // token's amr within 5 minutes, the password or totp for an account with a password; never last_sign_in_at,
  // security review L1) and aal2 with an authenticator, and writes only the caller's rows (memberships; in real
  // companies only: the caller's own driver records set inactive, own notifications, settings, presence and pending
  // invitations, and the phone and email values of audit events about the caller's own profile set to "erased";
  // nothing else in a demo) plus one audit event and owner notices per real company of the caller's memberships (the
  // notice counts that company's own upcoming loads still assigned to the caller's driver record, private.business_today
  // of that company; nothing reassigned) and one platform log line per demo membership. finish only reads auth.users for the caller. The guard refuses access
  // for a deleted account; account_unblock_allowed gains that refusal. account_history_erasure_ok (called by the
  // append-only trigger) only answers whether an audit_events update is exactly that erasure of a deleted account's
  // own profile events during its deletion (tlt.account_erasure); it changes nothing.
  "public.my_account_deletion", "public.delete_my_account", "public.my_account_deletion_finish",
  "private.account_deletion_refusal", "private.account_only_owner_of", "private.forbid_deleted_account_access",
  "private.account_history_erasure_ok",
  // EX1 (20261120024500): the data download. Every function starts with private.data_export_company(): require_company(),
  // an active owner membership there, aal2, billing.view, never a support visit; rows only where company_id = that
  // company, tables only from the fixed list (private.data_export_tables); no company id argument.
  "public.data_export_record", "public.data_export_summary", "public.data_export_rows", "public.data_export_files",
  // DP2 (20261120024510): finds duplicate sample rows only; demo_owner_company() (refused for a real company); reads
  // only that company's customers, sites and people; changes nothing.
  "public.demo_duplicate_samples",
  "private.qualification_check", "private.member_summary", "public.set_equipment_service_status", "public.check_assignment_eligibility",
  "private.assignment_eligibility", "private.local_time_label", "private.resource_conflict", "private.check_assignment",
  "private.assignment_label", "private.release_order_assignments",
  "public.save_order_load", "public.cancel_order_load", "public.assign_load", "public.cancel_assignment",
  "private.prepare_ticket", "public.submit_delivery_ticket", "public.correct_delivery_ticket", "public.review_delivery_ticket",
  "private.add_billing_sequence", "public.acknowledge_billing_exceptions", "public.hand_off_orders",
  "public.revert_billing_handoff", "public.record_billing_export",
  "private.operational_exceptions", "private.operational_exceptions_all", "private.base_write_guard_stmt", "private.row_outside_bases", "private.require_command_center", "private.demo_person_name", "public.command_center_summary",
  "public.command_center_exceptions", "public.exception_assignee_options", "public.assign_exception", "public.unassign_exception",
  "private.create_ticket", "private.portal_driver", "private.driver_assignments", "public.driver_portal_home",
  "public.driver_assignment_form", "public.driver_submit_ticket", "public.driver_submit_field_report", "public.review_field_report",
  "private.can_upload_ticket_photo", "private.can_read_ticket_photo", "public.driver_begin_ticket_photo", "public.driver_confirm_ticket_photo",
  "public.abandoned_ticket_photos", "public.mark_ticket_photos_discarded",
  "private.early_access_code_state", "private.access_rate_limited", "private.provision_company",
  "public.early_access_check", "public.early_access_reserve", "public.early_access_request", "public.early_access_create_code",
  "public.early_access_list_codes", "public.early_access_revoke_code", "public.my_onboarding",
  "public.complete_company_onboarding", "public.create_company_with_access_code", "public.my_companies",
  "public.switch_company", "public.add_existing_member",
  // N10: onboarding with a time zone (second overloads), urgent orders, personal Command Center state.
  "public.complete_company_onboarding", "public.create_company_with_access_code",
  "public.flag_order_urgent", "public.update_order_urgency", "private.urgency_event", "private.close_urgency_with_order",
  "public.save_my_preference", "public.hide_exception", "public.unhide_exception", "public.dismiss_demo_welcome", "public.dismiss_getting_started",
  // AI usage ledger (docs/AI.md §6).
  "public.record_ai_usage", "public.ai_usage_summary", "public.ai_usage_limits", "public.ai_reserve_call", "public.demo_auto_refresh_claim", "public.demo_refresh_begin", "public.demo_refresh_end", "public.schedule_range", "public.my_schedule_range", "public.billing_entity_save", "public.billing_entity_rules_save", "private.billing_entity_for", "private.billing_handoff_stamp_entities", "public.accounting_save_connection", "private.accounting_connection", "public.accounting_set_status", "public.accounting_set_item", "public.accounting_disconnect", "public.accounting_link_customer", "public.accounting_begin_send", "public.accounting_finish_send", "public.schedule_set_pattern", "public.schedule_end_pattern", "public.schedule_set_day", "public.schedule_clear_day", "public.assign_load_off_shift", "private.can_see_schedule", "private.shift_on", "private.schedule_employee", "private.driver_shift_problem", "private.dispatch_shift_check", "private.dispatch_shift_record", "public.maintenance_add_mechanic", "public.maintenance_save_triage", "public.maintenance_decide_triage", "public.maintenance_save_shop", "public.maintenance_set_skills", "public.maintenance_set_estimate", "public.maintenance_capacity", "public.maintenance_remove_mechanic", "public.maintenance_set_my_status", "public.maintenance_start_timer", "public.maintenance_stop_timer", "public.maintenance_add_time", "public.maintenance_void_time", "public.maintenance_add_task", "public.maintenance_set_task", "private.wo_for_crew", "private.can_be_mechanic", "private.wo_person_name", "private.wo_sync_labor", "private.wo_sync_lead", "private.wo_no_running_timer", "public.demo_auto_refresh_finish", "private.demo_owner_company", "private.ai_usage_totals",
  // N11: office scans of paper tickets.
  "public.begin_ticket_scan", "public.attach_ticket_scan",
  // N12: early-access site gate (service role only).
  "public.site_access_revoke_grants", "public.site_access_redeem", "public.site_access_validate",
  // Shared early-access password (service role only).
  "public.site_access_enter_shared", "public.site_access_revoke_grant",
  // N13: platform owner (every function checks private.require_platform_admin, or is service-role only), leads, demo, imports.
  "private.is_platform_admin", "private.require_platform_admin", "private.platform_log",
  "public.platform_whoami", "public.platform_admin_grant", "public.platform_admin_revoke", "public.platform_admin_list",
  "public.platform_team", "public.platform_audit_recent", "public.lead_submit", "public.lead_record_email", "public.platform_leads", "public.platform_lead",
  "public.platform_lead_update", "public.platform_lead_note", "public.platform_overview", "public.platform_demo_start",
  "public.platform_demo_enter", "public.platform_companies", "public.platform_create_company", "public.platform_import_stage",
  "public.platform_import_batches", "public.platform_import_batch", "public.platform_import_decide", "public.platform_import_discard",
  "public.platform_import_approve", "public.platform_import_revert",
  // N15: capacity check in assign_load, quote acceptance creates its order, Smart Dispatch rejections.
  "private.load_capacity_problem", "private.create_order_from_quote", "private.quote_accepted_create_order",
  "public.reject_dispatch_recommendation", "public.reconsider_dispatch_recommendations",
  // 20261120011000-011200: a driver's undo of their own stop tap (stop_time_writer: own load in the current company), a
  // driver's report photo (portal_driver: own report), an invoice marked sent by hand (invoice_for_change: billing.manage).
  "public.load_stop_undo", "public.field_report_photo_begin", "public.invoice_mark_sent",
  // 20261120012200-012600 (shop): readings fed from inspections, trip sheets, fuel entries and work orders (trigger
  // only; the company is the source row's own, never the caller's); parts on order (private.wo_for_crew /
  // part_wait_for_change: maintenance.manage, the caller's company); the annual inspection certificate
  // (maintenance.manage, the caller's company); vendor warranties (maintenance.view); returning a part to stock
  // (private.part_for_change: maintenance.manage, the caller's company). Demo samples: demo owner only.
  "private.feed_truck_reading", "private.reading_from_record", "private.part_wait_for_change", "public.part_wait_add",
  "public.part_wait_update", "public.part_wait_receive", "public.part_wait_cancel", "public.part_waits",
  "public.demo_part_wait_samples", "public.maintenance_record_inspection", "public.vendor_warranties", "public.part_return",
  "public.demo_outside_repair_samples",
  // 20261120015000-015500 (MD1, SEC3): the first recorded time marks its own job started (trigger only; the time
  // entry's company); a reading set aside (maintenance.manage or fleet.edit, the caller's company, base guard on the
  // row); the shared service-status step (private: called after each caller's own permission check, with the caller's
  // company); units whose shop work is done (fleet.view, the caller's company and bases) and putting one back in
  // service (fleet.service, fleet.edit or maintenance.manage, the caller's company); the work order base check
  // (private.my_bases of the caller). Demo samples: demo owner only.
  "private.wo_mark_started_by_time", "public.truck_reading_set_aside", "private.apply_service_status",
  "public.units_back_from_shop", "public.return_unit_after_shop", "private.wo_base_check", "public.demo_shop_decision_samples",
  // 20261120015700: the office's to-do for a certificate the shop recorded (trigger only; the document's own company;
  // recipients are that company's fleet.edit people, as for the expiring-document alerts).
  "private.raise_certificate_check", "private.certificate_check_alert",
  // 20261120022000: Ask Taviron opt-in. The company's choice (settings.manage of the caller's own company, never during a
  // support visit) and the caller's own first-use notice (members of the current company only).
  "public.set_ai_assistant_allowed", "public.acknowledge_ai_notice",
  // 20261120022100: truck-day slots with their own start times (dispatch.edit, the caller's own company's order; each
  // slot through save_order_load).
  "public.truck_day_slots",
  // 20261120022200: new Starter companies start with the essentials in the menu (trigger on the platform lifecycle only;
  // the lifecycle row's own company, created on or after 2026-11-14, not live, menu not yet set).
  "private.starter_default_hidden_areas",
  // Workflow modules (MOD1, 20261120023000).
  "public.set_company_modules", "public.platform_set_company_modules", "public.platform_company_modules",
  "private.module_on", "private.modules_log", "private.modules_preset_allowed",
  // Tickets without Dispatch (MOD1, 20261120023100).
  "public.submit_ticket_without_dispatch", "public.create_ticket_job", "private.prepare_ticket_without_dispatch",
  "private.refuse_assignment_on_ticket_load", "private.check_ticket_dispatch", "private.ticket_load_on_void", "private.ticket_load_follow",
  // 20261120024600-024630 (WK3): a stop added to an assigned load tells its driver (trigger only; the inserted stops'
  // own company and order, the drivers on that company's active assignments). Demo samples (realistic repair history,
  // a job scheduled before its part arrives): demo owner only.
  "private.alerts_from_new_stops", "public.demo_repair_history", "public.demo_part_arrival_sample",
  // Lock-screen notifications (APP1, 20261120024800): register/unregister act on auth.uid()'s own phones only (token
  // checked, refused for support visits and without an active membership; a moved token cancels the earlier person's
  // waiting pushes). The trigger reads the inserted notice's own company and person, never the caller's, and skips demo
  // companies. Claim, report and housekeeping are for the service role only (authenticated cannot execute them).
  "public.push_register_device", "public.push_unregister_device", "public.push_claim", "public.push_report", "public.push_housekeeping",
  "private.push_from_notification", "private.push_queue_deliveries", "private.push_release_holds", "private.push_time_label",
  // Costs, markup and profit (FIN1, 20261120025200 .. 20261120025420). costs_ok answers for the caller's own permission
  // only; require_costs_view / require_costs_manage return private.require_company() after costs.view (and costs.manage,
  // never during a support visit). The lookups (material_cost_at, markup_at, cost_line_check, order_rate_date,
  // fuel_price_at, truck_mpg_at, profit_load_rows) take a company id but are private, not granted, and called only with
  // require_company()'s company. Writers: costs.manage on the caller's company (materials, locations, customers and
  // trucks checked in that company); readers: costs.view (material_prices: quotes.edit / orders.create / orders.edit,
  // the price only; cost_warnings without costs.view: "price to be checked" only); demo samples: the demo owner only.
  "private.costs_ok", "private.require_costs_view", "private.require_costs_manage", "private.material_cost_at", "private.markup_at",
  "private.cost_line_check", "private.order_rate_date", "private.fuel_price_at", "private.truck_mpg_at", "private.profit_load_rows",
  "public.material_prices", "public.cost_warnings", "public.orders_below_markup", "public.set_material_cost", "public.remove_material_cost",
  "public.set_markup", "public.set_fuel_price", "public.set_truck_mpg", "public.fuel_cost_status", "public.profit_loads", "public.demo_cost_samples",
  // Owner walkthrough fixes (20261120027200): demo_material_samples is the demo owner only (demo_owner_company).
  "public.demo_material_samples",
  // Repeat an order and standing jobs (RO1, 20261120025100): require_company(); orders.create or orders.edit and Orders
  // switched on; the source order is read in the caller's company under the dispatch-base rule; every draft goes through
  // save_order_draft (its permission, credit hold, tax and price rules). prepare_standing_jobs acts on the caller's own
  // company only and does nothing during a support visit.
  "public.repeat_order", "public.save_standing_job", "public.prepare_standing_jobs",
  // Taviron billing (PAY1, 20261120025700 and 20261120025710; tests/db/taviron-billing.test.ts, billing-read-only.test.ts).
  // Owner functions take the company from require_billing_owner (current company, a real active owner membership with
  // taviron_billing.manage, never a support visit). platform_* check the Admin level (platform_billing_statuses: either
  // staff level, status words only). billing_service_* are service role only (the server after a Stripe call and the
  // signature-verified webhook; authenticated cannot execute them). company_billing_notice reads the current company.
  // The read-only guard's helpers read only the row's own company.
  "public.taviron_billing", "public.taviron_billing_accept_agreement", "public.taviron_billing_begin", "public.taviron_billing_confirm_upgrade",
  "public.platform_billing", "public.platform_billing_statuses", "public.platform_billing_mark_signed", "public.platform_billing_set_never_bill",
  "public.platform_billing_set_founding", "public.platform_billing_overview", "public.platform_billing_collected_by_month",
  "public.billing_service_context", "public.billing_service_company_for_customer", "public.billing_service_set_customer",
  "public.billing_service_event_begin", "public.billing_service_event_finish", "public.billing_service_onboarding_paid",
  "public.billing_service_onboarding_failed", "public.billing_service_sync_subscription", "public.billing_service_invoice_failed",
  "public.billing_service_invoice_paid", "public.billing_service_starts_due", "public.billing_service_store_coupon",
  "public.billing_service_upgrade_result", "public.billing_service_set_checkout", "public.company_billing_notice", "private.billing_mode_reset",
  "private.billing_exempt", "private.billing_start_on", "private.company_day_start", "private.billing_row", "private.billing_read_only",
  "private.billing_status", "private.billing_next_plan", "private.billing_json", "private.billing_company_log", "private.require_billing_owner",
  "private.require_billable", "private.billing_drives_for",
  // Closed days (CD1, 20261120026200; tests/db/closed-days.test.ts): require_company(); settings.manage to add or remove
  // (a base must be an active base of the caller's company); keep_closed_day and repeat_order_closed_day need
  // dispatch.closed_days and a reason, and find the order in the caller's company under the base rule; closed_day_affected
  // and closed_day_suggestions read the caller's company only. The triggers act on the row's own company.
  // demo_closed_day_sample: the demo owner only (demo_owner_company).
  "public.closed_days_add", "public.closed_day_remove", "public.closed_day_affected", "public.closed_day_suggestions",
  "public.keep_closed_day", "public.repeat_order_closed_day", "public.demo_closed_day_sample",
  "private.closed_day_load_check", "private.closed_day_order_check", "private.closed_day_assignment_check", "private.closed_day_booking_check",
  // Move to another day (20261120027100; tests/db/dispatch-walk-fixes.test.ts): move_order_to_day needs orders.schedule
  // and dispatch.edit, takes the company from require_company(), finds the order in that company under the base rule
  // (order_base_ok), and moves it through update_order_schedule and save_order_load (their own checks run again).
  "public.move_order_to_day",
  // Yard fuel tanks (FUEL3, 20261120026500; tests/db/yard-fuel.test.ts): every public function takes the company from
  // private.require_company() (require_costs_manage / require_costs_view for deliveries, prices, the threshold, Fuel to
  // check and decisions; never during a support visit for changes). Tanks, fills (office), corrections and voids need
  // fleet.edit; a driver's fill goes through private.fuel_writer (their own truck or a truck on their load that day) and
  // a replay with the same submission key returns the same fill; every tank, truck, driver, delivery, fill and reading
  // is looked up in the caller's company. yard_fuel_status: fleet.view or costs.view, the average cost only with
  // costs.view. The private helpers take a company id but are not granted and are called only with that company.
  // demo_yard_fuel_samples: the demo owner only (demo_owner_company).
  "private.yard_fuel_moment", "private.yard_tank_recost", "private.yard_fuel_check_rows", "private.yard_fuel_open_checks",
  "public.yard_fuel_tank_save", "public.yard_fuel_delivery_record", "public.yard_fuel_delivery_void", "public.yard_fuel_fill_record",
  "public.yard_fuel_fill_correct", "public.yard_fuel_fill_void", "public.yard_fuel_fill_photo_begin", "public.yard_fuel_fill_photo_path",
  "public.yard_fuel_delivery_photo_begin", "public.yard_fuel_delivery_photo_path", "public.yard_fuel_reading_record",
  "public.yard_fuel_reading_void", "public.yard_fuel_set_gap_threshold", "public.yard_fuel_review", "public.yard_fuel_status",
  "public.yard_fuel_to_check", "public.yard_fuel_checks_due", "public.demo_yard_fuel_samples",
  // Cash coming in (CASH1, 20261120026700; tests/db/cash-coming-in.test.ts): require_company(); billing.view to read the
  // drafts, billing.manage to change the schedule or "Don't remind" (a customer of the caller's company) and to send;
  // begin/finish need a signed-in person, refuse support visits to real companies, live/test sends in a demo and demo
  // sends elsewhere, and act on the caller's company's invoices only (finish: the caller's own sending row). The schedule
  // helper and the sent guard act on the row's own company; recipients come from the database, never the caller.
  "public.payment_reminder_save_schedule", "public.payment_reminder_set_customer", "public.payment_reminder_drafts",
  "public.payment_reminder_begin", "public.payment_reminder_finish", "private.payment_reminder_schedule", "private.payment_reminder_sent_guard",
  // demo_cash_sample_timing: the demo owner only (demo_owner_company); moves times only, on the cash sample orders.
  "public.demo_cash_sample_timing",
  // End-of-day close-out (EOD1, 20261120026600; tests/db/close-out.test.ts): close_out_scope takes the company from
  // require_company(), needs dispatch.edit or tickets.review and a base of the caller (my_bases); state, carry, close and
  // glance go through it (glance returns null without the permission). save_close_out_settings: settings.manage.
  // close_out_remind acts on the company it is given and is internal; close_out_remind_cron is service role only and
  // close_out_remind_check uses the caller's current company.
  "private.close_out_scope", "public.close_out_state", "public.close_out_carry", "public.close_out_close", "public.close_out_glance",
  "public.save_close_out_settings", "private.close_out_remind", "public.close_out_remind_cron", "public.close_out_remind_check",
  // Phone location (PHONE1, 20261120027500; tests/db/phone-location.test.ts): driver_location_set, driver_position_record
  // and driver_location_plan act on the caller's own driver record (portal_driver); load_stop_auto and its undo go through
  // stop_time_writer and refuse anyone but the load's own driver (the automatic time then through load_stop_mark_at);
  // the private helpers take the company from those callers; driver_positions_rollup is service role only.
  "public.driver_location_set", "public.load_stop_auto", "public.load_stop_auto_undo", "public.driver_position_record",
  "public.driver_positions_rollup", "public.driver_location_plan", "private.location_sharing", "private.load_areas", "private.location_window",
  "private.location_off_duty",
  // Bill what was delivered (BILL1, 20261120027300; tests/db/bill-delivered.test.ts): billing_charges takes the company
  // from require_company(), needs billing.view and a base of the caller (my_bases), and reads only that company's orders
  // through private.billing_line_charges (invoker, not callable by app users).
  "public.billing_charges",
  // Learned trip times (CYC1, 20261120027800; tests/db/trip-times.test.ts): trip_times, trip_estimates and trip_late_check
  // take the company from require_company() and need dispatch.view (reads limited to the caller's bases through
  // order_base_ok); trip_estimates reads only that company's orders. trip_time_save_settings: settings.manage.
  // demo_trip_time_samples: the demo owner only (demo_owner_company). The private helpers act on the company their
  // callers pass (never a caller's argument) and are not callable by app users; trip_late_check_all is service role only;
  // the stop-time trigger acts on the row's own company.
  "public.trip_times", "public.trip_estimates", "public.trip_late_check", "public.trip_late_check_all", "public.trip_time_save_settings",
  "public.demo_trip_time_samples", "private.trip_legs", "private.trip_part_samples", "private.trip_pairs", "private.trip_running",
  "private.trip_late_sweep", "private.trip_late_on_stop",
  // Scan a parts invoice (PINV1, 20261120027640; tests/db/parts-invoices.test.ts): submit takes the company from
  // require_company() and needs maintenance.manage (prices only with maintenance.costs outside a support visit), checks
  // parts, trucks (own fleet), work orders (open) and bases (my_bases) through the private helpers, which get the
  // company from it; confirm_prices needs maintenance.costs, refuses support visits and checks the base; photo_begin
  // needs maintenance.manage and the person who entered it (or a cost holder); photo_path only for maintenance.costs.
  // hold_reading is service role only (the scan route) and refuses a person who is not an active member of the company.
  // demo_parts_invoice_samples: the demo owner only (demo_owner_company).
  "public.parts_invoice_submit", "public.parts_invoice_confirm_prices", "public.parts_invoice_hold_reading",
  "public.parts_invoice_photo_begin", "public.parts_invoice_photo_path", "public.parts_invoice_photo_release", "public.demo_parts_invoice_samples",
  "private.parts_invoice_truck", "private.parts_invoice_work_order",
];

/**
 * Public functions that take a company id on purpose. switch_company only
 * accepts companies where the caller has an active membership (tested in
 * tests/db/onboarding.test.ts). The platform import functions are for the
 * platform team only (private.require_platform_admin; tested in
 * tests/db/platform.test.ts) and refuse demo and inactive companies.
 */
// platform_prospect_demo_add_owner (service role) and _retire (platform admins): refuse every company that is not an active prospect demo.
// daily_summary_record: service role only (the scheduled job records each company's outcome; authenticated cannot execute it).
const COMPANY_ID_ARGUMENT_REVIEWED = ["public.switch_company", "public.platform_set_company_modules", "public.platform_company_modules", "public.daily_summary_record", "public.platform_hired_trucks_set", "public.platform_hired_trucks_entitlement", "public.platform_import_stage", "public.platform_import_batches", "public.platform_prospect_demo_add_owner", "public.platform_prospect_demo_retire", "public.platform_record_demo_refresh", "public.platform_lifecycle", "public.platform_subscription_state", "public.platform_set_renewal", "public.platform_support_enter", "public.platform_lifecycle_terms", "public.platform_lifecycle_fee", "public.platform_lifecycle_go_live_on", "public.platform_lifecycle_go_live_now", "public.platform_lifecycle_cancel", "public.platform_demo_set_plan", "public.platform_company_classify", "public.platform_company_archive", "public.platform_company_restore", "public.platform_company_delete_preview", "public.platform_company_delete", "public.platform_portal_set_entitlement", "public.platform_portal_entitlement", "public.platform_portal_preview_start", "public.platform_testing_record", "public.platform_testing_demo", "public.platform_onboarding_generate", "public.platform_onboarding", "public.platform_onboarding_kit", "public.platform_onboarding_form_save", "public.platform_onboarding_go_live_sign", "public.delivery_proof_issue",
  // PC1: the company the staff member picked (health, usage, timeline) or filters by (audit log); staff levels checked in each.
  "public.platform_company_health", "public.platform_company_timeline", "public.platform_company_usage", "public.platform_audit_search",
  // PC2: the company the Admin invites a first owner for, or whose invitations they read (Admin level checked in each).
  "public.platform_owner_invite", "public.platform_owner_invites",
  // PAY1: the company an Admin manages billing for (Admin level checked in each), or, service role only, the company the
  // server resolved from the owner's own session or from the Stripe customer Taviron recorded.
  "public.platform_billing", "public.platform_billing_mark_signed", "public.platform_billing_set_never_bill", "public.platform_billing_set_founding",
  "public.billing_service_context", "public.billing_service_set_customer", "public.billing_service_event_finish", "public.billing_service_onboarding_paid",
  "public.billing_service_onboarding_failed", "public.billing_service_sync_subscription", "public.billing_service_invoice_failed",
  "public.billing_service_invoice_paid", "public.billing_service_store_coupon", "public.billing_service_upgrade_result", "public.billing_service_set_checkout",
  // MFA2: the company whose owner a Taviron Admin resets (Admin level checked in each; the owner must belong to it).
  "public.platform_mfa_reset_targets", "public.platform_mfa_reset_begin",
  // PINV1: service role only (the scan route holds the prices a reading found for the signed-in person's own company).
  "public.parts_invoice_hold_reading"]; // delivery_proof_issue: service role only (L2)

interface World {
  ids: Awaited<ReturnType<typeof sampleIds>>;
  B: string;
  tlOwner: string;
  tlOffice: string;
  bOwner: string;
  bOffice: string;
  tlQuote: { quote_id: string; version_id: string; edit_seq: number };
  tlAcceptedQuote: string;
  tlContactId: string;
  tlSiteId: string;
  bCustomerId: string;
}

/** Top Line data from the seed + one accepted Top Line quote; a second company with its own owner, office user and customer. */
async function world(s: Session): Promise<World> {
  const ids = await sampleIds(s);
  const B = await s.createCompany("Brookside Aggregates (test)");
  const tlOwner = await s.createUser("owner");
  const tlOffice = await s.createUser("office");
  const bOwner = await s.createUser("owner", { companyId: B });
  const bOffice = await s.createUser("office", { companyId: B });

  await s.asAdmin();
  const tlContactId = (await s.query<{ id: string }>("select id from customer_contacts where customer_id = $1 limit 1", [ids.contractCustomerId])).rows[0].id;
  const tlSiteId = (await s.query<{ id: string }>("select id from customer_sites where customer_id = $1 limit 1", [ids.contractCustomerId])).rows[0].id;

  await s.as(tlOwner);
  const line = { kind: "material", calc_method: "per_unit", material_id: ids.gravelId, description: "Gravel", unit_code: "ton", quantity: "10", unit_rate_cents: 900 };
  const tlQuote = await saveQuote(s, { customer_id: ids.contractCustomerId, lines: [line] });
  const accepted = await saveQuote(s, { customer_id: ids.contractCustomerId, lines: [line] });
  await s.query("select public.mark_quote_sent($1, $2, 'Handed over')", [accepted.quote_id, accepted.edit_seq]);
  await s.query("select public.set_quote_status($1, 'accepted', '')", [accepted.quote_id]);

  await s.as(bOwner);
  const bCustomerId = (await s.query<{ id: string }>("insert into public.customers (name) values ('Riverbend Builders (test)') returning id")).rows[0].id;

  return { ids, B, tlOwner, tlOffice, bOwner, bOffice, tlQuote, tlAcceptedQuote: accepted.quote_id, tlContactId, tlSiteId, bCustomerId };
}

describe("schema guards", () => {
  it("every public table has RLS and every business table has a non-null company_id", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      const noRls = await s.query("select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity");
      expect(noRls.rows).toEqual([]);
      const tables = await s.query<{ relname: string }>(
        "select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and relname not in ('companies', 'profiles', 'user_accessibility', 'push_devices', 'permissions', 'role_permission_defaults', 'alert_event_types') order by 1",
      );
      expect(tables.rows.map((r) => r.relname).sort()).toEqual([...TENANT_TABLES].sort());
      const nullable = await s.query(
        "select table_name from information_schema.columns where table_schema = 'public' and column_name = 'company_id' and is_nullable = 'YES' and table_name in (select relname from pg_class where relkind = 'r')",
      );
      expect(nullable.rows.map((r) => r.table_name)).toEqual(["audit_events"]);
    });
  });

  it("every elevated-privilege function is on the reviewed list, pins search_path, and none accepts a company id from the caller", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      const defs = await s.query<{ name: string; args: string; config: string[] | null }>(
        "select n.nspname || '.' || p.proname as name, pg_get_function_identity_arguments(p.oid) as args, p.proconfig as config from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private') and p.prosecdef order by 1",
      );
      expect(defs.rows.map((r) => r.name).sort()).toEqual([...REVIEWED_DEFINER_FUNCTIONS].sort());
      for (const d of defs.rows) {
        expect(d.config ?? [], d.name).toContain('search_path=""');
        if (d.name.startsWith("public.") && !COMPANY_ID_ARGUMENT_REVIEWED.includes(d.name)) {
          expect(d.args.replace(/p_company_name text/g, ""), d.name).not.toMatch(/company/);
        }
      }
    });
  });

  it("app roles cannot truncate, add triggers to or reference any public table, and signed-out requests hold no table rights", async () => {
    await withSession(async (s) => {
      await s.asAdmin();
      const granted = await s.query(
        `select c.relname, r.rolname, p.priv from pg_class c join pg_namespace n on n.oid = c.relnamespace
         cross join (values ('anon'), ('authenticated')) r(rolname) cross join (values ('TRUNCATE'), ('TRIGGER'), ('REFERENCES')) p(priv)
         where n.nspname = 'public' and c.relkind in ('r', 'v', 'm') and has_table_privilege(r.rolname, c.oid, p.priv)`,
      );
      expect(granted.rows).toEqual([]);
      // Signed-out requests have no table rights at all (no policy applies to anon; signed-out features use functions).
      const anon = await s.query(
        `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relkind in ('r', 'v', 'm')
           and (has_table_privilege('anon', c.oid, 'SELECT') or has_any_column_privilege('anon', c.oid, 'INSERT')
                or has_any_column_privilege('anon', c.oid, 'UPDATE') or has_table_privilege('anon', c.oid, 'DELETE'))`,
      );
      expect(anon.rows).toEqual([]);
      const defaults = await s.query(
        "select defaclacl::text as acl from pg_default_acl d join pg_namespace n on n.oid = d.defaclnamespace where n.nspname = 'public' and d.defaclobjtype = 'r'",
      );
      for (const d of defaults.rows) {
        expect(d.acl).not.toMatch(/authenticated=[a-zA-Z]*[Dxt]/);
        expect(d.acl).not.toMatch(/anon=[a-zA-Z]/);
      }
    });
  });

  it("app users cannot call internal functions", async () => {
    await withSession(async (s) => {
      const office = await s.createUser("office");
      await s.as(office);
      expect((await pgError(s.query("select private.create_company('X', 'x-co')"))).code).toBe("42501");
      expect((await pgError(s.query("select private.next_document_number($1, 'quote')", [TOP_LINE]))).code).toBe("42501");
      expect((await pgError(s.query("select private.resolve_price(null, null, null, null, current_date)"))).code).toBe("42501");
    });
  });
});

describe("reads are limited to the caller's company", () => {
  it("a second company sees none of Top Line's rows in any table or view, and vice versa", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      for (const [user, other] of [
        [w.bOwner, TOP_LINE],
        [w.tlOwner, w.B],
      ] as const) {
        await s.as(user);
        for (const t of TENANT_TABLES) {
          // Service-role-only tables (encrypted tokens): app users cannot read them at all.
          if (SERVICE_ONLY_TABLES.has(t)) {
            expect((await pgError(s.query(`select count(*) from public.${t}`))).code, `${t} readable by app users`).toBe("42501");
            continue;
          }
          const r = await s.query<{ n: number }>(`select count(*)::int as n from public.${t} where company_id = $1`, [other]);
          expect(r.rows[0].n, `${t} visible across companies`).toBe(0);
        }
        for (const v of ["quote_list", "order_list", "billing_order_status", "billing_load_status"]) {
          // Views have no company column: every customer they list must be one of the caller's own customers.
          const listed = new Set((await s.query<{ customer_id: string }>(`select customer_id from public.${v}`)).rows.map((r) => r.customer_id));
          const own = await s.query<{ n: number }>("select count(*)::int as n from public.customers where id = any($1)", [[...listed]]);
          expect(own.rows[0].n, `${v} lists another company's records`).toBe(listed.size);
        }
      }
      await s.as(w.bOwner);
      expect((await s.query("select * from public.quotes where id = $1", [w.tlQuote.quote_id])).rowCount).toBe(0);
      expect((await s.query("select id from public.customers where id = $1", [w.ids.customerId])).rowCount).toBe(0);
      expect((await s.query("select * from public.companies")).rows.map((r) => r.id)).toEqual([w.B]);
    });
  });

  it("each company sees its own data", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.bOwner);
      expect((await s.query("select id from public.customers")).rows.map((r) => r.id)).toEqual([w.bCustomerId]);
      await s.as(w.tlOffice);
      expect((await s.query("select id from public.customers where id = $1", [w.ids.customerId])).rowCount).toBe(1);
    });
  });

  it("profiles, memberships and the staff directory stay within the company; emails only for user managers", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.bOwner);
      expect((await s.query("select * from public.profiles where id = $1", [w.tlOwner])).rowCount).toBe(0);
      expect((await s.query("select * from public.company_memberships where user_id = $1", [w.tlOwner])).rowCount).toBe(0);
      const dirB = await s.query<{ id: string; email: string }>("select * from public.user_directory()");
      expect(dirB.rows.map((r) => r.id).sort()).toEqual([w.bOwner, w.bOffice].sort());
      expect(dirB.rows.every((r) => r.email.includes("@"))).toBe(true); // owner manages users

      await s.as(w.bOffice);
      const dirOffice = await s.query<{ email: string }>("select * from public.user_directory()");
      expect(dirOffice.rows.every((r) => r.email === "")).toBe(true);
      expect((await s.query("select * from public.profiles")).rowCount).toBe(1); // only themselves
    });
  });
});

describe("writes cannot cross companies", () => {
  it("inserts into another company are refused", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.bOwner);
      expect((await pgError(s.query("insert into public.customers (company_id, name) values ($1, 'Intruder')", [TOP_LINE]))).code).toBe("42501");
      expect((await pgError(s.query("insert into public.materials (company_id, name, default_unit_code) values ($1, 'X', 'ton')", [TOP_LINE]))).code).toBe("42501");
      expect((await pgError(s.query("insert into public.units_of_measure (company_id, code, label, abbreviation) values ($1, 'zz', 'Z', 'z')", [TOP_LINE]))).code).toBe("42501");
      await s.asAdmin();
      expect((await s.query("select 1 from public.customers where name = 'Intruder'")).rowCount).toBe(0);
    });
  });

  it("records in one company cannot reference another company's records", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.bOwner);
      // contact for a Top Line customer, created in B
      expect((await pgError(s.query("insert into public.customer_contacts (customer_id, name) values ($1, 'X')", [w.ids.customerId]))).code).toBe("23503");
      expect((await pgError(s.query("insert into public.customer_sites (customer_id, label, line1) values ($1, 'X', '1 Rd')", [w.ids.customerId]))).code).toBe("23503");
      // B customer pointing at a Top Line price list
      const tlList = await (async () => {
        await s.asAdmin();
        const r = await s.query<{ id: string }>("select id from public.price_lists where company_id = $1 and is_standard", [TOP_LINE]);
        await s.as(w.bOwner);
        return r.rows[0].id;
      })();
      expect((await pgError(s.query("update public.customers set price_list_id = $1 where id = $2", [tlList, w.bCustomerId]))).code).toBe("23503");
      // rate on B's standard list for a Top Line material
      const bList = (await s.query<{ id: string }>("select id from public.price_lists where is_standard")).rows[0].id;
      expect((await pgError(s.query(
        "insert into public.price_list_entries (price_list_id, material_id, unit_code, rate_cents) values ($1, $2, 'ton', 100)",
        [bList, w.ids.gravelId],
      ))).code).toBe("23503");
    });
  });

  it("the database itself rejects cross-company links, even for the database owner", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.asAdmin();
      expect((await pgError(s.query(
        "insert into public.quotes (company_id, quote_number, customer_id) values ($1, 'Q-X', $2)", [w.B, w.ids.customerId],
      ))).code).toBe("23503");
      expect((await pgError(s.query(
        "insert into public.orders (company_id, order_number, customer_id, order_date) values ($1, 'O-X', $2, current_date)", [w.B, w.ids.customerId],
      ))).code).toBe("23503");
      expect((await pgError(s.query(
        "insert into public.materials (company_id, name, default_unit_code) values ($1, 'Unit from elsewhere', 'pallet')", [w.B],
      ))).code).toBe("23503");
    });
  });

  it("updates and deletes of another company's rows affect nothing, and rows cannot be moved", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.bOwner);
      expect((await s.query("update public.customers set name = 'Hijacked' where id = $1", [w.ids.customerId])).rowCount).toBe(0);
      expect((await s.query("update public.company_settings set company_name = 'Hijacked' where company_id = $1", [TOP_LINE])).rowCount).toBe(0);
      expect((await s.query("update public.document_sequences set next_value = 1 where company_id = $1", [TOP_LINE])).rowCount).toBe(0);
      expect((await s.query("delete from public.price_list_entries where company_id = $1", [TOP_LINE])).rowCount).toBe(0);
      expect((await pgError(s.query("update public.customers set company_id = $1 where id = $2", [TOP_LINE, w.bCustomerId]))).code).toBe("42501");

      await s.asAdmin();
      expect((await s.query<{ name: string }>("select name from public.customers where id = $1", [w.ids.customerId])).rows[0].name).not.toBe("Hijacked");
      expect((await s.query<{ company_name: string }>("select company_name from public.company_settings where company_id = $1", [TOP_LINE])).rows[0].company_name).not.toBe("Hijacked");
      expect((await s.query<{ n: number }>("select count(*)::int as n from public.price_list_entries where company_id = $1", [TOP_LINE])).rows[0].n).toBeGreaterThan(0);
    });
  });
});

describe("elevated-privilege functions refuse other companies' records", () => {
  it("quote functions", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      // a unit that exists only at Top Line
      await s.as(w.tlOwner);
      await s.query("insert into public.units_of_measure (code, label, abbreviation) values ('pallet', 'Pallets', 'plt')");

      await s.as(w.bOwner);
      const bLine = { kind: "other", calc_method: "per_unit", description: "Trucking", unit_code: "hour", quantity: "1", unit_rate_cents: 100 };
      const cases: Array<[string, Record<string, unknown>, RegExp]> = [
        ["Top Line customer", { customer_id: w.ids.customerId, lines: [bLine] }, /Select a customer/],
        ["Top Line quote id", { quote_id: w.tlQuote.quote_id, customer_id: w.bCustomerId, lines: [bLine] }, /Quote not found/],
        ["Top Line material", { customer_id: w.bCustomerId, lines: [{ ...bLine, kind: "material", material_id: w.ids.gravelId }] }, /material not found/],
        ["Top Line charge", { customer_id: w.bCustomerId, lines: [{ ...bLine, kind: "hauling", charge_item_id: w.ids.haulTonId }] }, /charge not found/],
        ["Top Line-only unit", { customer_id: w.bCustomerId, lines: [{ ...bLine, unit_code: "pallet" }] }, /valid unit/],
        ["Top Line contact", { customer_id: w.bCustomerId, contact_id: w.tlContactId, lines: [bLine] }, /contact does not belong/],
        ["Top Line job site", { customer_id: w.bCustomerId, site_id: w.tlSiteId, lines: [bLine] }, /job site does not belong/],
      ];
      for (const [label, payload, re] of cases) {
        expect((await pgError(saveQuote(s, payload))).message, label).toMatch(re);
      }

      const q = w.tlQuote.quote_id;
      expect((await pgError(s.query("select * from public.effective_prices($1, current_date)", [w.ids.customerId]))).message).toMatch(/Customer not found/);
      expect((await pgError(s.query("select public.issue_quote_version($1, null)", [q]))).message).toMatch(/Quote not found/);
      expect((await pgError(s.query("select public.mark_quote_sent($1, null, 'x')", [q]))).message).toMatch(/Quote not found/);
      expect((await pgError(s.query(
        "select public.record_quote_delivery($1, $2, 'failed', array['a@example.com'], '{}', 's', 'b', 'p', null, 'e', null)", [q, w.tlQuote.version_id],
      ))).message).toMatch(/Quote not found/);
      expect((await pgError(s.query("select public.revise_quote($1, 'x')", [w.tlAcceptedQuote]))).message).toMatch(/Quote not found/);
      expect((await pgError(s.query("select public.set_quote_status($1, 'canceled', 'x')", [q]))).message).toMatch(/Quote not found/);
      expect((await pgError(s.query("select public.convert_quote_to_order($1)", [w.tlAcceptedQuote]))).message).toMatch(/Quote not found/);

      await s.asAdmin();
      const tl = await s.query("select status, current_version_id from public.quotes where id = $1", [q]);
      expect(tl.rows[0].status).toBe("draft");
      // Only the order its own acceptance created (N15); the other company's attempt added nothing.
      expect((await s.query("select 1 from public.orders where source_quote_id = $1", [w.tlAcceptedQuote])).rowCount).toBe(1);
      expect((await s.query("select 1 from public.email_deliveries where quote_id = $1", [q])).rowCount).toBe(0);
    });
  });

  it("user and permission administration", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.bOwner);
      expect((await pgError(s.query("select public.set_user_access($1, 'driver', false, 'Renamed')", [w.tlOffice]))).message).toMatch(/User not found/);
      await s.query("select public.set_role_permission('office', 'pricing.override', true)");
      await s.query("select public.set_role_permission('office', 'quotes.view', false)");

      // B cannot attach a Top Line user by id (security review 2026-11-06, M1: existing sign-ins are invited and accept),
      // never sees Top Line data and cannot rename them.
      expect((await pgError(s.query("select public.add_company_member($1, 'dispatcher', 'Renamed by B')", [w.tlOffice]))).message).toMatch(/User not found/);
      expect((await s.query("select id from public.customers where company_id = $1", [TOP_LINE])).rowCount).toBe(0);

      await s.asAdmin();
      const tlm = await s.query("select role, active from public.company_memberships where user_id = $1 and company_id = $2", [w.tlOffice, TOP_LINE]);
      expect(tlm.rows[0]).toEqual({ role: "office", active: true });
      expect((await s.query<{ full_name: string }>("select full_name from public.profiles where id = $1", [w.tlOffice])).rows[0].full_name).not.toBe("Renamed by B");
      const tlGrants = await s.query<{ permission: string }>("select permission from public.role_permissions where company_id = $1 and role = 'office'", [TOP_LINE]);
      expect(tlGrants.rows.map((r) => r.permission)).toContain("quotes.view");
      expect(tlGrants.rows.map((r) => r.permission)).not.toContain("pricing.override");

      // The Top Line user still works in Top Line (oldest membership) unless they switch.
      await s.as(w.tlOffice);
      const access = await s.query<{ a: { company_id: string } }>("select public.my_access() as a");
      expect(access.rows[0].a.company_id).toBe(TOP_LINE);
    });
  });

  it("sample data and settings are per company", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.tlOwner);
      const tlBefore = (await s.query<{ c: Record<string, number> }>("select public.sample_data_counts() as c")).rows[0].c;
      expect(tlBefore.customers).toBeGreaterThan(0);

      await s.as(w.bOwner);
      expect((await s.query<{ c: Record<string, number> }>("select public.sample_data_counts() as c")).rows[0].c).toEqual({
        customers: 0, materials: 0, charge_items: 0, price_lists: 0, quotes: 0, orders: 0,
      });
      await s.query("select public.remove_sample_data()");
      await s.query("update public.company_settings set company_name = 'Brookside Aggregates', default_tax_rate_bp = 600");

      await s.as(w.tlOwner);
      expect((await s.query<{ c: Record<string, number> }>("select public.sample_data_counts() as c")).rows[0].c).toEqual(tlBefore);
      const settings = await s.query<{ company_name: string; default_tax_rate_bp: number }>("select company_name, default_tax_rate_bp from public.company_settings");
      expect(settings.rowCount).toBe(1);
      expect(settings.rows[0].company_name).not.toBe("Brookside Aggregates");
    });
  });
});

describe("per-company numbering and uniqueness", () => {
  it("each company numbers its own documents and may reuse names", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.bOwner);
      const cust = await s.query<{ customer_number: string }>("select customer_number from public.customers where id = $1", [w.bCustomerId]);
      expect(cust.rows[0].customer_number).toBe("CUS-1001");
      await s.query("insert into public.materials (name, default_unit_code) values ('Gravel #53 limestone', 'ton')");
      const q = await saveQuote(s, {
        customer_id: w.bCustomerId,
        lines: [{ kind: "other", calc_method: "per_unit", description: "Trucking", unit_code: "hour", quantity: "2", unit_rate_cents: 12345 }],
      });
      expect(q.quote_number).toMatch(/^QTE-1001$/);
      expect(q.total_cents).toBe(24690);

      await s.query("select public.mark_quote_sent($1, $2, 'Handed over')", [q.quote_id, q.edit_seq]);
      await s.query("select public.set_quote_status($1, 'accepted', '')", [q.quote_id]);
      const o = await s.query<{ r: { order_number: string; created: boolean } }>("select public.convert_quote_to_order($1) as r", [q.quote_id]);
      expect(o.rows[0].r.order_number).toMatch(/^ORD-1001$/);
      const again = await s.query<{ r: { created: boolean } }>("select public.convert_quote_to_order($1) as r", [q.quote_id]);
      expect(again.rows[0].r.created).toBe(false);

      // The same number can exist in both companies without conflict (numbering is per company).
      await s.asAdmin();
      await s.query("insert into public.customers (company_id, customer_number, name) values ($1, 'CUS-1001', 'Same number elsewhere') on conflict do nothing", [TOP_LINE]);
      const dup = await s.query<{ n: number }>("select count(distinct company_id)::int as n from public.customers where customer_number = 'CUS-1001' and company_id in ($1, $2)", [TOP_LINE, w.B]);
      expect(dup.rows[0].n).toBe(2);
    });
  });
});

describe("membership states", () => {
  it("inactive memberships, inactive companies and users without a role see nothing", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      const inactive = await s.createUser("office", { companyId: w.B, active: false });
      const pending = await s.createUser(null, { companyId: w.B });
      const none = await s.createUser("office", { membership: false });
      for (const u of [inactive, pending, none]) {
        await s.as(u);
        expect((await s.query("select id from public.customers")).rowCount).toBe(0);
        expect((await s.query<{ a: { company_id: string | null } }>("select public.my_access() as a")).rows[0].a.company_id).toBeNull();
      }
      await s.asAdmin();
      await s.query("update public.companies set active = false where id = $1", [w.B]);
      await s.as(w.bOwner);
      expect((await s.query("select id from public.customers")).rowCount).toBe(0);
    });
  });

  it("a person in two companies sees only the company they are working in", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.asAdmin();
      await s.query("insert into public.company_memberships (company_id, user_id, role) values ($1, $2, 'owner')", [w.B, w.tlOffice]);

      await s.as(w.tlOffice);
      expect((await s.query<{ n: number }>("select count(*)::int as n from public.customers where company_id = $1", [w.B])).rows[0].n).toBe(0);
      expect((await s.query<{ n: number }>("select count(*)::int as n from public.customers where company_id = $1", [TOP_LINE])).rows[0].n).toBeGreaterThan(0);

      await s.asAdmin();
      await s.query("update public.profiles set active_company_id = $1 where id = $2", [w.B, w.tlOffice]);
      await s.as(w.tlOffice);
      expect((await s.query<{ n: number }>("select count(*)::int as n from public.customers where company_id = $1", [TOP_LINE])).rows[0].n).toBe(0);
      expect((await s.query<{ n: number }>("select count(*)::int as n from public.customers where company_id = $1", [w.B])).rows[0].n).toBe(1);
      // Role and permissions are those of the B membership (owner), not Top Line (office).
      const a = await s.query<{ a: { role: string; permissions: string[] } }>("select public.my_access() as a");
      expect(a.rows[0].a.role).toBe("owner");
      expect(a.rows[0].a.permissions).toContain("users.manage");
    });
  });
});

describe("audit history is per company", () => {
  it("each company sees only its own audit events, and actions are recorded under the actor's company", async () => {
    await withSession(async (s) => {
      const w = await world(s);
      await s.as(w.bOwner);
      const b = await s.query<{ company_id: string; entity_id: string }>("select company_id, entity_id from public.audit_events");
      expect(b.rows.length).toBeGreaterThan(0);
      expect(b.rows.every((r) => r.company_id === w.B)).toBe(true);
      expect(b.rows.some((r) => r.entity_id === w.bCustomerId)).toBe(true);

      await s.as(w.tlOwner);
      const tl = await s.query<{ entity_id: string }>("select entity_id from public.audit_events where entity_id = $1", [w.bCustomerId]);
      expect(tl.rowCount).toBe(0);
    });
  });
});
