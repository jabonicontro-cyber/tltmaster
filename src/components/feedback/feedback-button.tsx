"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useState } from "react";
import { CheckCircle2, Lightbulb, MessageSquareText, TriangleAlert, X } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Field, FormError, Textarea } from "@/components/ui/form";
import { cn } from "@/lib/cn";
import { toJpeg } from "@/lib/files/to-jpeg";
import { FEEDBACK_MAX_CHARS, FEEDBACK_MIN_CHARS, FEEDBACK_SCREENSHOT_MAX_BYTES, OPEN_FEEDBACK, feedbackPage, type FeedbackKind } from "@/lib/feedback";

/** Opens the form from anywhere in the app (the profile menu on phones, the Help panel). */
export function openFeedback() {
  window.dispatchEvent(new Event(OPEN_FEEDBACK));
}

const KINDS: Array<{ kind: FeedbackKind; label: string; hint: string; icon: typeof TriangleAlert }> = [
  { kind: "problem", label: "Something's wrong", hint: "An error, a wrong number, a button that does nothing", icon: TriangleAlert },
  { kind: "suggestion", label: "Suggestion", hint: "Something that would make your work easier", icon: Lightbulb },
];

/**
 * "Something's wrong / Suggest something" (FB1): a quiet header button on wider screens (on phones the same form opens
 * from the profile menu) and the short form itself: kind, a text box and an optional screenshot. The page path (never
 * the query), the time and whether this is a phone or a computer go with it; the server adds the company, the person,
 * their role and the version. Nothing typed into the page itself is read.
 */
export function FeedbackButton() {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<FeedbackKind>("problem");
  const [message, setMessage] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<{ screenshot: string } | null>(null);
  const [fromPage, setFromPage] = useState("");
  const ids = useId();

  // The page is the one the person was on when they opened the form (the form itself never changes it).
  function show() {
    setFromPage(feedbackPage(window.location.pathname + window.location.search));
    setOpen(true);
  }

  useEffect(() => {
    const onOpen = () => {
      setFromPage(feedbackPage(window.location.pathname + window.location.search));
      setOpen(true);
    };
    window.addEventListener(OPEN_FEEDBACK, onOpen);
    return () => window.removeEventListener(OPEN_FEEDBACK, onOpen);
  }, []);

  function reset() {
    setKind("problem");
    setMessage("");
    setFile(null);
    setError(null);
    setSent(null);
  }

  async function chooseFile(f: File | null) {
    setError(null);
    if (!f) return setFile(null);
    if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(f.type) && f.type !== "") return setError("Choose a screenshot or photo (JPEG, PNG or WebP).");
    if (f.size <= FEEDBACK_SCREENSHOT_MAX_BYTES && /^image\/(jpeg|png|webp)$/.test(f.type)) return setFile(f);
    // Too large, or a phone format the server does not take: made smaller as a JPEG first (also drops location data).
    try {
      const blob = await toJpeg(f, FEEDBACK_SCREENSHOT_MAX_BYTES);
      setFile(new File([blob], f.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }));
    } catch {
      setError("This picture is too large or cannot be read. Choose another one (at most 4 MB).");
    }
  }

  async function send() {
    setError(null);
    if (message.trim().length < FEEDBACK_MIN_CHARS) return setError(`Write a few words (at least ${FEEDBACK_MIN_CHARS} characters).`);
    setSending(true);
    try {
      const body = new FormData();
      body.set("kind", kind);
      body.set("message", message.trim());
      body.set("page", fromPage || feedbackPage(path));
      body.set("width", String(window.innerWidth));
      if (file) body.set("screenshot", file);
      const res = await fetch("/api/feedback", { method: "POST", body }).catch(() => null);
      const json = (await res?.json().catch(() => null)) as { ok?: boolean; error?: string; screenshot?: string } | null;
      if (!res || !res.ok || !json?.ok) {
        setError(json?.error ?? (res ? "It could not be sent. Try again." : "No connection. Your text is still here; send it again when you have signal."));
        return;
      }
      setSent({ screenshot: json.screenshot ?? "none" });
    } finally {
      setSending(false);
    }
  }

  const textId = `${ids}-text`;
  const fileId = `${ids}-file`;
  const current = KINDS.find((k) => k.kind === kind)!;

  return (
    <>
      {/* Wider screens: a quiet button in the header. Phones: the profile menu opens the same form. */}
      <button
        type="button"
        onClick={show}
        className="hidden h-10 items-center justify-center gap-1.5 rounded-xl px-2.5 text-sm font-semibold text-muted hover:bg-surface hover:text-ink focus-visible:outline-2 focus-visible:outline-strong md:inline-flex"
        aria-label="Something's wrong or a suggestion? Tell Taviron"
        title="Something's wrong? Suggest something"
        data-testid="feedback-button"
      >
        <MessageSquareText className="size-5" aria-hidden />
        <span className="hidden xl:inline" aria-hidden>Feedback</span>
      </button>
      <Dialog
        open={open}
        onOpenChange={(o) => { setOpen(o); if (!o && sent) reset(); }}
        title={sent ? "Thank you" : "Something's wrong? Suggest something"}
        description={sent ? undefined : "Tell the Taviron team. It goes straight to the people who build the app."}
        size="sm"
        footer={sent ? (
          <Button variant="secondary" onClick={() => { setOpen(false); reset(); }}>Close</Button>
        ) : (
          <>
            <Button variant="secondary" onClick={() => setOpen(false)} disabled={sending}>Cancel</Button>
            <Button onClick={() => void send()} loading={sending} disabled={sending} data-testid="feedback-send">{sending ? "Sending…" : "Send"}</Button>
          </>
        )}
      >
        {sent ? (
          <div className="space-y-3 text-sm text-ink" role="status">
            <p className="flex items-start gap-2"><CheckCircle2 className="mt-0.5 size-5 shrink-0 text-green-700" aria-hidden /> Your report is with the Taviron team.</p>
            {sent.screenshot === "failed" ? <p className="text-muted">The screenshot could not be stored, so it was sent without it.</p> : null}
            <p className="text-muted">You can see what happens with it under Help.</p>
            <Link href="/help/my-reports" onClick={() => { setOpen(false); reset(); }} className="inline-block font-semibold text-brand-fg hover:underline">See your reports</Link>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void send(); }} aria-label="Something's wrong or a suggestion">
            <fieldset>
              <legend className="mb-2 text-sm font-medium text-ink">What is it?</legend>
              <div className="grid grid-cols-2 gap-2">
                {KINDS.map((k) => (
                  <label key={k.kind} className={cn("flex cursor-pointer flex-col gap-1 rounded-xl border p-3 text-sm", kind === k.kind ? "border-strong bg-surface" : "border-line hover:bg-surface")}>
                    <input type="radio" name="feedback-kind" value={k.kind} checked={kind === k.kind} onChange={() => setKind(k.kind)} className="sr-only" />
                    <span className="flex items-center gap-1.5 font-semibold text-ink"><k.icon className={cn("size-4 shrink-0", k.kind === "problem" ? "text-amber-700" : "text-brand-fg")} aria-hidden />{k.label}</span>
                    <span className="text-xs text-muted">{k.hint}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <Field label={kind === "problem" ? "What went wrong?" : "What would help?"} htmlFor={textId} hint={kind === "problem" ? "What you did, and what happened instead." : undefined}>
              <Textarea id={textId} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={FEEDBACK_MAX_CHARS} rows={4} placeholder={current.hint} required />
            </Field>
            <div>
              <p className="mb-1 text-sm font-medium text-ink">Screenshot or photo <span className="font-normal text-muted">(optional)</span></p>
              {file ? (
                <p className="flex min-h-11 items-center justify-between gap-2 rounded-control border border-line bg-surface px-3 text-sm">
                  <span className="min-w-0 truncate text-ink">{file.name}</span>
                  <button type="button" onClick={() => setFile(null)} className="inline-flex size-8 items-center justify-center rounded-full text-muted hover:bg-card hover:text-ink" aria-label="Remove the screenshot"><X className="size-4" aria-hidden /></button>
                </p>
              ) : (
                <label htmlFor={fileId} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-control border border-dashed border-line bg-surface px-3 text-sm text-muted hover:border-strong/40">
                  Choose a screenshot or photo
                </label>
              )}
              <input id={fileId} type="file" accept="image/jpeg,image/png,image/webp,image/heic" className="sr-only" onChange={(e) => { void chooseFile(e.target.files?.[0] ?? null); e.target.value = ""; }} />
            </div>
            <details className="text-xs text-muted">
              <summary className="cursor-pointer font-semibold">What is sent with it</summary>
              <p className="mt-1">This page ({fromPage || "not known"}), the time, your company, your name and role, and whether you are on a phone or a computer. Never passwords or anything you typed into the page.</p>
            </details>
            <FormError message={error} />
          </form>
        )}
      </Dialog>
    </>
  );
}
