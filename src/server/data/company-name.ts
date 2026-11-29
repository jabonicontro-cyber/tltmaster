import "server-only";
import { getAccess } from "@/server/auth";

/**
 * The company's name on what customers see (printed tickets and pads, invoices, payment reminders): the same name the
 * app shows at the top for this company (companies.name, read by my_access), so a document never carries another name
 * than the app (walkthrough 2026-11-29: pads said "Prairie Lantern Freight" under a "Riverbend Stone Co." header).
 * An invoice issued by a billing business still carries that business's name (its own choice). The fallback is used
 * only when the session has no company name.
 */
export async function customerFacingCompanyName(fallback: string | null | undefined = ""): Promise<string> {
  const access = await getAccess().catch(() => null);
  return access?.companyName?.trim() || fallback?.trim() || "";
}
