"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { prepareStandingJobs } from "@/app/(app)/orders/standing-actions";

/**
 * Standing jobs (RO1): asks the server, once per page visit, to prepare the coming week's drafts when the company's day
 * has come (idempotent: nothing is made twice). A server action, never a side effect of rendering the page. Shown only
 * to people who can create orders while Orders is switched on. Renders nothing.
 */
export function PrepareStandingJobs() {
  const router = useRouter();
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    done.current = true;
    prepareStandingJobs().then((r) => {
      if (r.ok && r.data.prepared > 0) {
        toast.success(r.message ?? "Next week's standing job orders are ready to confirm.");
        router.refresh();
      }
    }).catch(() => undefined);
  }, [router]);
  return null;
}
