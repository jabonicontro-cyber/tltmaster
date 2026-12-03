/** Cookie holding this browser's sidebar choice ("pinned" or "rail"); read by the app layout so the first render is right. */
export const SIDEBAR_COOKIE = "taviron-sidebar";

/**
 * Without a choice the sidebar follows the window (owner 2026-12-03: "on a 32 in monitor I don't really need the side
 * bar to collapse… on a 11-12 laptop I probably would"): open with labels from this width up, the icon rail below it.
 * A page cannot measure inches, only CSS pixels: a large monitor is usually 1,900+, an 11–13" laptop 1,100–1,500.
 */
export const SIDEBAR_WIDE_MIN_PX = 1600;

/** Last width seen by this browser ("wide" or "narrow"), so a full page load renders the automatic state without a flash.
 * Only a hint: it is never a choice, and the window is measured again on every load. */
export const SIDEBAR_WIDE_COOKIE = "taviron-sidebar-wide";
