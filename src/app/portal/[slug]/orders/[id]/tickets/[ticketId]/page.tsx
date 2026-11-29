import Link from "next/link";
import { notFound } from "next/navigation";
import { formatMoment, formatQuantity, portalWords } from "@/lib/portal";
import { portalCall, requirePortalCustomer } from "@/server/portal";
import { PrintButton } from "@/components/portal/print-button";

export const metadata = { title: "Delivery Ticket" };

const UUID = /^[0-9a-f-]{36}$/;
type Ticket = {
  number: string; delivered_at: string; quantity: number; unit: string; confirmed: boolean; reference: string; material: string | null;
  order: { number: string; site: string; project: string; po: string };
  company: { name: string; contact_phone: string; contact_email: string; logo: string };
  customer: string;
};
type Proof = { photos: string[]; location: { lat: number; lng: number; accuracy: number | null; at: string } | null };

/** The customer's copy of one delivery ticket: printable, without driver, truck or internal review details. */
export default async function PortalTicket({ params }: { params: Promise<{ slug: string; id: string; ticketId: string }> }) {
  const { slug, id, ticketId } = await params;
  const c = await requirePortalCustomer(slug, `/portal/${slug}/orders/${id}/tickets/${ticketId}`);
  if (!c.features.documents || !UUID.test(ticketId)) notFound();
  const t = await portalCall<Ticket>("portal_ticket", { p_slug: slug, p_ticket: ticketId });
  const delivered = formatMoment(t.delivered_at, c.timezone);
  const { say } = portalWords(c.industry);
  // Proof of delivery (B98): photos and where the ticket was submitted, for confirmed tickets only.
  const proof = t.confirmed ? await portalCall<Proof>("portal_ticket_proof", { p_slug: slug, p_ticket: ticketId }).catch(() => null) : null;
  return (
    <div className="space-y-4">
      {/* On a phone the back link and the actions stack, and each action stays on one line (UX day-1). */}
      <div className="no-print flex flex-col gap-3 text-sm sm:flex-row sm:items-center sm:justify-between">
        <Link href={`/portal/${slug}/orders/${id}`} className="text-muted hover:text-ink hover:underline">← Order {t.order.number}</Link>
        <span className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {c.features.support ? <Link href={`/portal/${slug}/support/new?order=${id}&ticket=${ticketId}`} className="font-semibold whitespace-nowrap text-brand-fg hover:underline">{say("Question about this ticket?")}</Link> : null}
          <PrintButton />
        </span>
      </div>
      <article className="force-light rounded-panel border border-line/70 bg-card shadow-card p-6 text-ink">
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-4">
          <div>
            <p className="text-lg font-bold">{t.company.name}</p>
            <p className="text-sm text-muted">{[t.company.contact_phone, t.company.contact_email].filter(Boolean).join(" · ")}</p>
          </div>
          <div className="text-right">
            <p className="text-sm text-muted">{say("Delivery ticket")}</p>
            <p className="text-lg font-bold">{t.number}</p>
          </div>
        </header>
        <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          <Row label="Customer" value={t.customer} />
          <Row label="Order" value={t.order.number} />
          <Row label="Delivered" value={delivered} />
          <Row label={say("Job site")} value={t.order.site} />
          <Row label={say("Material")} value={t.material ?? ""} />
          <Row label="Quantity" value={formatQuantity(t.quantity, t.unit)} />
          {t.order.po ? <Row label="PO" value={t.order.po} /> : null}
          {t.order.project ? <Row label="Project" value={t.order.project} /> : null}
          {t.reference ? <Row label="Reference" value={t.reference} /> : null}
          <Row label="Status" value={t.confirmed ? "Confirmed" : "Being checked by our office"} />
          {proof?.location ? (
            <div className="sm:col-span-2">
              <dt className="text-muted">Submitted at</dt>
              {/* The map first, in words; the raw coordinates follow in small print (portal walkthrough 2026-11-29). */}
              <dd className="font-semibold">
                <a className="no-print underline" href={`https://www.openstreetmap.org/?mlat=${proof.location.lat}&mlon=${proof.location.lng}#map=17/${proof.location.lat}/${proof.location.lng}`} target="_blank" rel="noopener noreferrer">Show on a map</a>
                {proof.location.accuracy ? <span className="font-normal text-muted"> (accurate to about {Math.round(Number(proof.location.accuracy))} m)</span> : null}
              </dd>
              <dd className="text-xs text-muted tabular">Coordinates {Number(proof.location.lat).toFixed(5)}, {Number(proof.location.lng).toFixed(5)}</dd>
              <dd className="text-xs text-muted">{say("Recorded by the driver's phone when the ticket was sent.")}</dd>
            </div>
          ) : null}
        </dl>
        {proof && proof.photos.length > 0 ? (
          <section aria-label={say("Ticket photos")} className="mt-5 border-t border-line pt-4">
            <h2 className="text-sm font-semibold text-muted">{say("Ticket photos")}</h2>
            <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3">
              {proof.photos.map((p, i) => (
                <a key={p} href={`/portal/${slug}/ticket-photos/${p}`} target="_blank" rel="noopener noreferrer" className="block overflow-hidden rounded-lg border border-line">
                  {/* eslint-disable-next-line @next/next/no-img-element -- short-lived signed link, not an optimizable asset */}
                  <img src={`/portal/${slug}/ticket-photos/${p}`} alt={`Ticket photo ${i + 1}`} className="aspect-[4/3] w-full object-cover" />
                </a>
              ))}
            </div>
          </section>
        ) : null}
      </article>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-muted">{label}</dt>
      <dd className="font-semibold">{value || "–"}</dd>
    </div>
  );
}
