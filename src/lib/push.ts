// Lock-screen notifications (APP1, owner decisions 2026-11-27; docs/COMPANION_APP.md). Shared by the server sender and
// the native app's tap handler. The lock screen shows only the kind of update and the time: the words come from this
// fixed list, the time from a label the database already restricts to "Tue Dec 2, 6:00 AM". Never a customer name, an
// address, message text or an id.

export const PUSH_KINDS = ["load_new", "load_changed", "truck_changed", "stop_added", "load_canceled", "message", "critical", "catch_up"] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** "Tue Dec 2, 6:00 AM" or "Tue Dec 2": the same rule as the outbox's check constraint (20261120024800). */
const TIME_LABEL = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9]|[12][0-9]|3[01])(, ([1-9]|1[0-2]):[0-5][0-9] (AM|PM))?$/;

export function isPushKind(v: unknown): v is PushKind {
  return typeof v === "string" && (PUSH_KINDS as readonly string[]).includes(v);
}

const LOAD_WORDS: Partial<Record<PushKind, string>> = {
  load_new: "New load",
  load_changed: "Load changed",
  truck_changed: "Truck changed",
  stop_added: "Stop added",
  // Owner decision 11 (2026-11-27): a canceled assignment is told too, the kind and the time only.
  load_canceled: "Assignment canceled",
};

/** The lock-screen text for a push: a title and, for some kinds, a short fixed line. */
export function pushText(kind: PushKind, timeLabel: string, count = 1): { title: string; body?: string } {
  const label = TIME_LABEL.test(timeLabel) ? timeLabel : "";
  const words = LOAD_WORDS[kind];
  if (words) return { title: label ? `${words}: ${label}` : words };
  if (kind === "message") return { title: "New message from dispatch" };
  if (kind === "critical") return { title: "Critical alert", body: "Open Taviron when it is safe." };
  const n = Number.isInteger(count) && count > 0 ? Math.min(count, 999) : 1;
  return { title: n === 1 ? "1 update waiting" : `${n} updates waiting` };
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Where a tap may go: My Day, My jobs, Communications, one conversation or one alert. Nothing else, never another site. */
const PUSH_PATH = new RegExp(`^/(driver|maintenance/my-jobs|communications|communications/(c|alerts)/${UUID})$`);

/** The deep link from a push, when it is one of the allowed same-site paths; otherwise null (the tap opens nothing new). */
export function safePushPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 120) return null;
  return PUSH_PATH.test(value) ? value : null;
}

/**
 * Whether this session may register the phone for notifications: never in a demo company (nothing is ever sent from a
 * demo, DEMO_TENANTS §2) and never during a Taviron support visit (support never receives a company's pushes).
 */
export function pushAllowed(access: { isDemo?: boolean; support?: unknown } | null | undefined): boolean {
  return Boolean(access) && !access!.isDemo && !access!.support;
}
