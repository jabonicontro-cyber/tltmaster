import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { pillChildren } from "./pill-text";

type Variant = "primary" | "secondary" | "danger" | "ghost" | "dark";
type Size = "sm" | "md" | "lg";

const base =
  "inline-flex items-center justify-center gap-2 rounded-full font-semibold whitespace-nowrap transition-[color,background-color,border-color,transform] duration-150 ease-out active:scale-[0.98] motion-reduce:active:scale-100 " +
  "disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2";

const variants: Record<Variant, string> = {
  primary: "bg-brand text-white hover:bg-brand-dark focus-visible:outline-brand",
  secondary: "border border-line bg-card text-ink shadow-xs hover:border-ink/15 hover:bg-surface focus-visible:outline-strong",
  danger: "border border-red-300 bg-card text-red-700 hover:bg-red-50 focus-visible:outline-red-600",
  ghost: "text-ink hover:bg-ink/5 focus-visible:outline-strong",
  dark: "bg-strong text-white hover:bg-strong/90 focus-visible:outline-strong",
};

// Touch screens (pointer: coarse) get 44 px targets (Apple HIG, WCAG 2.5.5); a mouse keeps the compact sizes. The small
// size stays 40 px high on touch so dense rows (Dispatch cards) keep their shape, and its tap area reaches 44 px through an
// invisible 2 px band above and below (::after).
const sizes: Record<Size, string> = {
  sm: "h-9 px-3.5 text-sm pointer-coarse:relative pointer-coarse:h-10 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-0.5",
  md: "h-10 px-5 text-sm pointer-coarse:h-11",
  lg: "h-12 px-6 text-base",
};

export function buttonClasses(variant: Variant = "primary", size: Size = "md", className?: string) {
  return cn(base, variants[variant], sizes[size], className);
}

interface ButtonProps extends ComponentProps<"button"> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  icon?: ReactNode;
}

export function Button({ variant = "primary", size = "md", loading, icon, className, children, disabled, type = "button", ...props }: ButtonProps) {
  return (
    <button
      type={type}
      className={buttonClasses(variant, size, className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading ? <Loader2 className="size-4 animate-spin" aria-hidden /> : icon}
      {pillChildren(children)}
    </button>
  );
}

interface ButtonLinkProps extends ComponentProps<typeof Link> {
  variant?: Variant;
  size?: Size;
  icon?: ReactNode;
}

export function ButtonLink({ variant = "primary", size = "md", icon, className, children, ...props }: ButtonLinkProps) {
  return (
    <Link className={buttonClasses(variant, size, className)} {...props}>
      {icon}
      {pillChildren(children)}
    </Link>
  );
}
