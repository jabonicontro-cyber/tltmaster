"use client";

import { MessageSquareText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { openFeedback } from "./feedback-button";

/** A page-level "Send a report" button that opens the same form as the header and the profile menu. */
export function OpenFeedbackButton({ label = "Send a report" }: { label?: string }) {
  return (
    <Button variant="secondary" onClick={() => openFeedback()} icon={<MessageSquareText className="size-4" aria-hidden />}>
      {label}
    </Button>
  );
}
