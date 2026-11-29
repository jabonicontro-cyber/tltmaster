"use client";

import Link from "next/link";
import { useState } from "react";
import { MessageSquare } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { openDirect, sendMessage } from "@/app/(app)/communications/actions";

/**
 * "Who can take it out of service" on a breakdown or inspection report (owner 2026-11-09: the next step is shown where
 * it is needed). The people of the company whose role may change service status (fleet.service), each with a button that
 * sends them a message in Messages with a link to the report. Nothing changes on the truck: they decide.
 */
export function NotifyFleetPeople({ people, unit, reportId, canMessage }: {
  people: Array<{ id: string; name: string; role: string }>;
  /** "truck 209". */
  unit: string;
  reportId: string;
  /** The viewer may send messages (comms.message); otherwise the names are shown without buttons. */
  canMessage: boolean;
}) {
  const [sent, setSent] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const send = async (p: { id: string; name: string }) => {
    setBusy(p.id);
    try {
      const c = await openDirect(p.id);
      if (!c.ok) return void toast.error(c.error);
      const body = `A driver reported ${unit} not safe to drive (unresolved driver report). It is still in service: please check it and take it out of service if needed. Report: /field-reports/${reportId}`;
      const m = await sendMessage({ conversationId: c.data.id, body, replyTo: null, clientKey: crypto.randomUUID(), attachments: [] });
      if (!m.ok) return void toast.error(m.error);
      setSent((s) => ({ ...s, [p.id]: c.data.id }));
      toast.success(`Message sent to ${p.name}.`);
    } finally {
      setBusy(null);
    }
  };
  if (!people.length) {
    return <p className="text-sm text-muted">Nobody else in the company may change service status. The owner can give a role that permission in Settings, Roles and permissions.</p>;
  }
  return (
    <ul className="space-y-2" aria-label="People who can take it out of service">
      {people.map((p) => (
        <li key={p.id} className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 text-sm"><span className="font-semibold">{p.name}</span> <span className="text-muted">· {p.role}</span></span>
          {sent[p.id] ? (
            <Link href={`/communications/c/${sent[p.id]}`} className="text-sm underline">Sent. Open the conversation</Link>
          ) : canMessage ? (
            <Button size="sm" variant="secondary" icon={<MessageSquare className="size-4" />} disabled={busy !== null} onClick={() => send(p)}>
              {busy === p.id ? "Sending…" : "Send a message"}
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
