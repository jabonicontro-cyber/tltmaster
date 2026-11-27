// Store app icons and splash screens from the Taviron emblem (public/icon.svg; navy, cloud white, electric blue).
// Usage: npm run mobile:assets   (then commit mobile/assets, android/app/src/main/res and ios/App/App/Assets.xcassets)
//
// 1. Draws the source images into mobile/assets with sharp (already installed with Next.js).
// 2. Runs @capacitor/assets (pinned, fetched by npx, not a project dependency) to cut every size iOS and Android need.
import { mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import sharp from "sharp";

const NAVY = "#10233a";
const CLOUD = "#f7f9fc";
const ELECTRIC = "#168bff";
const OUT = join(process.cwd(), "mobile/assets");

// The emblem's glyph in its 32-unit drawing spans x 7..25 and y 8..25 (public/icon.svg).
const GLYPH = `<path d="M7 8h12.5v5H18.5v12h-5V13H7z" fill="${CLOUD}"/><path d="M20.5 8H25v5h-4.5z" fill="${ELECTRIC}"/>`;

/** An SVG of `size` px with the glyph `share` of the width wide, centred, over `background` (or transparent). */
function svg(size, share, background) {
  const scale = (size * share) / 18;
  const tx = size / 2 - 16 * scale;
  const ty = size / 2 - 16.5 * scale;
  const bg = background ? `<rect width="${size}" height="${size}" fill="${background}"/>` : "";
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${bg}` +
      `<g transform="translate(${tx} ${ty}) scale(${scale})">${GLYPH}</g></svg>`,
  );
}

async function png(name, input) {
  await sharp(input).png().toFile(join(OUT, name));
  console.log(`mobile/assets/${name}`);
}

mkdirSync(OUT, { recursive: true });
// iOS draws the rounded corners itself: a full-bleed square, the glyph as large as on the home-screen icon.
await png("icon-only.png", svg(1024, 0.42, NAVY));
// Android adaptive icon: the glyph inside the safe circle (launchers crop to different shapes).
await png("icon-foreground.png", svg(1024, 0.42, null));
await png("icon-background.png", Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="1024" height="1024" fill="${NAVY}"/></svg>`));
// Splash: the emblem small on navy, the same in dark mode.
await png("splash.png", svg(2732, 0.12, NAVY));
await png("splash-dark.png", svg(2732, 0.12, NAVY));

execFileSync(
  "npx",
  ["--yes", "@capacitor/assets@4.0.0", "generate", "--assetPath", "mobile/assets", "--ios", "--android",
    "--iconBackgroundColor", NAVY, "--iconBackgroundColorDark", NAVY,
    "--splashBackgroundColor", NAVY, "--splashBackgroundColorDark", NAVY],
  { stdio: "inherit" },
);

// Capacitor's stock images that the generated ones replace (no file refers to them any more).
for (const stale of [
  "ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732.png",
  "ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732-1.png",
  "ios/App/App/Assets.xcassets/Splash.imageset/splash-2732x2732-2.png",
  "android/app/src/main/res/drawable-v24/ic_launcher_foreground.xml",
  "android/app/src/main/res/drawable/ic_launcher_background.xml",
]) rmSync(stale, { force: true });
