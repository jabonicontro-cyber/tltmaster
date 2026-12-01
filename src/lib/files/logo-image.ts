// Browser only. Make a company logo small enough to save (MAX_LOGO_BYTES), keeping transparency where the browser can:
// PNG first, then WebP, then JPEG on white, shrinking the long side step by step. A logo shows at most a few hundred
// pixels wide in the app and on invoices, so this never visibly loses quality. Rejects when nothing fits.
const EDGES = [1200, 900, 600, 400, 300];

async function encode(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b && b.type === type ? b : null), type, quality));
}

export async function shrinkLogo(file: Blob, maxBytes: number): Promise<File> {
  if (file.size <= maxBytes) return file instanceof File ? file : new File([file], "logo", { type: file.type });
  const bitmap = await createImageBitmap(file);
  try {
    for (const edge of EDGES) {
      const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const [type, quality] of [["image/png", undefined], ["image/webp", 0.9]] as const) {
        const b = await encode(canvas, type, quality);
        if (b && b.size <= maxBytes) return new File([b], type === "image/png" ? "logo.png" : "logo.webp", { type });
      }
      // JPEG has no transparency: paint white behind the logo first.
      const flat = document.createElement("canvas");
      flat.width = canvas.width;
      flat.height = canvas.height;
      const f = flat.getContext("2d")!;
      f.fillStyle = "#ffffff";
      f.fillRect(0, 0, flat.width, flat.height);
      f.drawImage(canvas, 0, 0);
      const j = await encode(flat, "image/jpeg", 0.9);
      if (j && j.size <= maxBytes) return new File([j], "logo.jpg", { type: "image/jpeg" });
    }
  } finally {
    bitmap.close();
  }
  throw new Error("too-large");
}
