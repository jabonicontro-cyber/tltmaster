"use client";

import { useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { buttonClasses } from "@/components/ui/button";

/**
 * Back to the screen the person came from; when the app was opened straight on this address (no earlier screen), to
 * their app home (/dashboard sends each person to theirs). Never a dead end.
 */
export function BackButton({ className }: { className?: string }) {
  const router = useRouter();
  return (
    <button
      type="button"
      className={buttonClasses("secondary", "lg", className)}
      onClick={() => {
        if (window.history.length > 1) router.back();
        else router.push("/dashboard");
      }}
    >
      <ArrowLeft className="size-5" aria-hidden />
      <span className="pill-text">Back</span>
    </button>
  );
}
