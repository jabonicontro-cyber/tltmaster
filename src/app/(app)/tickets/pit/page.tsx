import Link from "next/link";
import { FileSpreadsheet, Upload } from "lucide-react";
import { PitRowItem } from "@/components/tickets/pit-rows";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Select } from "@/components/ui/form";
import { PageHeader } from "@/components/ui/page-header";
import { EmptyState, Notice } from "@/components/ui/states";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/dates";
import { vocabulary } from "@/lib/industry";
import { can } from "@/lib/permissions";
import { uuid } from "@/lib/schemas/common";
import { canSeePitCosts, PIT_STATE_HELP, PIT_STATE_LABELS, PIT_STATES, type PitState } from "@/lib/tickets/pit";
import { requirePagePermission } from "@/server/auth";
import { pitList, pitLocations, pitUploads } from "@/server/data/pit-tickets";
import { businessToday, getSettings } from "@/server/data/settings";

export const metadata = { title: "Pit tickets" };

type Search = { state?: string; pit?: string; upload?: string; saved?: string; new?: string; already?: string; changed?: string; skipped?: string };

const TONES: Record<PitState, "amber" | "critical-soft" | "blue" | "green" | "gray"> = { difference: "amber", not_ticketed: "critical-soft", suggested: "blue", matched: "green", not_ours: "gray" };
const n = (v: string | undefined) => Math.max(0, Number.parseInt(v ?? "0", 10) || 0);

/**
 * Pit tickets (PT1): the pit's ticket reports compared with the company's tickets. Differences and hauled-but-not-
 * ticketed loads first; suggestions wait for a person; matching is recalculated on every visit, so a ticket entered or
 * corrected elsewhere shows here at once.
 */
export default async function PitTicketsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const access = await requirePagePermission("tickets.review");
  const sp = await searchParams;
  const locationId = sp.pit && uuid.safeParse(sp.pit).success ? sp.pit : undefined;
  const uploadId = sp.upload && uuid.safeParse(sp.upload).success ? sp.upload : undefined;
  const requested = (PIT_STATES as readonly string[]).includes(sp.state ?? "") ? (sp.state as PitState) : undefined;
  const [locations, all, uploads, { timezone }, settings] = await Promise.all([
    pitLocations(),
    // With a list asked for, one call gives its rows and every count; otherwise the counts first pick the list to open.
    pitList({ locationId, uploadId, state: requested, limit: requested ? 200 : 1 }),
    pitUploads(8),
    businessToday(),
    getSettings().catch(() => null),
  ]);
  const words = vocabulary(settings?.industry);
  const crumbs = [{ label: words.documents, href: "/tickets" }, { label: "Pit tickets" }];
  const header = (
    <PageHeader
      title="Pit tickets"
      crumbs={crumbs}
      description="The pit's ticket reports next to your tickets: what matches, what differs, and what was hauled but never ticketed. Nothing changes your tickets by itself."
      actions={locations !== null ? <ButtonLink href="/tickets/pit/upload" icon={<Upload className="size-4" aria-hidden />}>Upload a pit file</ButtonLink> : undefined}
    />
  );
  if (locations === null || all === null) {
    return (
      <>
        {header}
        <Notice tone="warning" title="Not available yet">Pit ticket matching needs a database update that is not installed yet.</Notice>
      </>
    );
  }
  const counts = all.counts;
  const first = PIT_STATES.find((s) => (counts[s] ?? 0) > 0) ?? "difference";
  const state: PitState = requested ?? first;
  const list = requested ? all : await pitList({ locationId, uploadId, state, limit: 200 });
  const rows = list?.rows ?? [];
  const showPrice = canSeePitCosts(access) && Boolean(list?.prices_shown);
  const canEdit = can(access, "tickets.edit");
  const upload = uploadId ? uploads.find((u) => u.id === uploadId) : undefined;
  const locName = (id: string) => locations.find((l) => l.id === id)?.name ?? "a pit";
  const href = (next: Partial<Record<"state" | "pit" | "upload", string | undefined>>) => {
    const q = new URLSearchParams();
    const v = { state, pit: locationId, upload: uploadId, ...next };
    for (const [k, val] of Object.entries(v)) if (val) q.set(k, val);
    return `/tickets/pit?${q}`;
  };
  const total = PIT_STATES.reduce((s, k) => s + (counts[k] ?? 0), 0);

  return (
    <>
      {header}
      {sp.saved && (
        <div className="mb-4">
          <Notice title={sp.saved === "again" ? "This file was already uploaded" : "Pit file saved"}>
            {sp.saved === "again"
              ? "The same file for the same pit was uploaded before, so nothing was added. Its pit tickets are below."
              : <>{n(sp.new)} new pit ticket{n(sp.new) === 1 ? "" : "s"} saved{n(sp.already) ? `; ${n(sp.already)} ${n(sp.already) === 1 ? "was" : "were"} already uploaded and kept as ${n(sp.already) === 1 ? "it was" : "they were"}` : ""}{n(sp.changed) ? ` (${n(sp.changed)} of them with other figures in this file: check them with the pit)` : ""}{n(sp.skipped) ? `; ${n(sp.skipped)} row${n(sp.skipped) === 1 ? "" : "s"} with problems left out` : ""}. Start with the differences and the loads hauled but not ticketed.</>}
          </Notice>
        </div>
      )}

      {total === 0 && !uploadId && !locationId ? (
        <Card>
          <EmptyState
            icon={<FileSpreadsheet className="size-6" />}
            title="No pit files yet"
            description="Upload the ticket report your pit or quarry sends you (Excel or CSV). Taviron shows which of its tickets match yours, which differ, and which loads were hauled but never ticketed."
            action={<ButtonLink href="/tickets/pit/upload" icon={<Upload className="size-4" aria-hidden />}>Upload a pit file</ButtonLink>}
          />
        </Card>
      ) : (
        <>
          <form action="/tickets/pit" className="mb-3 flex flex-wrap items-end gap-2">
            <input type="hidden" name="state" value={state} />
            <label className="text-sm">
              <span className="mb-1 block font-semibold">Pit</span>
              <Select name="pit" defaultValue={locationId ?? ""} aria-label="Pit">
                <option value="">All pits</option>
                {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </Select>
            </label>
            <button type="submit" className="h-10 rounded-full border border-line bg-card px-4 text-sm font-semibold hover:bg-surface">Show</button>
            {upload && (
              <p className="text-sm text-muted">
                Showing the file &ldquo;{upload.file_name || "unnamed"}&rdquo; ({locName(upload.location_id)}, {formatDateTime(upload.uploaded_at, timezone)}). <Link href={href({ upload: undefined })} className="font-semibold text-brand-fg underline">Show all files</Link>
              </p>
            )}
          </form>

          <nav aria-label="Pit ticket lists" className="mb-4 flex w-fit max-w-full gap-1 overflow-x-auto rounded-full bg-ink/[0.05] p-1">
            {PIT_STATES.map((k) => (
              <Link key={k} href={href({ state: k })} aria-current={k === state ? "page" : undefined}
                className={cn("flex h-8 pointer-coarse:h-11 items-center gap-1.5 rounded-full px-4 text-sm font-semibold whitespace-nowrap transition-colors duration-150", k === state ? "bg-card text-ink shadow-xs" : "text-muted hover:text-ink")}>
                <span className="pill-text">{PIT_STATE_LABELS[k]}</span>
                <Badge tone={(counts[k] ?? 0) > 0 ? TONES[k] : "gray"}>{counts[k] ?? 0}</Badge>
              </Link>
            ))}
          </nav>

          <Card className="mb-5">
            <CardHeader title={`${PIT_STATE_LABELS[state]} (${counts[state] ?? 0})`} description={PIT_STATE_HELP[state]} />
            {rows.length === 0 ? (
              <EmptyState
                title={state === "difference" ? "No differences" : state === "not_ticketed" ? "Every pit ticket has a ticket" : state === "suggested" ? "Nothing to confirm" : state === "matched" ? "No matches yet" : "Nothing marked Not ours"}
                description={state === "matched" ? "Matches appear when your tickets carry the pit's ticket number as their paper / scale number." : "Nothing to do here for this selection."}
              />
            ) : (
              <ul className="divide-y divide-line" aria-label={PIT_STATE_LABELS[state]}>
                {rows.map((r) => <PitRowItem key={r.id} row={r} timeZone={timezone} canEdit={canEdit} showPrice={showPrice} />)}
              </ul>
            )}
            {(list?.total ?? 0) > rows.length && <p className="border-t border-line px-5 py-2 text-sm text-muted sm:px-6">Showing the newest {rows.length} of {list?.total}. Choose one pit or one file to see the rest.</p>}
          </Card>
        </>
      )}

      {uploads.length > 0 && (
        <Card>
          <CardHeader title="Recent pit files" description="Each file is recorded once; a pit ticket already uploaded (same pit, number and date) is never added twice." />
          <ul className="divide-y divide-line" aria-label="Recent pit files">
            {uploads.map((u) => (
              <li key={u.id} className="flex flex-wrap items-baseline justify-between gap-2 px-5 py-3 sm:px-6">
                <span className="min-w-0">
                  <Link href={`/tickets/pit?upload=${u.id}`} className="font-semibold hover:underline">{u.file_name || "Unnamed file"}</Link>
                  {u.is_sample && <Badge tone="gray" className="ml-2">Sample</Badge>}
                  <span className="block text-sm text-muted">{locName(u.location_id)} · {formatDateTime(u.uploaded_at, timezone)}</span>
                </span>
                <span className="text-sm text-muted tabular">{u.new_rows} new{u.already_rows ? ` · ${u.already_rows} already uploaded` : ""}{u.changed_rows ? ` · ${u.changed_rows} with other figures` : ""}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
