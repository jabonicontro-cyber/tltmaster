import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/cn";
import { ScrollRegion } from "./scroll-region";

/**
 * Wide tables scroll inside this box on narrow screens. `relative` makes it the containing block for absolutely
 * positioned children (sr-only column labels), which otherwise escape the scroll box and widen the whole page.
 */
export function TableWrap({ children, className }: { children: ReactNode; className?: string }) {
  return <ScrollRegion className={cn("relative", className)}>{children}</ScrollRegion>;
}

/**
 * `stack`: below 768 px each row becomes a card instead of a table squeezed into a phone (the console's DataTable
 * pattern, globals.css `.stack-table`): the `primary` cell is the card's title and every other cell shows its `label`
 * before the value. Give every cell of a stacked table a `label` or `primary`.
 */
export function Table({ className, stack, ...props }: ComponentProps<"table"> & { stack?: boolean }) {
  return <table className={cn("w-full border-collapse text-left text-[15px]", stack && "stack-table", className)} {...props} />;
}

export function Th({ className, align, ...props }: ComponentProps<"th"> & { align?: "left" | "right" | "center" }) {
  return (
    <th
      scope="col"
      className={cn(
        "border-b border-line px-3 py-3 text-xs font-medium text-muted first:pl-5 last:pr-5 sm:first:pl-6 sm:last:pr-6",
        align === "right" && "text-right",
        align === "center" && "text-center",
        className,
      )}
      {...props}
    />
  );
}

export function Td({ className, align, label, primary, empty, ...props }: ComponentProps<"td"> & {
  align?: "left" | "right" | "center";
  /** In a stacked table (`<Table stack>`): the column name shown before the value on phones. */
  label?: string;
  /** In a stacked table: the row's title cell, full width on phones. */
  primary?: boolean;
  /** In a stacked table: nothing to show, so the line is left out on phones. */
  empty?: boolean;
}) {
  return (
    <td
      data-label={label}
      data-primary={primary ? "" : undefined}
      data-empty={empty ? "" : undefined}
      className={cn(
        "border-b border-line/60 px-3 py-3.5 align-top first:pl-5 last:pr-5 sm:first:pl-6 sm:last:pr-6",
        align === "right" && "text-right tabular",
        align === "center" && "text-center",
        className,
      )}
      {...props}
    />
  );
}

export function Tr({ className, ...props }: ComponentProps<"tr">) {
  return <tr className={cn("transition-colors hover:bg-surface/70 [&:last-child>td]:border-b-0", className)} {...props} />;
}
