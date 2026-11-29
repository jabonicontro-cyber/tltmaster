// "Something's wrong / Suggest something" (FB1, owner 2026-11-28; migration 20261120026300). Shared, pure helpers:
// kinds and statuses with their plain words, the context the app attaches (page path only, app mode), and the email to
// the Taviron team. The database decides the company, the person, their role and whether it is a demo.
import { renderEmailHtml } from "@/lib/email/html";

export const FEEDBACK_KINDS = ["problem", "suggestion"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];
export const FEEDBACK_KIND_LABELS: Record<FeedbackKind, string> = { problem: "Something's wrong", suggestion: "Suggestion" };

export const FEEDBACK_STATUSES = ["new", "looking", "fixed", "wont_fix"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];
export const FEEDBACK_STATUS_LABELS: Record<FeedbackStatus, string> = { new: "New", looking: "Looking", fixed: "Fixed", wont_fix: "Won't fix" };
/** What the reporter reads under Help. */
export const FEEDBACK_STATUS_FOR_REPORTER: Record<FeedbackStatus, string> = {
  new: "Received, not looked at yet", looking: "Taviron is looking at it", fixed: "Fixed", wont_fix: "Not planned",
};
export const FEEDBACK_STATUS_TONES: Record<FeedbackStatus, "blue" | "amber" | "green" | "gray"> = { new: "blue", looking: "amber", fixed: "green", wont_fix: "gray" };

export const FEEDBACK_FILTERS = [
  { key: "open", label: "Open" },
  { key: "new", label: "New" },
  { key: "looking", label: "Looking" },
  { key: "fixed", label: "Fixed" },
  { key: "wont_fix", label: "Won't fix" },
  { key: "all", label: "All" },
] as const;
export type FeedbackFilter = (typeof FEEDBACK_FILTERS)[number]["key"];

export const FEEDBACK_MIN_CHARS = 5;
export const FEEDBACK_MAX_CHARS = 4000;
export const FEEDBACK_REPLY_MAX = 1000;
/** Screenshot limit (the bucket and the database check the same). */
export const FEEDBACK_SCREENSHOT_MAX_BYTES = 4 * 1024 * 1024;

export type FeedbackAppMode = "phone" | "desktop" | "app";
export const APP_MODE_LABELS: Record<FeedbackAppMode, string> = { phone: "Phone", desktop: "Computer or tablet", app: "Taviron app" };

/** The window event that opens the form (from the profile menu and the Help panel). */
export const OPEN_FEEDBACK = "taviron:open-feedback";

export const isFeedbackKind = (v: unknown): v is FeedbackKind => typeof v === "string" && (FEEDBACK_KINDS as readonly string[]).includes(v);
export const isFeedbackStatus = (v: unknown): v is FeedbackStatus => typeof v === "string" && (FEEDBACK_STATUSES as readonly string[]).includes(v);
export const isFeedbackFilter = (v: unknown): v is FeedbackFilter => typeof v === "string" && FEEDBACK_FILTERS.some((f) => f.key === v);

/** Query keys that only ever name an open tab or list ("?tab=invoicing", "?view=exceptions", "?state=suggested"). */
const TAB_KEYS = ["tab", "view", "state", "show"] as const;

/**
 * The page the person was on: the path, plus the open tab when the address names one (walkthrough 2026-11-29: "the
 * report should say which tab"). Nothing else from the query or fragment is kept (it can hold names, phone numbers or
 * search words), only a tab name of plain lowercase letters, digits, "_" or "-", and nothing unusual. The database
 * applies the same rule again (feedback_submit, 20261120027000).
 */
export function feedbackPage(path: unknown): string {
  if (typeof path !== "string") return "";
  const [beforeHash] = path.split("#");
  const [rawPath, query = ""] = beforeHash.split("?");
  const p = rawPath.slice(0, 200);
  if (!/^\/[A-Za-z0-9/_.~%-]{0,199}$/.test(p)) return "";
  const params = new URLSearchParams(query);
  for (const key of TAB_KEYS) {
    const value = params.get(key);
    if (value && /^[a-z][a-z0-9_-]{0,39}$/.test(value)) return `${p}?${key}=${value}`;
  }
  return p;
}

/** Phone below 768 px wide (the app's phone layout), otherwise computer or tablet; the store app is decided by the server. */
export function appModeFromWidth(width: number): "phone" | "desktop" {
  return width > 0 && width < 768 ? "phone" : "desktop";
}

/** A short app version: the deployment's commit (first 12 characters), "local" without one. */
export function appVersion(commit: string | undefined | null): string {
  const c = (commit ?? "").trim();
  return /^[A-Za-z0-9._-]{1,40}$/.test(c) ? c.slice(0, 12) : "local";
}

export interface FeedbackForEmail {
  id: string; company: string; kind: FeedbackKind; message: string; page: string; role: string; viewing_as: string | null;
  app_mode: FeedbackAppMode; app_version: string; has_screenshot: boolean; created_at: string; from_name: string;
}

/** The email to the Taviron team for one report: the details and a link to the console list. */
export function feedbackEmail(r: FeedbackForEmail, opts: { consoleUrl: string }): { subject: string; text: string; html: string } {
  const label = FEEDBACK_KIND_LABELS[r.kind] ?? "Report";
  const firstLine = r.message.trim().split(/\r?\n/)[0].slice(0, 70);
  const subject = `${label}: ${r.company} · ${firstLine}`;
  const details: Array<[string, string]> = [
    ["From", `${r.from_name}${r.role ? ` (${r.role.replace(/_/g, " ")})` : ""}`],
    ["Company", r.company],
    ["Page", r.page || "Not known"],
    ["App", `${APP_MODE_LABELS[r.app_mode] ?? r.app_mode}, version ${r.app_version || "not known"}`],
    ...(r.viewing_as ? [["Demo view", r.viewing_as] as [string, string]] : []),
    ["Screenshot", r.has_screenshot ? "Yes, open it in the console" : "None"],
  ];
  const intro = `A new report from the app (${label.toLowerCase()}).`;
  return {
    subject,
    text: [intro, "", r.message.trim(), "", ...details.map(([k, v]) => `${k}: ${v}`), "", `Open the list: ${opts.consoleUrl}`].join("\n"),
    html: renderEmailHtml({
      preheader: firstLine, heading: `${label}: ${r.company}`, paragraphs: [intro, r.message.trim()], details,
      action: { label: "Open the feedback list", url: opts.consoleUrl },
      footer: "Sent by Taviron for each report from the app's Something's wrong / Suggest button.",
    }),
  };
}

