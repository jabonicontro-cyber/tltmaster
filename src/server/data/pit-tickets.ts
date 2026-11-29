import "server-only";
import { inflateRawSync } from "node:zlib";
import { decodeSpreadsheet, notCsvProblem, readSheet, type Sheet } from "@/lib/platform/imports";
import { looksLikeXlsx, readXlsx, rowsToCsv, XLSX_MAX_PART_BYTES, XlsxError } from "@/lib/files/xlsx";
import type { PitState } from "@/lib/tickets/pit";
import { createClient } from "@/server/supabase/server";

// Pit ticket matching (PT1, migration 20261120025500), read with the person's own session: the database checks
// tickets.review and returns prices only through private.pit_costs_ok() (FIN1 hook). Before the update is installed
// every reader returns null, and the pages show their "not available yet" state.

const MISSING = new Set(["42P01", "PGRST202", "PGRST205", "42883"]);

export interface PitLocation {
  id: string;
  name: string;
  kind: string;
  city: string;
  /** The remembered layout: column name in the pit's file → field. */
  columns: Record<string, string>;
  layout_saved_at: string | null;
}

export interface PitTicketBrief {
  other_base?: boolean;
  id: string;
  ticket_number: string;
  revision: number;
  status: string;
  quantity: number | string;
  unit_code: string | null;
  delivered_at: string;
  external_reference: string;
  order_id: string;
  order_number: string | null;
  customer_name: string | null;
  truck_unit: string | null;
  driver_name: string | null;
  entered_by_driver: boolean;
  /** Why it is suggested (suggestions only). "same_number" is the label before the 20261120027000 update. */
  reason?: PitReason;
  /** The pit the ticket's order loads at (same_number_other_pit). */
  pickup_name?: string | null;
}

export type PitReason = "same_number" | "same_number_many" | "same_number_other_pit" | "same_number_other_day" | "same_truck_day";

export interface PitRow {
  id: string;
  location_id: string;
  location_name: string;
  upload_id: string;
  row_number: number;
  ticket_number: string;
  ticket_date: string;
  ticket_time: string | null;
  truck: string;
  /** false: no truck of the company has this unit number; null: no truck in the file (or before the update). */
  our_truck?: boolean | null;
  quantity: number | string;
  unit_text: string;
  unit_code: string | null;
  material: string;
  state: PitState;
  matched_by: "number" | "confirmed" | null;
  ticket: PitTicketBrief | null;
  candidates: PitTicketBrief[];
  confirmed_at: string | null;
  confirmed_by_name: string | null;
  not_ours_reason: string | null;
  not_ours_at: string | null;
  not_ours_by_name: string | null;
  kept_note: string | null;
  kept_at: string | null;
  kept_by_name: string | null;
  /** Only for someone who passes the costs check (FIN1 hook); otherwise null. */
  price_per_unit_cents: number | null;
}

export interface PitList {
  counts: Partial<Record<PitState, number>>;
  total: number;
  prices_shown: boolean;
  rows: PitRow[];
}

export interface PitUpload {
  id: string;
  location_id: string;
  file_name: string;
  row_count: number;
  new_rows: number;
  already_rows: number;
  changed_rows: number;
  is_sample: boolean;
  uploaded_at: string;
  uploaded_by: string | null;
}

export async function pitLocations(): Promise<PitLocation[] | null> {
  const { data, error } = await (await createClient()).rpc("pit_ticket_locations");
  if (error) {
    if (!MISSING.has(error.code ?? "")) console.error("Pit locations", { code: error.code });
    return null;
  }
  return (data ?? []) as PitLocation[];
}

export async function pitList(filter: { locationId?: string; uploadId?: string; state?: PitState; from?: string; to?: string; limit?: number }): Promise<PitList | null> {
  const { data, error } = await (await createClient()).rpc("pit_ticket_list", {
    p: { location_id: filter.locationId ?? "", upload_id: filter.uploadId ?? "", state: filter.state ?? "", from: filter.from ?? "", to: filter.to ?? "", limit: filter.limit ?? 200 },
  });
  if (error) {
    if (!MISSING.has(error.code ?? "")) console.error("Pit tickets", { code: error.code });
    return null;
  }
  return data as PitList;
}

export async function pitUploads(limit = 10): Promise<PitUpload[]> {
  const { data, error } = await (await createClient())
    .from("pit_ticket_uploads")
    .select("id, location_id, file_name, row_count, new_rows, already_rows, changed_rows, is_sample, uploaded_at, uploaded_by")
    .order("uploaded_at", { ascending: false })
    .limit(limit);
  if (error) return [];
  return (data ?? []) as PitUpload[];
}

/** Open differences for the office's ticket review (one ticket's, or all). Empty without tickets.review or the update. */
export async function pitDifferences(ticketNumber?: string): Promise<PitRow[]> {
  const { data, error } = await (await createClient()).rpc("pit_ticket_differences", { p_ticket_number: ticketNumber ?? null });
  if (error) return [];
  return (data ?? []) as PitRow[];
}

export interface PitEntryLoad {
  load_id: string;
  load_number: number;
  load_date: string;
  start_time: string | null;
  end_time: string | null;
  order_id: string;
  order_number: string;
  customer_name: string | null;
  truck_unit: string | null;
  driver_name: string | null;
  truck_matches: boolean;
  pickup_matches: boolean;
  has_ticket: boolean;
  /** The load's live tickets (20261120027000; absent before it). */
  tickets?: Array<{ id: string; ticket_number: string; quantity: number | string; unit_code: string | null; external_reference: string }>;
  /** What the order carries: material names, else the line descriptions (20261120027000; absent before it). */
  materials?: string[];
}

export async function pitForEntry(id: string): Promise<{ pit: PitRow; state: PitState; loads: PitEntryLoad[] } | null> {
  const { data, error } = await (await createClient()).rpc("pit_ticket_for_entry", { p_pit: id });
  if (error) return null;
  return data as { pit: PitRow; state: PitState; loads: PitEntryLoad[] };
}

/**
 * A pit's file as a sheet: an Excel workbook (.xlsx, its first sheet) or a CSV/text file, read the same way as the
 * browser preview (src/lib/files/xlsx.ts, src/lib/platform/imports.ts). The server's reading is the one that is saved.
 */
export async function readPitFile(bytes: Uint8Array, fileName: string): Promise<{ ok: true; sheet: Sheet } | { ok: false; error: string }> {
  if (/\.(xls|xlsb|numbers|ods)$/i.test(fileName)) {
    return { ok: false, error: "This spreadsheet format cannot be read. In Excel, save it as an Excel Workbook (.xlsx) or as CSV UTF-8, then choose that file." };
  }
  if (looksLikeXlsx(bytes)) {
    try {
      // Inflating stops at the part cap (a "zip bomb" is refused without holding it in memory).
      const rows = await readXlsx(bytes, async (d) => {
        try {
          return new Uint8Array(inflateRawSync(d, { maxOutputLength: XLSX_MAX_PART_BYTES }));
        } catch (e) {
          if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new XlsxError("The spreadsheet is too large to read. Split it into smaller files.");
          throw e;
        }
      });
      return { ok: true, sheet: readSheet(rowsToCsv(rows)) };
    } catch (e) {
      return { ok: false, error: e instanceof XlsxError ? e.message : "The Excel file could not be read. Save it again in Excel, or save it as CSV UTF-8, and choose it again." };
    }
  }
  const text = decodeSpreadsheet(bytes);
  const problem = notCsvProblem(text);
  if (problem) return { ok: false, error: problem.startsWith("This is an Excel") ? "The Excel file could not be read. Save it again in Excel and choose it again." : problem };
  return { ok: true, sheet: readSheet(text) };
}
