import Link from "next/link";
import { ChargesTable, MaterialsTable, PriceListsTable, UnitsTable } from "@/components/catalog/catalog-client";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { Notice } from "@/components/ui/states";
import { cn } from "@/lib/cn";
import { can, canSeeSalesTotals } from "@/lib/permissions";
import { TownsPanel } from "@/components/delivery/towns-panel";
import { getDeliverySetup } from "@/server/data/delivery";
import { businessToday } from "@/server/data/settings";
import { requirePagePermission } from "@/server/auth";
import { listChargeItems, listMaterials, listPriceLists, listUnits } from "@/server/data/catalog";
import { createClient } from "@/server/supabase/server";
import { getIndustry, getWords } from "@/server/industry";
import { haulsAggregate, vocabulary } from "@/lib/industry";

export async function generateMetadata() {
  return { title: (await getWords()).pricing };
}

const TABS = [
  { key: "materials", label: "Materials" },
  { key: "charges", label: "Hauling & charges" },
  { key: "prices", label: "Price lists" },
  { key: "units", label: "Units" },
  // Delivery per mile (DLV1): the same panel as Settings, Delivery towns and miles, next to the price lists.
  { key: "towns", label: "Delivery towns" },
] as const;

/** Where a person came from in Settings, so the page offers the way back (owner walkthrough 2026-11-29). */
const BACK: Record<string, { href: string; label: string }> = {
  "material-costs": { href: "/settings?tab=material-costs", label: "Material costs" },
  markups: { href: "/settings?tab=markups", label: "Markups" },
};

export default async function MaterialsPage({ searchParams }: { searchParams: Promise<{ tab?: string; from?: string }> }) {
  const industry = await getIndustry();
  const words = vocabulary(industry);
  const aggregate = haulsAggregate(industry);
  const access = await requirePagePermission("materials.view");
  const { tab: rawTab, from } = await searchParams;
  const back = from ? BACK[from] ?? null : null;
  const tab = TABS.some((t) => t.key === rawTab) ? rawTab! : "materials";
  const canEdit = can(access, "materials.edit");

  let content: React.ReactNode;
  if (tab === "materials") {
    const [rows, units] = await Promise.all([listMaterials({ includeInactive: true }), listUnits()]);
    content = <MaterialsTable rows={rows} units={units} canEdit={canEdit} industry={industry} />;
  } else if (tab === "charges") {
    const [rows, units] = await Promise.all([listChargeItems({ includeInactive: true }), listUnits()]);
    content = <ChargesTable rows={rows} units={units} canEdit={canEdit} industry={industry} />;
  } else if (tab === "towns") {
    const { today } = await businessToday();
    const data = await getDeliverySetup({ money: canSeeSalesTotals(access), today });
    content = <TownsPanel data={data} canEditTowns={can(access, "pricing.edit")} canSetTrip={can(access, "settings.manage")} canSetUp={canEdit} money={canSeeSalesTotals(access)} />;
  } else if (tab === "units") {
    content = <UnitsTable rows={await listUnits(true)} canEdit={canEdit} />;
  } else {
    const rows = await listPriceLists({ includeInactive: true });
    const supabase = await createClient();
    const { data: links } = await supabase.from("customers").select("price_list_id").not("price_list_id", "is", null);
    const usage: Record<string, number> = {};
    for (const l of links ?? []) usage[l.price_list_id as string] = (usage[l.price_list_id as string] ?? 0) + 1;
    content = <PriceListsTable rows={rows} usage={usage} canEdit={can(access, "pricing.edit")} />;
  }

  return (
    <>
      <PageHeader title={words.pricing} description={aggregate ? "Catalog and rates used to build quotes. Changing a rate never changes a saved quote." : "Linehaul and accessorial rates used to build quotes, plus any commodities you price separately. Changing a rate never changes a saved quote."} />
      {back && (
        <div className="mb-4">
          <Notice title={`Adding materials for ${back.label}`}>
            Add the material below, then <Link href={back.href} className="font-semibold text-brand-fg underline">go back to Settings → {back.label}</Link> to enter {back.label === "Markups" ? "its markup" : "what it costs you"}.
          </Notice>
        </div>
      )}
      <nav aria-label="Catalog sections" className="mb-4 flex w-fit max-w-full gap-1 overflow-x-auto rounded-full bg-ink/[0.05] p-1">
        {TABS.map((t) => (
          <Link
            key={t.key}
            href={`/materials?tab=${t.key}${back ? `&from=${from}` : ""}`}
            aria-current={tab === t.key ? "page" : undefined}
            className={cn(
              "flex h-8 pointer-coarse:h-11 items-center gap-1.5 rounded-full px-4 text-sm font-semibold whitespace-nowrap transition-colors duration-150",
              tab === t.key ? "bg-card text-ink shadow-xs" : "text-muted hover:text-ink",
            )}
          >
            <span className="pill-text">{t.key === "materials" ? words.materials[0].toUpperCase() + words.materials.slice(1) : t.key === "charges" && !aggregate ? "Linehaul & accessorials" : t.label}</span>
          </Link>
        ))}
      </nav>
      <Card>{content}</Card>
    </>
  );
}
