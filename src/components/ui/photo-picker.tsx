"use client";

import { useState } from "react";
import { Camera } from "lucide-react";
import { FormError } from "@/components/ui/form";
import { toJpeg } from "@/lib/files/to-jpeg";
import { takePhoto, useNativeApp } from "@/lib/native";

/**
 * The shared "take or choose photos" control (UX9): one camera-first file picker used wherever a person adds photos
 * (inspection defects, work orders). Files are sent after the record is saved with uploadPhotos(); the server checks
 * type, size and who may add them.
 *
 * In the store app (docs/COMPANION_APP.md §2) the box opens the phone's own camera, one photo per tap, added to the
 * list; the file input stays as "Choose photos instead". Browsers keep the file input exactly as before.
 */
export function PhotoPicker({ id, label = "Photos (optional)", files, onChange, max = 8, hint, accept = "image/jpeg,image/png,image/webp", camera = true, empty = "Take or choose photos" }: {
  id: string; label?: string; files: File[]; onChange: (files: File[]) => void; max?: number; hint?: string;
  /** Other file types (e.g. PDFs for support attachments); the camera opens only when `camera` is true. */
  accept?: string; camera?: boolean; empty?: string;
}) {
  const nativeCamera = useNativeApp() && camera;
  const [error, setError] = useState<string | null>(null);
  const summary = <span><span className="font-semibold text-ink">{label}</span> · {files.length ? `${files.length} file${files.length === 1 ? "" : "s"} chosen` : empty}</span>;
  const box = "flex min-h-12 cursor-pointer items-center gap-2 rounded-control border border-dashed border-line bg-surface px-3 text-sm text-muted hover:border-strong/40";

  async function shoot() {
    setError(null);
    if (files.length >= max) return setError(`Up to ${max} photos.`);
    const r = await takePhoto();
    if (r.status === "failed") return setError(r.message);
    if (r.status === "unavailable") return document.getElementById(id)?.click();
    if (r.status !== "photo") return;
    // Smaller and without location data before it is sent, as the ticket and proof-of-delivery photos are.
    let file = r.file;
    try {
      const blob = await toJpeg(r.file);
      file = new File([blob], r.file.name.replace(/\.\w+$/, ".jpg"), { type: blob.type });
    } catch { /* keep the camera's own file; the server still checks size and type */ }
    onChange([...files, file].slice(0, max));
  }

  return (
    <div>
      {nativeCamera ? (
        <button type="button" onClick={() => void shoot()} className={`${box} w-full text-left`}>
          <Camera className="size-5 shrink-0" aria-hidden />
          {summary}
        </button>
      ) : (
        <label htmlFor={id} className={box}>
          <Camera className="size-5 shrink-0" aria-hidden />
          {summary}
        </label>
      )}
      <input id={id} type="file" accept={accept} multiple {...(camera && !nativeCamera ? { capture: "environment" as const } : {})} className="sr-only"
        onChange={(e) => {
          const chosen = Array.from(e.target.files ?? []);
          onChange((nativeCamera ? [...files, ...chosen] : chosen).slice(0, max));
          if (nativeCamera) e.target.value = "";
        }} />
      {nativeCamera && (
        <label htmlFor={id} className="mt-1 inline-flex min-h-11 cursor-pointer items-center text-sm font-semibold text-brand-fg underline-offset-2 hover:underline">
          Choose photos instead
        </label>
      )}
      <FormError message={error} />
      {hint ? <p className="mt-1 text-xs text-muted">{hint}</p> : null}
    </div>
  );
}

/** Sends each photo to `url` with the given form fields; returns how many could not be sent. */
export async function uploadPhotos(url: string, fields: Record<string, string>, files: File[]): Promise<number> {
  let failed = 0;
  for (const file of files) {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    body.set("file", file);
    const res = await fetch(url, { method: "POST", body }).catch(() => null);
    if (!res?.ok) failed++;
  }
  return failed;
}
