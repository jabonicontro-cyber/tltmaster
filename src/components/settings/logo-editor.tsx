"use client";

import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { cn } from "@/lib/cn";
import { shrinkLogo } from "@/lib/files/logo-image";
import { analyzeLogo, type Box } from "@/lib/logo-parts";

// Crop and adjust a logo before it is saved (owner 2026-11-30: "I can barely see it and I would like to be able to crop
// it or adjust as needed"). Everything happens in the browser: empty edges are trimmed to start with, the person drags
// the box or its corners to crop, and can put the logo on a background (a white or light logo disappears on the white
// tile it is shown on). The result is one image, saved like any uploaded logo.

const BACKGROUNDS = [
  { key: "none", label: "As it is", color: null },
  { key: "white", label: "White", color: "#ffffff" },
  { key: "dark", label: "Dark", color: "#0c1a2b" },
] as const;
type Background = (typeof BACKGROUNDS)[number]["key"] | "custom";

const VIEW_W = 520;
const VIEW_H = 260;
const MIN = 8;
const PAD = 0.06; // room around the logo when a background is added, as a share of its height

type Drag = { mode: "move" | "nw" | "ne" | "sw" | "se"; startX: number; startY: number; box: Box };

export function LogoEditor({ file, maxBytes, onDone, onCancel }: { file: File; maxBytes: number; onDone: (f: File, previewUrl: string) => void; onCancel: () => void }) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [failed, setFailed] = useState(false);
  const [box, setBox] = useState<Box | null>(null);
  const [full, setFull] = useState<Box | null>(null);
  const [trimmed, setTrimmed] = useState<Box | null>(null);
  const [bg, setBg] = useState<Background>("none");
  const [custom, setCustom] = useState("#1d4ed8");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const drag = useRef<Drag | null>(null);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    const i = new Image();
    i.onload = () => {
      const all = { x: 0, y: 0, w: i.naturalWidth, h: i.naturalHeight };
      let start = all;
      try {
        const c = document.createElement("canvas");
        c.width = i.naturalWidth;
        c.height = i.naturalHeight;
        const ctx = c.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(i, 0, 0);
        const parts = analyzeLogo(ctx.getImageData(0, 0, c.width, c.height));
        if (parts && parts.content.w >= MIN && parts.content.h >= MIN) start = parts.content;
      } catch {
        // keep the whole image
      }
      setImg(i);
      setFull(all);
      setTrimmed(start);
      setBox(start);
    };
    i.onerror = () => setFailed(true);
    i.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const scale = img ? Math.min(VIEW_W / img.naturalWidth, VIEW_H / img.naturalHeight, 1) : 1;
  const color = bg === "custom" ? custom : BACKGROUNDS.find((b) => b.key === bg)?.color ?? null;

  // The finished logo (crop + background) for the previews and for saving.
  function render(maxEdge = 1200): HTMLCanvasElement | null {
    if (!img || !box) return null;
    const s = Math.min(1, maxEdge / Math.max(box.w, box.h));
    const pad = color ? Math.round(box.h * PAD * s) : 0;
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(box.w * s) + pad * 2);
    c.height = Math.max(1, Math.round(box.h * s) + pad * 2);
    const ctx = c.getContext("2d")!;
    if (color) {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, c.width, c.height);
    }
    ctx.drawImage(img, box.x, box.y, box.w, box.h, pad, pad, c.width - pad * 2, c.height - pad * 2);
    return c;
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps -- render reads img, box and color
  const preview = useMemo(() => render(600)?.toDataURL("image/png") ?? "", [img, box, color]);

  function onDown(mode: Drag["mode"], e: ReactPointerEvent) {
    if (!box) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    drag.current = { mode, startX: e.clientX, startY: e.clientY, box };
  }
  function onMove(e: ReactPointerEvent) {
    const d = drag.current;
    if (!d || !img) return;
    const dx = (e.clientX - d.startX) / scale;
    const dy = (e.clientY - d.startY) / scale;
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    let { x, y, w, h } = d.box;
    if (d.mode === "move") {
      x = Math.min(Math.max(0, x + dx), W - w);
      y = Math.min(Math.max(0, y + dy), H - h);
    } else {
      const right = x + w;
      const bottom = y + h;
      if (d.mode === "nw" || d.mode === "sw") x = Math.min(Math.max(0, x + dx), right - MIN);
      if (d.mode === "nw" || d.mode === "ne") y = Math.min(Math.max(0, y + dy), bottom - MIN);
      const nr = d.mode === "ne" || d.mode === "se" ? Math.min(W, Math.max(x + MIN, right + dx)) : right;
      const nb = d.mode === "sw" || d.mode === "se" ? Math.min(H, Math.max(y + MIN, bottom + dy)) : bottom;
      w = nr - x;
      h = nb - y;
    }
    setBox({ x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) });
  }
  function onUp() {
    drag.current = null;
  }

  async function use() {
    const c = render();
    if (!c) return;
    setSaving(true);
    setError(null);
    try {
      const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/png"));
      if (!blob) throw new Error("encode");
      const small = await shrinkLogo(new File([blob], "logo.png", { type: "image/png" }), maxBytes);
      onDone(small, URL.createObjectURL(small));
    } catch {
      setError("This logo could not be made small enough. Crop it closer, or try a smaller copy of the image.");
      setSaving(false);
    }
  }

  const handle = "absolute size-5 rounded-full border-2 border-white bg-brand shadow pointer-coarse:size-7";
  return (
    <Dialog
      open
      onOpenChange={(o) => { if (!o) onCancel(); }}
      size="lg"
      title="Adjust your logo"
      description="Drag the box or its corners to crop. Add a background if the logo is light and hard to see."
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
          <Button onClick={use} loading={saving} disabled={!box}>Use this logo</Button>
        </>
      }
    >
      <div className="space-y-5" data-testid="logo-editor">
        {failed ? <p className="text-sm text-critical">This image could not be opened. Try a PNG or JPEG of the logo.</p> : null}
        {img && box ? (
          <div className="flex justify-center overflow-hidden rounded-2xl bg-surface p-3">
            <div
              className="relative touch-none select-none"
              style={{ width: img.naturalWidth * scale, height: img.naturalHeight * scale, backgroundImage: "repeating-conic-gradient(#e5e7eb 0% 25%, #ffffff 0% 50%)", backgroundSize: "16px 16px" }}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- the person's own file, shown before upload */}
              <img src={img.src} alt="Your logo" className="pointer-events-none size-full" draggable={false} />
              <div
                className="absolute cursor-move ring-2 ring-brand"
                style={{ left: box.x * scale, top: box.y * scale, width: box.w * scale, height: box.h * scale, boxShadow: "0 0 0 9999px rgba(15,23,42,0.45)" }}
                onPointerDown={(e) => onDown("move", e)}
                aria-label="Crop area: drag to move"
              >
                <span className={cn(handle, "-top-2.5 -left-2.5 cursor-nwse-resize")} onPointerDown={(e) => onDown("nw", e)} aria-hidden />
                <span className={cn(handle, "-top-2.5 -right-2.5 cursor-nesw-resize")} onPointerDown={(e) => onDown("ne", e)} aria-hidden />
                <span className={cn(handle, "-bottom-2.5 -left-2.5 cursor-nesw-resize")} onPointerDown={(e) => onDown("sw", e)} aria-hidden />
                <span className={cn(handle, "-right-2.5 -bottom-2.5 cursor-nwse-resize")} onPointerDown={(e) => onDown("se", e)} aria-hidden />
              </div>
            </div>
          </div>
        ) : !failed ? <p className="text-sm text-muted">Opening the image…</p> : null}

        {img ? (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" onClick={() => trimmed && setBox(trimmed)}>Trim empty edges</Button>
            <Button size="sm" variant="ghost" onClick={() => full && setBox(full)}>Use the whole image</Button>
          </div>
        ) : null}

        <fieldset>
          <legend className="mb-2 text-sm font-semibold text-ink">Background behind the logo</legend>
          <div className="flex flex-wrap items-center gap-2">
            {BACKGROUNDS.map((b) => (
              <Button key={b.key} size="sm" variant={bg === b.key ? "primary" : "secondary"} aria-pressed={bg === b.key} onClick={() => setBg(b.key)}>{b.label}</Button>
            ))}
            <label className="flex items-center gap-2 text-sm text-ink">
              <input type="color" aria-label="Pick a background colour" value={custom} onChange={(e) => { setCustom(e.target.value); setBg("custom"); }} className="h-9 w-11 rounded-lg border border-line" />
              Other colour
            </label>
          </div>
        </fieldset>

        {preview ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <p className="mb-1.5 text-xs font-semibold text-muted">In the menu</p>
              <span className="flex h-16 items-center justify-center rounded-2xl bg-white px-4 ring-1 ring-line">
                {/* eslint-disable-next-line @next/next/no-img-element -- preview of the adjusted logo */}
                <img src={preview} alt="" className="max-h-10 max-w-full object-contain" />
              </span>
            </div>
            <div>
              <p className="mb-1.5 text-xs font-semibold text-muted">On invoices and tickets</p>
              <span className="force-light flex h-16 items-center rounded-2xl bg-white px-4 ring-1 ring-line">
                {/* eslint-disable-next-line @next/next/no-img-element -- preview of the adjusted logo */}
                <img src={preview} alt="" className="max-h-12 max-w-[60%] object-contain" />
              </span>
            </div>
          </div>
        ) : null}
        {error ? <p role="alert" className="text-sm font-semibold text-critical">{error}</p> : null}
      </div>
    </Dialog>
  );
}
