"use client";

import { DropdownMenu as M } from "radix-ui";
import Link from "next/link";
import { useTransition } from "react";
import { AppWindow, ChevronDown, CircleUserRound, LogOut } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { signOut } from "@/app/(auth)/actions";
import { stopNativePush } from "@/lib/native-push";
import { unregisterPushDevice } from "@/app/(app)/push-actions";

/** The platform console's account menu: the signed-in team member as themselves (own photo, else initials). */
export function AdminUserMenu({ name, email, photo, roleTitle, profileHref = "/admin/profile" }: { name: string; email: string; photo: string; roleTitle: string; profileHref?: string }) {
  const [signingOut, startSignOut] = useTransition();
  const shown = name || email;
  return (
    <M.Root>
      <M.Trigger className="console-press flex items-center gap-2 rounded-full py-1 pr-2 pl-1 text-left text-ink outline-none hover:bg-ink/[0.05] focus-visible:outline-2 focus-visible:outline-brand-fg data-[state=open]:bg-ink/[0.05]">
        <span className="sr-only">Account menu: {shown}</span>
        <span aria-hidden><Avatar key={photo} name={shown} src={photo} size={32} /></span>
        <span className="hidden min-w-0 xl:block" aria-hidden>
          <span className="block max-w-[14rem] truncate text-sm font-semibold">{shown}</span>
          <span className="block max-w-[14rem] truncate text-xs text-muted">{roleTitle}</span>
        </span>
        <ChevronDown className="hidden size-4 text-muted sm:block" aria-hidden />
      </M.Trigger>
      <M.Portal>
        <M.Content align="end" sideOffset={6} className="console ui-pop z-50 min-w-56 origin-top-right rounded-2xl border border-line/70 bg-card p-1.5 text-ink shadow-float">
          <div className="px-3 py-2">
            <p className="truncate text-sm font-semibold">{shown}</p>
            <p className="truncate text-xs text-muted">{roleTitle}</p>
            <p className="truncate text-xs text-muted">{email}</p>
          </div>
          <M.Separator className="my-1 h-px bg-line" />
          <M.Item asChild>
            <Link href={profileHref} className="flex items-center gap-2 rounded px-3 py-2 text-sm outline-none data-[highlighted]:bg-surface">
              <CircleUserRound className="size-4 text-muted" aria-hidden /> My profile
            </Link>
          </M.Item>
          <M.Item asChild>
            <Link href="/command-center" className="flex items-center gap-2 rounded px-3 py-2 text-sm outline-none data-[highlighted]:bg-surface">
              <AppWindow className="size-4 text-muted" aria-hidden /> Open the app
            </Link>
          </M.Item>
          <M.Separator className="my-1 h-px bg-line" />
          <M.Item
            disabled={signingOut}
            onSelect={(e) => { e.preventDefault(); startSignOut(async () => { await stopNativePush(unregisterPushDevice); await signOut(); }); }}
            className="flex cursor-pointer items-center gap-2 rounded px-3 py-2 text-sm outline-none data-[highlighted]:bg-surface"
          >
            <LogOut className="size-4 text-muted" aria-hidden /> {signingOut ? "Signing out…" : "Sign out"}
          </M.Item>
        </M.Content>
      </M.Portal>
    </M.Root>
  );
}
