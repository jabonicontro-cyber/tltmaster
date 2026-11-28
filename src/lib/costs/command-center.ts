// The Command Center item "Open orders below your markup after a cost increase" (FIN1 decision 4, owner 2026-11-28).
// An app-level row in the attention queue, like "Price to check": the database-built queue has no such kind, and the
// item exists only for people with Costs and profit (public.orders_below_markup refuses everyone else).

export const COST_INCREASE_LABEL = "Open orders below your markup after a cost increase";
export const COST_INCREASE_HREF = "/reports/profit#below-markup";

export function costIncreaseRow(below: { orders: number; items: Array<{ order_number: string; customer_name: string | null }> } | null): {
  kind: string; label: string; count: number; urgent: number; owner: string; example?: string; href: string;
} | null {
  if (!below || below.orders === 0) return null;
  const first = below.items[0];
  return {
    kind: "cost_increase",
    label: COST_INCREASE_LABEL,
    count: below.orders,
    urgent: 0,
    owner: "Owner (costs and profit): decide whether to change the rate; nothing is repriced automatically",
    example: first ? `${first.order_number}${first.customer_name ? `, ${first.customer_name}` : ""}` : undefined,
    href: COST_INCREASE_HREF,
  };
}
