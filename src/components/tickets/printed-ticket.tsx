import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { PAD_UNITS, type PrintedCompany } from "@/lib/tickets/pads";

// One printed delivery ticket (TKP1, the owner-approved layout): the company's logo, name and phone at the top left,
// the ticket number in large red figures at the top right under "TICKET NO." (the same spot on every ticket, so a
// person and the AI ticket reader always find it), then labelled lines, the signature and printed name, and a footer.
// Used for blank pads (empty lines to fill in by hand) and for the printed copy of a ticket in Taviron (filled lines).
// Always light (force-light): it is a paper document.

export interface PrintedField {
  label: string;
  /** undefined: an empty line to fill in by hand. */
  value?: string;
  wide?: boolean;
  /** Prints the unit boxes (tons, yd³, loads) under the line. */
  units?: boolean;
}

export function initials(name: string): string {
  const words = name.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "T").slice(0, 2)).toUpperCase();
}

export function PrintedTicket({ company, title, number, fields, footer, footerRight, stamp, className }: {
  company: PrintedCompany;
  /** "Delivery ticket" in the company's words. */
  title: string;
  number: string;
  fields: PrintedField[];
  footer: ReactNode;
  footerRight?: string;
  /** A large word across the top, for example VOIDED. */
  stamp?: string;
  className?: string;
}) {
  return (
    <section
      aria-label={`${title} ${number}`}
      data-testid="printed-ticket"
      className={cn("printed-ticket relative flex flex-col rounded-md border-2 border-ink bg-card px-5 py-4 text-ink [print-color-adjust:exact]", className)}
    >
      <header className="mb-3 flex items-start justify-between gap-4 border-b-2 border-ink pb-2.5">
        <div className="flex min-w-0 items-center gap-3">
          {company.logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element -- the company's own logo, served by /brand/logo
            <img src={company.logoUrl} alt="" className="h-11 w-auto max-w-[9rem] object-contain" />
          ) : (
            <span aria-hidden className="grid size-11 shrink-0 place-items-center rounded-lg bg-ink text-base font-extrabold text-white">{initials(company.name)}</span>
          )}
          <div className="min-w-0">
            <p className="truncate text-lg leading-tight font-extrabold">{company.name}</p>
            <p className="text-xs text-muted">{[company.phone, title].filter(Boolean).join(" · ")}</p>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className="text-[0.65rem] font-semibold tracking-[0.12em] text-muted">TICKET NO.</p>
          <p className="font-mono text-[1.75rem] leading-none font-bold tracking-wide text-critical" data-testid="ticket-number">{number}</p>
        </div>
      </header>
      {stamp ? (
        <p aria-hidden className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 -rotate-12 rounded border-4 border-critical px-4 text-5xl font-black tracking-widest text-critical/60">{stamp}</p>
      ) : null}
      <dl className="grid grid-cols-2 gap-x-5 gap-y-2">
        {fields.map((f) => (
          <div key={f.label} className={cn(f.wide && "col-span-2")}>
            <dt className="text-[0.65rem] font-semibold tracking-[0.08em] text-muted uppercase">{f.label}</dt>
            <dd className="min-h-7 border-b border-ink pt-1 text-[0.95rem] leading-snug font-semibold">{f.value ?? ""}</dd>
            {f.units ? (
              <dd className="mt-1 flex flex-wrap items-center gap-x-3 text-[0.65rem] font-semibold tracking-[0.08em] text-muted uppercase">
                Unit
                {PAD_UNITS.map((u) => (
                  <span key={u} className="inline-flex items-center gap-1 normal-case tracking-normal text-ink">
                    <span aria-hidden className="inline-block size-4 border border-ink" />
                    {u}
                  </span>
                ))}
              </dd>
            ) : null}
          </div>
        ))}
      </dl>
      <div className="mt-auto grid grid-cols-[2fr_1fr] gap-5 pt-4">
        <div>
          <p className="text-[0.65rem] font-semibold tracking-[0.08em] text-muted uppercase">Received by (signature)</p>
          <p className="h-8 border-b border-ink" />
        </div>
        <div>
          <p className="text-[0.65rem] font-semibold tracking-[0.08em] text-muted uppercase">Printed name</p>
          <p className="h-8 border-b border-ink" />
        </div>
      </div>
      <footer className="mt-2 flex items-center justify-between gap-3 text-[0.7rem] text-muted">
        <span>{footer}</span>
        {footerRight ? <span className="font-semibold tracking-wide">{footerRight}</span> : null}
      </footer>
    </section>
  );
}
