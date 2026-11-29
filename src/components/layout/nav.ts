import {
  Sunrise,
  BarChart3, Calculator, Boxes, ShieldAlert, CalendarClock, IdCard, ReceiptText, Siren, Route, MessageSquareWarning, CalendarRange, ClipboardCheck, ClipboardList, FileText, Settings, Ticket, Truck, Users, Wrench, CalendarOff, MessagesSquare, Workflow, Wallet, Globe, LifeBuoy,
  type LucideIcon,
} from "lucide-react";
import { canSeeCosts, canSeeSalesTotals, type Permission } from "@/lib/permissions";
import { isDriverOnly, isMechanicOnly } from "@/lib/companion";

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Shown only when the user has this permission. */
  permission?: Permission;
  /** Shown when the user has at least one of these permissions. */
  anyOf?: Permission[];
  /** Module not built yet — shown with a "Coming soon" label (owner 2026-10-13). */
  planned?: boolean;
  /** Sidebar group heading this item sits under (none: the top group). */
  group?: NavGroup;
  /** Shown to an outside accountant's sign-in (B134); every other item is hidden from it. */
  accountant?: boolean;
  /** An extra rule on the login's permissions (menu only; the page checks again on the server). */
  showFor?: (permissions: readonly string[]) => boolean;
}

/**
 * Company settings are not a driver's or a mechanic's work (walkthrough P14, owner 2026-11-12): a driver-only or
 * mechanic-only login does not get Settings in the menu, and the page sends them to their own start page. This only
 * narrows what is shown; database rules are unchanged.
 */
export const settingsShownTo = (permissions: readonly string[]) => !isDriverOnly(permissions) && !isMechanicOnly(permissions);

export type NavGroup = "Sales" | "Operations" | "Finance" | "Company";

export const NAV_ITEMS: NavItem[] = [
  { href: "/driver", label: "My Day", icon: Route, permission: "driver.portal" },
  // One home for everyone with office, dispatch, shop or sales responsibilities (drivers start on My Day).
  { href: "/briefing", label: "Morning briefing", icon: Sunrise, anyOf: ["dispatch.view", "billing.view"] },
  { href: "/command-center", label: "Command Center", icon: Siren, anyOf: ["dispatch.view", "tickets.view", "billing.view", "fleet.view", "field_reports.view", "orders.view", "quotes.view"] },
  // Everyone: messages need comms.message, but alerts and announcements addressed to a person are always theirs to read.
  { href: "/communications", label: "Communications", icon: MessagesSquare },
  { href: "/customers", label: "Customers", icon: Users, permission: "customers.view", group: "Sales" },
  { href: "/quotes", label: "Quotes", icon: FileText, permission: "quotes.view", group: "Sales" },
  // The company's own customers' portal (B66): requests to answer, access, help articles, settings.
  { href: "/support", label: "Support", icon: LifeBuoy, permission: "customers.view", group: "Sales" },
  { href: "/customer-portal", label: "Customer Portal", icon: Globe, permission: "customers.view", group: "Sales" },
  { href: "/materials", label: "Materials & Pricing", icon: Boxes, permission: "materials.view", group: "Sales" },
  { href: "/orders", label: "Orders", icon: ClipboardList, permission: "orders.view", group: "Operations" },
  { href: "/dispatch", label: "Dispatch", icon: CalendarRange, permission: "dispatch.view", group: "Operations" },
  { href: "/tickets", label: "Delivery Tickets", icon: Ticket, permission: "tickets.view", group: "Operations" },
  { href: "/field-reports", label: "Driver Reports", icon: MessageSquareWarning, permission: "field_reports.view", group: "Operations" },
  // End-of-day close-out (EOD1): dispatch or ticket review closes each day.
  { href: "/close-out", label: "Close the day", icon: ClipboardCheck, anyOf: ["dispatch.edit", "tickets.review"], group: "Operations" },
  { href: "/fleet", label: "Fleet", icon: Truck, permission: "fleet.view", group: "Operations" },
  { href: "/maintenance", label: "Maintenance", icon: Wrench, permission: "maintenance.view", group: "Operations" },
  { href: "/safety", label: "Safety", icon: ShieldAlert, permission: "safety.view", group: "Operations" },
  { href: "/accountant", label: "Accountant view", icon: Calculator, permission: "accounting.view", group: "Finance", accountant: true },
  { href: "/billing", label: "Billing", icon: ReceiptText, permission: "billing.view", group: "Finance", accountant: true },
  // Billing is the office's daily work list; Order to Cash the read-only overview of every order (O2C1, owner 2026-11-17).
  { href: "/order-to-cash", label: "Order to Cash", icon: Workflow, permission: "billing.view", group: "Finance" },
  { href: "/payroll", label: "Payroll", icon: Wallet, permission: "payroll.manage", group: "Finance" },
  { href: "/reports", label: "Reports", icon: BarChart3, anyOf: ["tickets.view", "billing.view", "fleet.view", "dispatch.view"], group: "Finance", accountant: true },
  { href: "/employees", label: "People", icon: IdCard, permission: "employees.view", group: "Company" },
  { href: "/schedule", label: "Schedule", icon: CalendarClock, anyOf: ["employees.view", "dispatch.view", "schedules.manage"], group: "Company" },
  // Everyone may request their own time off; the page shows more with time_off.view / time_off.approve.
  { href: "/time-off", label: "Time Off", icon: CalendarOff, group: "Company" },
  { href: "/settings", label: "Settings", icon: Settings, group: "Company", showFor: settingsShownTo },
];

/**
 * When Reports is the only Finance item and the person cannot see money (a mechanic, for example), it sits under
 * Operations: a "Finance" heading would suggest figures they cannot see (mechanic walkthrough, 2026-11-29). Display
 * only; every page checks again on the server.
 */
export function regroupFinance(items: NavItem[], permissions: Permission[]): NavItem[] {
  const finance = items.filter((i) => i.group === "Finance");
  const money = canSeeSalesTotals({ permissions }) || canSeeCosts({ permissions });
  if (money || finance.length !== 1 || finance[0].href !== "/reports") return items;
  return items.map((i) => (i.href === "/reports" ? { ...i, group: "Operations" as const } : i));
}
