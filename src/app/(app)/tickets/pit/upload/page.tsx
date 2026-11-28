import { PitUploader } from "@/components/tickets/pit-uploader";
import { PageHeader } from "@/components/ui/page-header";
import { ReturnLink } from "@/components/ui/return-link";
import { Notice } from "@/components/ui/states";
import { uuid } from "@/lib/schemas/common";
import { canSeePitCosts } from "@/lib/tickets/pit";
import { requirePagePermission } from "@/server/auth";
import { pitLocations } from "@/server/data/pit-tickets";
import { businessToday, getSettings } from "@/server/data/settings";
import { vocabulary } from "@/lib/industry";

export const metadata = { title: "Upload a pit file" };

export default async function PitUploadPage({ searchParams }: { searchParams: Promise<{ pit?: string; back?: string }> }) {
  const access = await requirePagePermission("tickets.review");
  const sp = await searchParams;
  const [locations, { today }, settings] = await Promise.all([pitLocations(), businessToday(), getSettings().catch(() => null)]);
  return (
    <>
      <ReturnLink back={sp.back} />
      <PageHeader
        title="Upload a pit file"
        crumbs={[{ label: vocabulary(settings?.industry).documents, href: "/tickets" }, { label: "Pit tickets", href: "/tickets/pit" }, { label: "Upload" }]}
        description="Add the pit's or quarry's ticket report. Taviron compares it with your tickets: same ticket number first; anything else is only a suggestion for you to confirm."
      />
      {locations === null ? (
        <Notice tone="warning" title="Not available yet">Pit ticket matching needs a database update that is not installed yet. Nothing can be uploaded until it is.</Notice>
      ) : (
        <PitUploader
          locations={locations.map((l) => ({ id: l.id, name: l.name, city: l.city, columns: l.columns, layout_saved_at: l.layout_saved_at }))}
          today={today}
          withPrice={canSeePitCosts(access)}
          initialLocation={sp.pit && uuid.safeParse(sp.pit).success && locations.some((l) => l.id === sp.pit) ? sp.pit : ""}
        />
      )}
    </>
  );
}
