"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, type ChangeEvent } from "react";
import { FileSpreadsheet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, FormError, Select } from "@/components/ui/form";
import { Notice } from "@/components/ui/states";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { formatDate } from "@/lib/dates";
import { browserInflate, looksLikeXlsx, readXlsx, rowsToCsv, XlsxError } from "@/lib/files/xlsx";
import { formatCents } from "@/lib/money";
import { decodeSpreadsheet, notCsvProblem, readSheet, type Sheet } from "@/lib/platform/imports";
import { guessPitMapping, mappingFromLayout, PIT_FIELDS, PIT_MAX_BYTES, PIT_MAX_ROWS, pitMappingProblems, preparePitRows, type PitField } from "@/lib/tickets/pit";

export interface PitUploaderLocation {
  id: string;
  name: string;
  city: string;
  columns: Record<string, string>;
  layout_saved_at: string | null;
}

const PREVIEW_ROWS = 15;

/**
 * Upload a pit's ticket report (PT1): choose the pit, choose the file (CSV or Excel), say which column is which (the
 * pit's layout is remembered), check the preview, save. Nothing is matched or changed here: matching happens on the
 * Pit tickets page, and every suggestion waits for a person. The server reads the file again and the database checks
 * every row once more.
 */
export function PitUploader({ locations, today, withPrice, initialLocation = "" }: {
  locations: PitUploaderLocation[];
  /** The company's business day (YYYY-MM-DD). */
  today: string;
  /** May record pit prices (the costs check, FIN1 hook). Without it the price column is not offered. */
  withPrice: boolean;
  initialLocation?: string;
}) {
  const router = useRouter();
  const [locationId, setLocationId] = useState(initialLocation || (locations.length === 1 ? locations[0].id : ""));
  const [file, setFile] = useState<File | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [mapping, setMapping] = useState<string[]>([]);
  const [fromLayout, setFromLayout] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const location = locations.find((l) => l.id === locationId) ?? null;
  const fields = PIT_FIELDS.filter((f) => f.key !== "price" || withPrice);
  const headers = sheet?.table[0] ?? [];

  const rows = useMemo(() => (sheet && sheet.table.length > 1 && mapping.length ? preparePitRows(sheet.table, mapping, today, sheet.rowNumbers, { withPrice }) : []), [sheet, mapping, today, withPrice]);
  const problems = sheet ? pitMappingProblems(mapping) : [];
  const bad = rows.filter((r) => r.errors.length);
  const good = rows.length - bad.length;
  const noted = rows.filter((r) => !r.errors.length && r.warnings.length);

  function applyLayout(h: string[], loc: PitUploaderLocation | null) {
    const saved = loc ? Object.keys(loc.columns).length > 0 : false;
    const m = mappingFromLayout(h, loc?.columns ?? {}, withPrice);
    setMapping(m);
    setFromLayout(saved && m.some(Boolean) && h.some((x) => x in (loc?.columns ?? {})));
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    setReadError(null);
    setSaveError(null);
    setSheet(null);
    const f = e.target.files?.[0] ?? null;
    setFile(f);
    if (!f) return;
    if (f.size > PIT_MAX_BYTES) return setReadError("The file is larger than 4 MB. Split the pit's report by date (for example one week per file) and upload each part.");
    if (/\.(xls|xlsb|numbers|ods)$/i.test(f.name)) return setReadError("This spreadsheet format cannot be read. In Excel, save it as an Excel Workbook (.xlsx) or as CSV UTF-8, then choose that file.");
    let read: Sheet;
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      if (looksLikeXlsx(bytes)) {
        read = readSheet(rowsToCsv(await readXlsx(bytes, browserInflate)));
      } else {
        const text = decodeSpreadsheet(bytes);
        const problem = notCsvProblem(text);
        if (problem) return setReadError(problem.startsWith("This is an Excel") ? "The Excel file could not be read. Save it again in Excel and choose it again." : problem);
        read = readSheet(text);
      }
    } catch (err) {
      return setReadError(err instanceof XlsxError ? err.message : "The file could not be read. Save it again as Excel (.xlsx) or CSV UTF-8 and choose it again.");
    }
    if (read.table.length < 2) return setReadError("The file has column names but no rows.");
    if (read.table.length - 1 > PIT_MAX_ROWS) return setReadError(`The file has ${(read.table.length - 1).toLocaleString()} rows. Upload at most ${PIT_MAX_ROWS.toLocaleString()} at a time (split it by date).`);
    setSheet(read);
    applyLayout(read.table[0], location);
  }

  function chooseColumn(field: PitField, column: string) {
    setMapping((m) => m.map((v, i) => (String(i) === column ? field : v === field ? "" : v)));
  }

  async function save() {
    if (!file || !location) return;
    setSaving(true);
    setSaveError(null);
    const form = new FormData();
    form.set("file", file);
    form.set("location_id", location.id);
    form.set("mapping", JSON.stringify(mapping));
    try {
      const res = await fetch("/tickets/pit/file", { method: "POST", body: form });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; uploadId?: string; created?: boolean; newRows?: number; alreadyRows?: number; changedRows?: number; skipped?: number };
      if (!res.ok || !body.ok || !body.uploadId) {
        setSaving(false);
        return setSaveError(body.error ?? "The file could not be saved. Try again.");
      }
      const q = new URLSearchParams({ upload: body.uploadId, saved: body.created ? "1" : "again", new: String(body.newRows ?? 0), already: String(body.alreadyRows ?? 0), changed: String(body.changedRows ?? 0), skipped: String(body.skipped ?? 0) });
      router.push(`/tickets/pit?${q}`);
    } catch {
      setSaving(false);
      setSaveError("The connection was lost. Nothing was saved; try again.");
    }
  }

  if (!locations.length) {
    return (
      <Notice tone="warning" title="Add the pit first">
        Pit files are saved for one of your pits, quarries or plants. Add it under <Link href="/fleet/locations" className="font-semibold underline">Fleet → Locations</Link> (type Quarry, Plant or Pickup), then come back here.
      </Notice>
    );
  }

  const columnOf = (f: PitField) => String(mapping.indexOf(f));
  const shownRows = rows.slice(0, PREVIEW_ROWS);

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title="1. The pit and its file" description="The ticket report the pit or quarry sends you: Excel (.xlsx) or CSV, up to 4 MB and 2,000 rows." />
        <CardBody className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Which pit is it from?" htmlFor="pit-location" required>
            <Select id="pit-location" value={locationId} onChange={(e) => { setLocationId(e.target.value); if (sheet) applyLayout(headers, locations.find((l) => l.id === e.target.value) ?? null); }}>
              <option value="">Choose the pit…</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name}{l.city ? ` · ${l.city}` : ""}</option>)}
            </Select>
          </Field>
          <Field label="The pit's file" htmlFor="pit-file" required hint={location && Object.keys(location.columns).length ? `The columns you chose last time for ${location.name} are used again.` : "The column names can be in any order; a title row above them is skipped."}>
            <input id="pit-file" type="file" accept=".xlsx,.csv,.tsv,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={onFile} disabled={!locationId}
              className="block w-full text-sm file:mr-3 file:rounded-xl file:border-0 file:bg-strong file:px-3 file:py-2 file:font-semibold file:text-white disabled:opacity-60" />
          </Field>
          {!locationId && <p className="text-sm text-muted sm:col-span-2">Choose the pit first: its column layout is remembered for next time.</p>}
          <div className="sm:col-span-2"><FormError message={readError} /></div>
        </CardBody>
      </Card>

      {sheet && location && (
        <Card>
          <CardHeader
            title="2. Which column is which"
            description={fromLayout ? `Filled in from your last ${location.name} file. Check them and change any that moved.` : "Taviron guessed from the column names. Check each one."}
            actions={fromLayout ? <Badge tone="green">Remembered</Badge> : undefined}
          />
          <CardBody className="space-y-3">
            {sheet.skipped.length > 0 && <p className="text-sm text-muted">Skipped the title above the column names: &ldquo;{sheet.skipped.join("”, “")}&rdquo;.</p>}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {fields.map((f) => (
                <Field key={f.key} label={f.label} htmlFor={`pit-col-${f.key}`} required={f.required} hint={f.hint}>
                  <Select id={`pit-col-${f.key}`} value={mapping.includes(f.key) ? columnOf(f.key) : ""} onChange={(e) => chooseColumn(f.key, e.target.value)}>
                    <option value="">{f.required ? "Choose the column…" : "Not in this file"}</option>
                    {headers.map((h, i) => <option key={i} value={String(i)}>{h || `Column ${i + 1}`}</option>)}
                  </Select>
                </Field>
              ))}
            </div>
            {!withPrice && guessPitMapping(headers, true).includes("price") && <p className="text-sm text-muted">The price column is left out: prices are material costs, recorded only by people who may see costs.</p>}
            {problems.map((p) => <FormError key={p} message={p} />)}
          </CardBody>
        </Card>
      )}

      {sheet && location && !problems.length && (
        <Card>
          <CardHeader
            title="3. Check before saving"
            description={<>
              <strong className="text-ink">{good.toLocaleString()} of {rows.length.toLocaleString()} rows</strong> will be saved for {location.name}.
              {bad.length > 0 && <> {bad.length.toLocaleString()} {bad.length === 1 ? "row has a problem and is" : "rows have problems and are"} left out (listed below; fix the file and upload it again to add them).</>}
              {" "}Rows already uploaded for this pit (same ticket number and date) are not added twice.
            </>}
          />
          {(bad.length > 0 || noted.length > 0) && (
            <CardBody className="space-y-2 border-b border-line">
              {bad.slice(0, 20).map((r) => <p key={`e${r.row}`} className="text-sm"><span className="font-semibold text-critical">Row {r.row}:</span> {r.errors.join(" ")}</p>)}
              {bad.length > 20 && <p className="text-sm text-muted">…and {bad.length - 20} more rows with problems.</p>}
              {noted.slice(0, 10).map((r) => <p key={`w${r.row}`} className="text-sm"><span className="font-semibold">Row {r.row}:</span> {r.warnings.join(" ")}</p>)}
            </CardBody>
          )}
          <TableWrap>
            <Table>
              <thead>
                <tr>
                  <Th>Row</Th>
                  <Th>Ticket</Th>
                  <Th>Date</Th>
                  <Th>Truck</Th>
                  <Th align="right">Quantity</Th>
                  <Th className="hidden md:table-cell">Material</Th>
                  {withPrice && mapping.includes("price") && <Th align="right" className="hidden sm:table-cell">Price per unit</Th>}
                </tr>
              </thead>
              <tbody>
                {shownRows.map((r) => (
                  <Tr key={r.row}>
                    <Td className="text-muted tabular">{r.row}</Td>
                    <Td className="font-semibold tabular">{r.data.ticket_number || <span className="text-critical">missing</span>}{r.errors.length > 0 && <div className="text-xs font-normal text-critical">Not saved</div>}</Td>
                    <Td className="tabular">{r.data.ticket_date ? formatDate(r.data.ticket_date) : <span className="text-critical">–</span>}{r.data.ticket_time && <span className="text-muted"> {r.data.ticket_time}</span>}</Td>
                    <Td>{r.data.truck || <span className="text-muted">none</span>}</Td>
                    <Td align="right" className="tabular">{r.data.quantity ? `${r.data.quantity} ${r.data.unit}` : <span className="text-critical">–</span>}</Td>
                    <Td className="hidden md:table-cell">{r.data.material || <span className="text-muted">–</span>}</Td>
                    {withPrice && mapping.includes("price") && <Td align="right" className="hidden sm:table-cell tabular">{r.data.price_per_unit_cents !== null ? formatCents(r.data.price_per_unit_cents) : <span className="text-muted">–</span>}</Td>}
                  </Tr>
                ))}
              </tbody>
            </Table>
          </TableWrap>
          {rows.length > PREVIEW_ROWS && <p className="px-5 py-2 text-sm text-muted sm:px-6">Showing the first {PREVIEW_ROWS} of {rows.length.toLocaleString()} rows.</p>}
          <CardBody className="flex flex-wrap items-center gap-3 border-t border-line">
            <Button onClick={save} loading={saving} disabled={saving || good === 0} icon={<FileSpreadsheet className="size-4" aria-hidden />}>
              {good === 0 ? "Nothing to save" : `Save ${good.toLocaleString()} pit ticket${good === 1 ? "" : "s"}`}
            </Button>
            <span className="text-sm text-muted">Saving changes none of your tickets. Matches and differences are shown next, for you to check.</span>
            <div className="w-full"><FormError message={saveError} /></div>
          </CardBody>
        </Card>
      )}
    </div>
  );
}
