// Shared e2e fixture for delivery per mile (DLV1): a delivered order of the sample customer and the delivery charge set
// up in Top Line with a $4.00 standard rate per mile. Local test database only.
import { randomUUID } from "node:crypto";
import { asUser } from "./db";
import { unique } from "./helpers";
import { USERS } from "./users";

type Q = (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

/** A scheduled order of Prairie View Landscaping (at a new saved job site, or a typed address), one load delivered yesterday. */
export async function deliveredOrder(label: string | null) {
  return asUser(USERS.office.email, async (q: Q) => {
    const tag = unique();
    const ins = async (table: string, row: Record<string, unknown>) => {
      const cols = Object.keys(row);
      return (await q(`insert into public.${table} (${cols.join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")}) returning id`, Object.values(row))).rows[0].id as string;
    };
    const today = (await q("select (now() at time zone coalesce((select timezone from public.company_settings limit 1), 'America/Chicago'))::date::text as d")).rows[0].d as string;
    const yesterday = (await q("select ($1::date - 1)::text as d", [today])).rows[0].d as string;
    const customer = (await q("select id from public.customers where name = 'Prairie View Landscaping' and company_id = '00000000-0000-4000-8000-000000000001'")).rows[0].id as string;
    const material = (await q("select id from public.materials where code = 'GRV-53' and company_id = '00000000-0000-4000-8000-000000000001'")).rows[0].id as string;
    const site = label ? await ins("customer_sites", { customer_id: customer, label, line1: `${tag} Mile Rd (e2e)` }) : null;
    const o = (await q("select public.save_order_draft($1::jsonb) as r", [JSON.stringify({
      customer_id: customer, site_id: site, site_line1: `${tag} Mile Rd (e2e)`, order_date: yesterday, project_name: `Delivery e2e ${tag}`,
      lines: [{ kind: "material", calc_method: "per_unit", material_id: material, description: "Gravel #53", unit_code: "ton", quantity: "20", unit_rate_cents: 1000 }],
    })])).rows[0].r as { order_id: string };
    await q("select public.set_order_status($1, 'confirmed', '')", [o.order_id]);
    await q("select public.update_order_schedule($1, null, $2::jsonb)", [o.order_id, JSON.stringify({ scheduled_start: yesterday, scheduled_end: today })]);
    await q("select public.set_order_status($1, 'scheduled', '')", [o.order_id]);
    const line = (await q("select id from public.order_lines where order_id = $1 order by line_no limit 1", [o.order_id])).rows[0].id as string;
    const verified = new Date().toISOString();
    const far = new Date(Date.now() + 600 * 86400000).toISOString().slice(0, 10);
    const driver = await ins("drivers", { name: `Delivery Driver ${tag}` });
    await ins("driver_qualifications", { driver_id: driver, kind: "cdl", cdl_class: "A", expires_on: far, verified_at: verified });
    await ins("driver_qualifications", { driver_id: driver, kind: "medical_card", expires_on: far, verified_at: verified });
    const truck = await ins("trucks", { unit_number: `DLV-${tag}`, truck_type: "tri_axle_dump" });
    const load = ((await q("select public.save_order_load($1::jsonb) as r", [JSON.stringify({ order_id: o.order_id, load_date: yesterday, start_time: "07:00", end_time: "08:00", planned_quantity: "20", unit_code: "ton" })])).rows[0].r as { load_id: string }).load_id;
    await q("select public.assign_load($1, $2, null, $3, '', null)", [load, truck, driver]);
    const t = (await q("select public.submit_delivery_ticket($1::jsonb) as r", [JSON.stringify({
      load_id: load, order_line_id: line, delivered_date: yesterday, delivered_time: "07:40", quantity: "20", unit_code: "ton", external_reference: `SC-${randomUUID().slice(0, 8)}`,
    })])).rows[0].r as { ticket_id: string };
    await q("select public.review_delivery_ticket($1, 'accept', '')", [t.ticket_id]);
    return { orderId: o.order_id, siteLabel: label };
  });
}

/** Delivery per mile set up in Top Line with a $4.00 standard rate per mile, one way. */
export async function setUpDelivery() {
  const item = await asUser(USERS.office.email, async (q: Q) => (await q("select public.delivery_setup() as id")).rows[0].id as string);
  await asUser(USERS.owner.email, async (q: Q) => {
    await q("select public.delivery_save_settings('one_way')");
    const std = (await q("select id from public.price_lists where is_standard and active")).rows[0].id as string;
    await q("delete from public.price_list_entries where charge_item_id = $1", [item]);
    await q("insert into public.price_list_entries (price_list_id, charge_item_id, unit_code, rate_cents, effective_from) values ($1, $2, 'mile', 400, current_date - 30)", [std, item]);
  });
}

/** Turns delivery off again in Top Line (the charge item and its rates), so other specs never see the delivery card. */
export const turnOffDelivery = () => asUser(USERS.owner.email, async (q: Q) => {
  await q("delete from public.price_list_entries where charge_item_id in (select id from public.charge_items where code = 'DELIVERY_MILE')");
  await q("update public.charge_items set active = false where code = 'DELIVERY_MILE'");
});

