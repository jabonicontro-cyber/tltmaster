import "server-only";

// The secure "Pay this invoice" link for invoice and reminder emails (PAY2, planned: Stripe Connect, after PAY1). A
// placeholder hook so reminders (CASH1) pick the link up once online payments exist; until then there is none, and the
// email shows nothing in its place. Never returns a made-up or unusable link.
export async function invoicePayLink(invoiceId: string): Promise<string | null> {
  void invoiceId; // PAY2 will look up this invoice's pay link
  return null;
}
