import { can, type Access } from "@/lib/permissions";

/**
 * Dollar amounts on Reports (delivered value, value by customer, material or truck, order worth): only with billing.view
 * or costs.view (owner decision 2026-11-28). Dispatchers and mechanics keep loads, tickets and utilization without
 * dollars; an owner can grant either permission to anyone.
 */
export function canSeeReportMoney(access: Pick<Access, "permissions"> | null | undefined): boolean {
  return can(access, "billing.view") || can(access, "costs.view");
}

/**
 * The operations report's sections, narrowed to the permissions in `access` (mechanic walkthrough fix, 2026-11-29).
 *
 * `report_operations` decides what to return from the signed-in login's own permissions (value and billing only with
 * billing.view, 20261026000100). In a demo role preview the login is the owner, so the database returns the money
 * sections too; the preview's narrowed permissions live only in `access`. Every section is checked again here:
 * money (value, billing) needs billing.view or costs.view; deliveries need tickets.view or billing.view; truck
 * utilization needs fleet.view or dispatch.view. This only removes sections, never adds one.
 */
export function narrowOperationsReport<T extends { value?: unknown; billing?: unknown; deliveries?: unknown; fleet?: unknown }>(
  report: T,
  access: Pick<Access, "permissions"> | null | undefined,
): T {
  const out = { ...report };
  if (!canSeeReportMoney(access)) {
    delete out.value;
    delete out.billing;
  }
  if (!can(access, "tickets.view") && !can(access, "billing.view")) delete out.deliveries;
  if (!can(access, "fleet.view") && !can(access, "dispatch.view")) delete out.fleet;
  return out;
}
