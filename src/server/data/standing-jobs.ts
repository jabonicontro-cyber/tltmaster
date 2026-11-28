import "server-only";
import { createClient } from "@/server/supabase/server";
import { uuid } from "@/lib/schemas/common";
import type { StandingPattern } from "@/lib/orders/standing-jobs";

// Repeat an order and standing jobs (RO1, migration 20261120025100). Every read goes through the person's own rights
// (RLS: orders.view, the dispatch-base rule). Each answer says `installed: false` before the migration is applied, so
// the pages show their "not available yet" state instead of failing.

const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);

export interface StandingJobRow extends StandingPattern {
  id: string;
  source_order_id: string;
  customer_id: string;
  edit_seq: number;
  last_prepared_at: string | null;
  last_problem: string;
  last_problem_at: string | null;
  created_at: string;
  customer_name: string | null;
  source_order_number: string | null;
  site: string;
}

const JOB_COLUMNS =
  "id, name, source_order_id, customer_id, weekdays, job_type, loads_per_day, start_times, start_date, end_date, paused, skipped_dates, edit_seq, last_prepared_at, last_problem, last_problem_at, created_at, customers(name), orders!standing_jobs_company_id_source_order_id_fkey(order_number, site_label, site_line1, site_city)";

type JobRaw = Omit<StandingJobRow, "customer_name" | "source_order_number" | "site"> & {
  customers: { name: string } | Array<{ name: string }> | null;
  orders: { order_number: string; site_label: string; site_line1: string; site_city: string } | Array<{ order_number: string; site_label: string; site_line1: string; site_city: string }> | null;
};

function toJob(r: JobRaw): StandingJobRow {
  const { customers, orders, ...rest } = r;
  const o = one(orders);
  return {
    ...rest,
    start_times: (rest.start_times ?? []).map((t) => String(t).slice(0, 5)),
    weekdays: (rest.weekdays ?? []).map(Number),
    customer_name: one(customers)?.name ?? null,
    source_order_number: o?.order_number ?? null,
    site: o ? [o.site_label || o.site_line1, o.site_city].filter(Boolean).join(", ") : "",
  };
}

export async function listStandingJobs(): Promise<{ installed: boolean; jobs: StandingJobRow[] }> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("standing_jobs").select(JOB_COLUMNS).order("paused").order("name").limit(200);
  if (error) return { installed: false, jobs: [] };
  return { installed: true, jobs: ((data ?? []) as unknown as JobRaw[]).map(toJob) };
}

export async function getStandingJob(id: string): Promise<StandingJobRow | null> {
  if (!uuid.safeParse(id).success) return null;
  const supabase = await createClient();
  const { data, error } = await supabase.from("standing_jobs").select(JOB_COLUMNS).eq("id", id).maybeSingle();
  if (error || !data) return null;
  return toJob(data as unknown as JobRaw);
}

export interface StandingDraft {
  id: string;
  order_number: string;
  edit_seq: number;
  created_by: string | null;
  standing_job_id: string;
  standing_job_date: string;
  customer_name: string | null;
  po_required: boolean;
  job_name: string | null;
  plan: Pick<StandingPattern, "job_type" | "loads_per_day" | "start_times"> | null;
  site: string;
  price_check: boolean;
}

/**
 * Drafts prepared from standing jobs, waiting for a person to confirm them (status draft), earliest day first. Null when
 * they cannot be read (before the update, or without orders.view).
 */
export async function standingDraftsToConfirm(): Promise<StandingDraft[] | null> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("orders")
    .select("id, order_number, edit_seq, created_by, standing_job_id, standing_job_date, site_label, site_line1, site_city, price_check_requested_at, price_checked_at, customers(name, po_required), standing_jobs!orders_standing_job_fk(name, job_type, loads_per_day, start_times)")
    .eq("status", "draft")
    .not("standing_job_id", "is", null)
    .order("standing_job_date")
    .order("order_number")
    .limit(200);
  if (error) return null;
  type Raw = { id: string; order_number: string; edit_seq: number; created_by: string | null; standing_job_id: string; standing_job_date: string; site_label: string; site_line1: string; site_city: string;
    price_check_requested_at: string | null; price_checked_at: string | null;
    customers: { name: string; po_required: boolean } | Array<{ name: string; po_required: boolean }> | null;
    standing_jobs: { name: string; job_type: "loads" | "truck_day"; loads_per_day: number | null; start_times: string[] } | Array<{ name: string; job_type: "loads" | "truck_day"; loads_per_day: number | null; start_times: string[] }> | null };
  return ((data ?? []) as unknown as Raw[]).map((r) => {
    const c = one(r.customers);
    const j = one(r.standing_jobs);
    return {
      id: r.id, order_number: r.order_number, edit_seq: r.edit_seq, created_by: r.created_by, standing_job_id: r.standing_job_id, standing_job_date: r.standing_job_date,
      customer_name: c?.name ?? null, po_required: Boolean(c?.po_required),
      job_name: j?.name ?? null,
      plan: j ? { job_type: j.job_type, loads_per_day: j.loads_per_day, start_times: (j.start_times ?? []).map((t) => String(t).slice(0, 5)) } : null,
      site: [r.site_label || r.site_line1, r.site_city].filter(Boolean).join(", "),
      price_check: Boolean(r.price_check_requested_at) && !r.price_checked_at,
    };
  });
}

/** Where an order came from (Repeat / a standing job). installed false before the update. */
export async function getOrderOrigin(orderId: string): Promise<{
  installed: boolean;
  repeatedFrom: { id: string; order_number: string } | null;
  standingJob: { id: string; name: string } | null;
  standingDate: string | null;
}> {
  const none = { installed: false, repeatedFrom: null, standingJob: null, standingDate: null };
  if (!uuid.safeParse(orderId).success) return none;
  const supabase = await createClient();
  const { data, error } = await supabase.from("orders").select("repeated_from_order_id, standing_job_id, standing_job_date").eq("id", orderId).maybeSingle();
  if (error) return none;
  const r = (data ?? {}) as { repeated_from_order_id?: string | null; standing_job_id?: string | null; standing_job_date?: string | null };
  const [from, job] = await Promise.all([
    r.repeated_from_order_id ? supabase.from("orders").select("id, order_number").eq("id", r.repeated_from_order_id).maybeSingle() : Promise.resolve({ data: null }),
    r.standing_job_id ? supabase.from("standing_jobs").select("id, name").eq("id", r.standing_job_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  return {
    installed: true,
    repeatedFrom: (from.data as { id: string; order_number: string } | null) ?? null,
    standingJob: (job.data as { id: string; name: string } | null) ?? null,
    standingDate: r.standing_job_date ?? null,
  };
}

export interface OrderOption {
  id: string;
  label: string;
}

/** Recent orders to copy each week (not a draft or canceled, newest first), for the standing job form; one with a price to be checked is refused when saved. */
export async function standingOrderOptions(): Promise<OrderOption[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("order_list")
    .select("id, order_number, customer_name, project_name, site_label, site_line1, material_summary")
    .not("status", "in", "(draft,canceled)")
    .order("created_at", { ascending: false })
    .limit(150);
  if (error) return [];
  return ((data ?? []) as Array<{ id: string; order_number: string; customer_name: string | null; project_name: string | null; site_label: string | null; site_line1: string | null; material_summary: string | null }>).map((o) => ({
    id: o.id,
    label: [o.order_number, o.customer_name, o.project_name || o.site_label || o.site_line1, o.material_summary].filter(Boolean).join(" · "),
  }));
}
