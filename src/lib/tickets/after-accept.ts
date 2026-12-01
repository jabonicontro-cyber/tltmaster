// After a ticket is accepted outside the review queue, or as the last one in it, its own page shows the next step
// (owner walkthrough 2026-11-30: accepting was a dead end). The page reads these parameters (done, doneId, doneNo), the
// same ones the review queue already uses to say "Accepted TKT-1021. This is the next ticket."

/** The ticket's own page after it was accepted, keeping its queue and return link; one-off notices are dropped. */
export function acceptedHref(pathname: string, search: string, ticketId: string, ticketNumber: string): string {
  const params = new URLSearchParams(search);
  for (const k of ["done", "doneId", "doneNo", "saved", "photo", "count", "failed", "accept"]) params.delete(k);
  params.set("done", "accepted");
  params.set("doneId", ticketId);
  params.set("doneNo", ticketNumber);
  return `${pathname}?${params}`;
}
