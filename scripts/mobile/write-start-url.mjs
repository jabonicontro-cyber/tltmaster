// Runs after `npx cap copy` / `npx cap sync` copies mobile/www into a native project (package.json
// "capacitor:copy:after"). Writes start.js next to the bundled "could not open" page, so its Try again button opens the
// same address the app opens (server.url + server.appStartPath from capacitor.config.ts). No company data, no secrets.
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const platform = process.env.CAPACITOR_PLATFORM_NAME;
const root = process.env.CAPACITOR_ROOT_DIR || process.cwd();
const config = JSON.parse(process.env.CAPACITOR_CONFIG || "{}");

const dirs = { android: join(root, "android/app/src/main/assets/public"), ios: join(root, "ios/App/App/public") };
const dir = dirs[platform];
if (!dir) process.exit(0); // web or an unknown platform: nothing to write

const server = config.server ?? {};
const url = new URL(server.url ?? "https://www.mytaviron.com");
if (url.protocol !== "https:") throw new Error("server.url must be https");
const start = new URL(server.appStartPath ?? "/", url.origin).toString();

if (!existsSync(dir)) throw new Error(`Expected the copied web folder at ${dir}`);
writeFileSync(join(dir, "start.js"), `window.TAVIRON_START_URL = ${JSON.stringify(start)};\n`);
console.log(`[taviron] ${platform}: Try again opens ${start}`);
