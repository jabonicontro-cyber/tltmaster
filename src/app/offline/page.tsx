import { OfflineScreen } from "@/components/companion/offline-day";

export const metadata = { title: "No connection" };
export const dynamic = "force-static";

/**
 * Shown by the companion app's service worker when a page cannot be loaded (public/sw.js). The page itself holds no
 * company data. On a driver's phone it shows the day saved there (B133, owner 2026-11-02), plainly marked with the time
 * it was read, and lets the driver save tickets, inspections and Arrived/Left taps to send later. The company's name
 * and colour come from that saved day too; without one the page keeps the neutral default look.
 */
export default function OfflinePage() {
  return <OfflineScreen />;
}
