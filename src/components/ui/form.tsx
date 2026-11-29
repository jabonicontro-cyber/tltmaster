import type { ComponentProps, ReactNode } from "react";
import { AlertCircle, Send } from "lucide-react";
import { cn } from "@/lib/cn";
import { isApprovalSent } from "@/lib/support-requests";

// 16px on phones: iPhone Safari zooms the page into any field under 16px when it is tapped. 15px from 640px up, as
// before. Arbitrary sizes are emitted after the named ones, so text-[16px] still wins over a text-sm or text-lg passed
// in, exactly as text-[15px] did, and sm:text-[15px] keeps wider screens unchanged.
const control =
  "block w-full rounded-control border border-line bg-card px-3.5 text-[16px] sm:text-[15px] text-ink shadow-xs transition-[border-color,box-shadow] " +
  "placeholder:text-muted/70 focus:border-brand focus:outline-none focus:ring-4 focus:ring-brand/12 " +
  "disabled:bg-surface disabled:text-muted aria-[invalid=true]:border-red-500 aria-[invalid=true]:ring-red-500/15";

interface FieldProps {
  label: ReactNode;
  htmlFor: string;
  error?: string;
  hint?: ReactNode;
  required?: boolean;
  className?: string;
  children: ReactNode;
}

export function Field({ label, htmlFor, error, hint, required, className, children }: FieldProps) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <label htmlFor={htmlFor} className="block text-sm font-medium text-ink">
        {label}
        {required && <span className="ml-0.5 text-brand-fg" aria-hidden>*</span>}
      </label>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} className="text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : hint ? (
        <p id={`${htmlFor}-hint`} className="text-sm text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input className={cn(control, "h-10 pointer-coarse:h-11", className)} {...props} />;
}

export function Select({ className, children, ...props }: ComponentProps<"select">) {
  return (
    <select className={cn(control, "h-10 pr-8 pointer-coarse:h-11", className)} {...props}>
      {children}
    </select>
  );
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea className={cn(control, "min-h-24 py-2", className)} {...props} />;
}

export function Checkbox({ label, className, ...props }: ComponentProps<"input"> & { label: ReactNode }) {
  return (
    // A disabled box has no pointer and reads as unavailable (walkthrough 2026-11-11).
    <label className={cn("inline-flex items-center gap-2 text-sm", props.disabled ? "cursor-default text-muted" : "cursor-pointer text-ink", className)}>
      <input type="checkbox" className="size-4 rounded border-line accent-brand pointer-coarse:size-5" {...props} />
      <span>{label}</span>
    </label>
  );
}

export function FormError({ message }: { message?: string | null }) {
  if (!message) return null;
  // A Taviron support visit's change was recorded for an owner's approval (SA2): not an error, nothing changed yet.
  if (isApprovalSent(message)) {
    return (
      <div role="status" className="flex items-start gap-2 rounded-control border border-line bg-surface px-3.5 py-2.5 text-sm text-ink">
        <Send className="mt-0.5 size-4 shrink-0 text-brand-fg" aria-hidden />
        <span>{message}</span>
      </div>
    );
  }
  return (
    <div role="alert" className="flex items-start gap-2 rounded-control border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800">
      <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>{message}</span>
    </div>
  );
}

/** aria props linking a control to its error / hint text. */
export function describedBy(id: string, error?: string, hint?: boolean) {
  return {
    "aria-invalid": error ? true : undefined,
    "aria-describedby": error ? `${id}-error` : hint ? `${id}-hint` : undefined,
  } as const;
}
