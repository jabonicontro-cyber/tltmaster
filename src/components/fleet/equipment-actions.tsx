"use client";

import { useRouter } from "next/navigation";
import { DateInput } from "@/components/ui/date-input";
import { useState } from "react";
import { CheckCircle2, Pencil, Wrench } from "lucide-react";
import { toast } from "sonner";
import { Button, ButtonLink } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Input, Textarea } from "@/components/ui/form";
import type { ServiceStatus } from "@/server/data/types";
import { setEquipmentActive, setServiceStatus } from "@/app/(app)/fleet/actions";

interface Props {
  kind: "truck" | "trailer";
  id: string;
  unitNumber: string;
  active: boolean;
  status: ServiceStatus;
  today: string;
  permissions: { edit: boolean; service: boolean };
  /** Set when maintenance restricts the vehicle: returning it to service happens only through clearance. */
  clearanceRequired?: string;
  /** Trucks: loads it is assigned to today and tomorrow; null when this person cannot read dispatch. */
  loadsSoon?: Array<{ date: string; order_number: string; load_number: number }> | null;
  /** Open work orders on the unit, for the warning before returning it to service. */
  openWork?: Array<{ id: string; number: string; title: string }>;
}

export function EquipmentActions({ kind, id, unitNumber, active, status, today, permissions, clearanceRequired, loadsSoon, openWork = [] }: Props) {
  const router = useRouter();
  const [serviceOpen, setServiceOpen] = useState(false);
  const [activeOpen, setActiveOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [expected, setExpected] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const label = kind === "truck" ? "Truck" : "Trailer";
  const goingOut = status === "in_service";

  return (
    <div className="flex flex-wrap gap-2">
      {permissions.edit && (
        <ButtonLink href={`/fleet/${kind}s/${id}/edit`} variant="secondary" icon={<Pencil className="size-4" />}>
          Edit
        </ButtonLink>
      )}
      {permissions.service && !(clearanceRequired && !goingOut) && (
        <Button
          variant={goingOut ? "danger" : "primary"}
          icon={goingOut ? <Wrench className="size-4" /> : <CheckCircle2 className="size-4" />}
          onClick={() => {
            setReason("");
            setExpected("");
            setErrors({});
            setServiceOpen(true);
          }}
        >
          {goingOut ? "Take out of service" : "Return to service"}
        </Button>
      )}
      {permissions.service && clearanceRequired && !goingOut && (
        <ButtonLink href={clearanceRequired} variant="secondary" icon={<Wrench className="size-4" />}>Clearance in Maintenance</ButtonLink>
      )}
      {permissions.edit && (
        <Button variant="secondary" onClick={() => setActiveOpen(true)}>
          {active ? "Deactivate" : "Reactivate"}
        </Button>
      )}

      <ConfirmDialog
        open={serviceOpen}
        onOpenChange={setServiceOpen}
        title={goingOut ? `Take ${label.toLowerCase()} ${unitNumber} out of service` : `Return ${label.toLowerCase()} ${unitNumber} to service`}
        description={
          goingOut
            ? "It will not be eligible for assignments until it is returned to service. The change is recorded in its history."
            : "It becomes available for assignments again (if it is active)."
        }
        confirmLabel={goingOut ? "Take out of service" : "Return to service"}
        tone={goingOut ? "danger" : "primary"}
        onConfirm={async () => {
          setErrors({});
          const r = await setServiceStatus({ kind, id, status: goingOut ? "out_of_service" : "in_service", reason, expected_return_date: expected });
          if (!r.ok) {
            setErrors(r.fieldErrors ?? {});
            return r.error;
          }
          toast.success(r.message ?? "Saved");
          router.refresh();
        }}
      >
        {/* What the change affects, before it is made (mechanic walkthrough 2026-11-29). */}
        {goingOut && loadsSoon !== undefined && (
          <div className="mb-3 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-900" data-testid="oos-loads-warning">
            {loadsSoon === null ? (
              <p>Dispatch sees the change right away. Check with dispatch whether this truck has loads today or tomorrow.</p>
            ) : loadsSoon.length === 0 ? (
              <p>No loads today or tomorrow. Dispatch sees the change right away.</p>
            ) : (
              <>
                <p className="font-semibold">{loadsSoon.length === 1 ? "It has 1 load" : `It has ${loadsSoon.length} loads`} today or tomorrow:</p>
                <ul className="mt-1 list-disc pl-5">
                  {loadsSoon.slice(0, 8).map((l) => <li key={`${l.order_number}-${l.load_number}-${l.date}`}>{l.date === today ? "Today" : "Tomorrow"}: {l.order_number} load {l.load_number}</li>)}
                </ul>
                {loadsSoon.length > 8 && <p className="mt-1">and {loadsSoon.length - 8} more.</p>}
                <p className="mt-1">Dispatch sees the change right away and must move these loads to another truck.</p>
              </>
            )}
          </div>
        )}
        {!goingOut && openWork.length > 0 && (
          <div className="mb-3 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-900" data-testid="return-open-work-warning">
            <p className="font-semibold">{openWork.length === 1 ? "1 work order is still open" : `${openWork.length} work orders are still open`} on this {label.toLowerCase()}:</p>
            <ul className="mt-1 list-disc pl-5">
              {openWork.slice(0, 6).map((w) => <li key={w.id}>{w.number}: {w.title}</li>)}
            </ul>
            <p className="mt-1">Make sure that work does not keep it off the road before returning it.</p>
          </div>
        )}
        {goingOut ? (
          <div className="space-y-3">
            <Field label="Reason" htmlFor="oos-reason" required error={errors.reason} hint="e.g. Brake repair, failed inspection, flat tire">
              <Textarea id="oos-reason" rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
            <Field label="Expected back (optional)" htmlFor="oos-expected" error={errors.expected_return_date}>
              <DateInput id="oos-expected" min={today} value={expected} onChange={(e) => setExpected(e.target.value)} className="max-w-48" />
            </Field>
          </div>
        ) : (
          <Field label="Note (optional)" htmlFor="oos-note" hint="e.g. Brakes replaced, passed inspection">
            <Input id="oos-note" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={activeOpen}
        onOpenChange={setActiveOpen}
        title={active ? `Deactivate ${label.toLowerCase()} ${unitNumber}?` : `Reactivate ${label.toLowerCase()} ${unitNumber}?`}
        description={
          active
            ? "Use this when the equipment is sold or retired. It is hidden from lists and never eligible for assignments. Its history is kept."
            : "It appears in lists again. Check its service status before assigning it."
        }
        confirmLabel={active ? "Deactivate" : "Reactivate"}
        tone={active ? "danger" : "primary"}
        onConfirm={async () => {
          const r = await setEquipmentActive(kind, id, !active);
          if (!r.ok) return r.error;
          toast.success(r.message ?? "Saved");
          router.refresh();
        }}
      />
    </div>
  );
}
