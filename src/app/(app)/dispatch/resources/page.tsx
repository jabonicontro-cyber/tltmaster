import Link from "next/link";
import { CalendarClock, ChevronLeft, ChevronRight } from "lucide-react";
import { AvailabilityBadge } from "@/components/fleet/fleet-status";
import { Badge } from "@/components/ui/badge";
import { ButtonLink } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { FilterBar, FilterSelect } from "@/components/ui/filter-bar";
import { PageHeader } from "@/components/ui/page-header";
import { Table, TableWrap, Td, Th, Tr } from "@/components/ui/table";
import { HOS_NOTE, shiftProblem } from "@/lib/dispatch/smart";
import { addDays, formatDate, formatDateLong, isIsoDate } from "@/lib/dates";
import { eligibilityMessage } from "@/lib/fleet/eligibility";
import { TRUCK_TYPE_LABELS } from "@/lib/fleet/labels";
import { formatTime } from "@/lib/orders/schedule";
import { requirePagePermission } from "@/server/auth";
import { getDispatchResources, type ResourceBooking } from "@/server/data/dispatch-resources";
import { businessToday } from "@/server/data/settings";
import type { TruckType } from "@/server/data/types";
import { loadDayRestrictions } from "../day-restrictions";

export const metadata = { title: "Driver & truck availability" };

type Search = { date?: string; q?: string; show?: string };

function time(iso: string, timezone: string) {
  return formatTime(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: timezone }).format(new Date(iso)));
}

function Bookings({ items, timezone, date }: { items: ResourceBooking[]; timezone: string; date: string }) {
  if (!items.length) return <span className="text-muted">Free all day</span>;
  return (
    <ul className="space-y-0.5">
      {items.map((b) => (
        <li key={b.load_id} className="whitespace-nowrap">
          <span className="tabular">{time(b.starts_at, timezone)}–{time(b.ends_at, timezone)}</span>{" "}
          <Link href={`/dispatch?date=${date}&load=${b.load_id}`} className="hover:underline">{b.order_number} load {b.load_number}</Link>
        </li>
      ))}
    </ul>
  );
}

export default async function DispatchResourcesPage({ searchParams }: { searchParams: Promise<Search> }) {
  await requirePagePermission("dispatch.view");
  const sp = await searchParams;
  const { today } = await businessToday();
  const date = sp.date && isIsoDate(sp.date) ? sp.date : today;
  const [r, restrictions] = await Promise.all([getDispatchResources(date), loadDayRestrictions(date).catch(() => null)]);
  // Scheduled off on this date (walkthrough D8): the same shift rule as the board and Smart Dispatch. A driver who is
  // qualified and has no time off but no shift that day is not counted as ready. No schedule recorded: no change.
  const dayOff = new Map(r.drivers.map((d) => [d.id, shiftProblem(d.id, { load_date: date, starts_at: null, ends_at: null }, restrictions?.shifts)]));
  const ready = (d: (typeof r.drivers)[number]) => d.ready.ready && !dayOff.get(d.id);
  const q = (sp.q ?? "").trim().toLowerCase();
  const show = sp.show ?? "";
  const trucks = r.trucks
    .filter((t) => !q || t.unit_number.toLowerCase().includes(q) || (t.driver?.name ?? "").toLowerCase().includes(q))
    .filter((t) => show === "" || (show === "available" ? t.availability.ready && !t.shopToday : !(t.availability.ready && !t.shopToday)));
  const drivers = r.drivers
    .filter((d) => !q || d.name.toLowerCase().includes(q) || (d.primaryTruck?.unit ?? "").toLowerCase().includes(q))
    .filter((d) => show === "" || (show === "available" ? ready(d) : !ready(d)));
  const readyTrucks = r.trucks.filter((t) => t.availability.ready && !t.shopToday).length;
  // A driver keeps their primary truck through a repair; on a day it cannot run, say so next to it so dispatch
  // pairs them with another truck (the truck's own row has the details).
  const primaryNote = (truckId: string | undefined) => {
    const t = truckId ? r.trucks.find((x) => x.id === truckId) : undefined;
    if (!t) return null;
    if (!t.availability.ready) return `${t.availability.label} this day: pair with another truck.`;
    if (t.shopToday) return "In the shop this day. Pair with another truck.";
    return null;
  };
  // The shared driver rule (src/lib/fleet/readiness.ts): own drivers ready; hired-truck drivers counted apart.
  const own = r.drivers.filter((d) => !d.hired);
  const hiredDrivers = r.drivers.filter((d) => d.hired);
  const readyDrivers = own.filter(ready).length;
  const leaveConflicts = r.drivers.flatMap((d) => d.leaveConflicts.map((b) => ({ driver: d, booking: b })));
  const href = (d: string) => `/dispatch/resources?date=${d}${sp.q ? `&q=${encodeURIComponent(sp.q)}` : ""}${show ? `&show=${show}` : ""}`;

  return (
    <>
      <PageHeader
        crumbs={[{ label: "Dispatch", href: `/dispatch?date=${date}` }, { label: "Availability" }]}
        title="Driver & truck availability"
        description={`${formatDateLong(date)}${date === today ? ", today" : ""}. Mechanical availability, bookings, shop visits and driver qualifications. Hours of service are shown separately and are not verified.`}
        actions={<div className="flex gap-2">
          <ButtonLink href={href(addDays(date, -1))} variant="secondary" icon={<ChevronLeft className="size-4" />} aria-label="Previous day">Previous</ButtonLink>
          <ButtonLink href={href(addDays(date, 1))} variant="secondary" icon={<ChevronRight className="size-4" />} aria-label="Next day">Next</ButtonLink>
        </div>}
      />

      <p role="note" className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-950">{HOS_NOTE}</p>
      {!r.timeOffChecked && <p role="note" className="mb-4 text-sm text-muted">Driver time off is not shown: the time-off database update is not installed yet.</p>}
      {!r.maintenanceChecked && <p role="note" className="mb-4 text-sm text-muted">Shop visits are not shown: the maintenance database update is not installed yet. Out-of-service status is still enforced.</p>}

      <section aria-label="Summary" className="mb-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Card><CardBody><p className="text-sm text-muted">Trucks mechanically ready</p><p className="text-[1.875rem] leading-tight font-semibold tracking-[-0.03em] tabular">{readyTrucks} / {r.trucks.length}</p></CardBody></Card>
        <Card><CardBody>
          <p className="text-sm text-muted">Drivers ready (qualified, working that day, not on time off)</p>
          <p className="text-[1.875rem] leading-tight font-semibold tracking-[-0.03em] tabular">{readyDrivers} / {own.length}</p>
          {hiredDrivers.length > 0 && <p className="mt-1 text-xs text-muted">Hired trucks: <span className="tabular">{hiredDrivers.filter(ready).length} of {hiredDrivers.length}</span> drivers ready, counted apart.</p>}
        </CardBody></Card>
        <Card><CardBody><p className="text-sm text-muted">Loads without a truck</p><p className="text-[1.875rem] leading-tight font-semibold tracking-[-0.03em] tabular"><Link href={`/dispatch?date=${date}`} className="hover:underline">{r.unassignedLoads}</Link></p></CardBody></Card>
      </section>

      {leaveConflicts.length > 0 && (
        <Card className="mb-5">
          <CardHeader title="Assignments to review" description="These drivers have approved time off overlapping an active assignment. Nothing was canceled. Reassign or confirm with the driver." />
          <ul className="divide-y divide-line">
            {leaveConflicts.map(({ driver, booking }) => (
              <li key={booking.load_id + driver.id} className="flex flex-wrap items-center gap-2 px-5 py-2.5 text-sm sm:px-6">
                <Badge tone="red">On leave</Badge>
                <Link href={`/fleet/drivers/${driver.id}`} className="font-semibold hover:underline">{driver.name}</Link>
                <span>is booked on</span>
                <Link href={`/dispatch?date=${date}&load=${booking.load_id}`} className="hover:underline">{booking.order_number} load {booking.load_number}</Link>
                <span className="text-muted tabular">{time(booking.starts_at, r.timezone)}–{time(booking.ends_at, r.timezone)}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card className="mb-5">
        <FilterBar action="/dispatch/resources" query={sp.q} placeholder="Search truck or driver…" clearHref={`/dispatch/resources?date=${date}`}>
          <input type="hidden" name="date" value={date} />
          <FilterSelect name="show" label="Show" value={show} options={[{ value: "", label: "Everyone" }, { value: "available", label: "Ready / qualified" }, { value: "unavailable", label: "Not available" }]} />
        </FilterBar>
        <CardHeader title="Trucks" description="Ready means in service with no safety restriction and no shop visit on this date. Bookings come from active assignments." />
        <TableWrap>
          <Table>
            <thead><tr><Th>Truck</Th><Th>Availability</Th><Th>Bookings</Th><Th className="hidden md:table-cell">Primary driver</Th></tr></thead>
            <tbody>
              {trucks.map((t) => (
                <Tr key={t.id}>
                  <Td>
                    <Link href={`/fleet/trucks/${t.id}`} className="font-semibold tabular hover:underline">{t.unit_number}</Link>
                    <div className="text-xs text-muted">{TRUCK_TYPE_LABELS[t.truck_type as TruckType] ?? t.truck_type}</div>
                  </Td>
                  <Td>
                    {t.shopToday && (t.availability.ready || t.availability.state === "in_shop")
                      ? <Badge tone="amber"><CalendarClock className="size-3" aria-hidden />In the shop this day</Badge>
                      : <AvailabilityBadge a={t.availability} />}
                    <div className="mt-1 max-w-72 text-xs text-muted">{t.shopToday ? `${t.shopToday.number}: ${t.shopToday.title}` : t.availability.ready ? (t.availability.notes?.length ? t.availability.notes.join(" ") : t.availability.upcoming[0] ? `Next shop visit ${formatDate(t.availability.upcoming[0].date)}` : "") : t.availability.detail}</div>
                  </Td>
                  <Td className="text-sm"><Bookings items={t.bookings} timezone={r.timezone} date={date} /></Td>
                  <Td className="hidden text-sm md:table-cell">{t.driver ? <Link href={`/fleet/drivers/${t.driver.id}`} className="hover:underline">{t.driver.name}</Link> : <span className="text-muted">–</span>}</Td>
                </Tr>
              ))}
              {trucks.length === 0 && <Tr><Td className="text-muted" colSpan={4}>No trucks match.</Td></Tr>}
            </tbody>
          </Table>
        </TableWrap>
      </Card>

      <Card>
        <CardHeader title="Drivers" description="Qualification = verified, unexpired CDL (class B or higher) and medical card on this date. Approved leave blocks assignments in the database; pending requests only warn. None of this means the driver is within hours of service." />
        <TableWrap>
          <Table>
            <thead><tr><Th>Driver</Th><Th>Qualification</Th><Th>Time off and shifts</Th><Th>Bookings</Th><Th className="hidden md:table-cell">Hours of service</Th><Th className="hidden lg:table-cell">Primary truck</Th></tr></thead>
            <tbody>
              {drivers.map((d) => (
                <Tr key={d.id}>
                  <Td><Link href={`/fleet/drivers/${d.id}`} className="font-semibold hover:underline">{d.name}</Link>{d.hired && <Badge tone="gray" className="ml-1.5">Hired truck</Badge>}</Td>
                  <Td>
                    <Badge tone={d.qualification.eligible ? "green" : "red"}>{d.qualification.eligible ? "Qualified" : "Not qualified"}</Badge>
                    {(d.qualification.blockers.length > 0 || d.qualification.warnings.length > 0) && (
                      <div className="mt-1 max-w-72 text-xs text-muted">{[...d.qualification.blockers, ...d.qualification.warnings].map(eligibilityMessage).join(" ")}</div>
                    )}
                  </Td>
                  <Td className="text-sm">
                    {dayOff.get(d.id) && (
                      <div className="mb-1"><Badge tone="gray">Day off</Badge><span className="ml-1 text-xs text-muted">Scheduled off on this date.</span></div>
                    )}
                    {d.timeOff.length === 0 ? (dayOff.get(d.id) ? null : <span className="text-muted">–</span>) : (
                      <ul className="space-y-1">
                        {d.timeOff.map((t, i) => (
                          <li key={i}>
                            <Badge tone={t.status === "approved" ? "red" : "amber"}>{t.status === "approved" ? "Approved leave" : "Pending request"}</Badge>
                            <span className="ml-1 text-xs text-muted">{t.full_day ? (t.start_date === t.end_date ? "full day" : `${t.start_date} – ${t.end_date}`) : `${formatTime(t.start_time)}–${formatTime(t.end_time)}`}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </Td>
                  <Td className="text-sm"><Bookings items={d.bookings} timezone={r.timezone} date={date} /></Td>
                  <Td className="hidden md:table-cell"><Badge tone="gray">Not verified</Badge></Td>
                  <Td className="hidden text-sm lg:table-cell">
                    {d.primaryTruck ? <Link href={`/fleet/trucks/${d.primaryTruck.id}`} className="tabular hover:underline">{d.primaryTruck.unit}</Link> : <span className="text-muted">–</span>}
                    {primaryNote(d.primaryTruck?.id) && <div className="mt-1 max-w-48 text-xs text-muted" data-testid="primary-truck-note">{primaryNote(d.primaryTruck?.id)}</div>}
                  </Td>
                </Tr>
              ))}
              {drivers.length === 0 && <Tr><Td className="text-muted" colSpan={6}>No drivers match.</Td></Tr>}
            </tbody>
          </Table>
        </TableWrap>
      </Card>
    </>
  );
}
