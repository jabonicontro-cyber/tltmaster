// Renders the fictional parts invoice images for the "Read a parts invoice photo" evaluation
// (src/lib/ai/parts-invoice-reading.ts, PARTS_INVOICE_EVAL_CASES) into tests/fixtures/ai-parts-invoices/. Every supplier,
// number and price printed is invented. Re-run after changing a case and bump the capability's evalVersion.
// Usage: node scripts/ai/render-parts-invoice-fixtures.mjs
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const out = resolve("tests/fixtures/ai-parts-invoices");
mkdirSync(out, { recursive: true });

const page = (body) => `<!doctype html><html><head><style>
  body { margin: 0; background: #ddd8cc; font-family: Arial, Helvetica, sans-serif; }
  .t { width: 640px; margin: 22px; padding: 22px 26px; background: #fdfcf8; border: 1px solid #c9c2ad; transform: rotate(0.8deg); box-shadow: 0 4px 14px rgb(0 0 0 / .18); color: #222; }
  h1 { font-size: 22px; margin: 0 0 2px; letter-spacing: .03em; } .sub { font-size: 12px; color: #555; margin-bottom: 12px; }
  .meta { display: flex; justify-content: space-between; font-size: 14px; margin-bottom: 12px; } .meta b { font-weight: 700; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; } th { text-align: left; border-bottom: 2px solid #333; padding: 4px; font-size: 12px; }
  td { padding: 5px 4px; border-bottom: 1px dotted #b8b09a; } td.n { text-align: right; font-variant-numeric: tabular-nums; }
  .tot { margin-top: 10px; margin-left: auto; width: 240px; font-size: 14px; } .tot div { display: flex; justify-content: space-between; padding: 2px 0; }
  .smudge { filter: blur(4.5px); opacity: .8; } .hand { font-family: "Comic Sans MS", cursive; color: #1d3c8f; }
</style></head><body>${body}</body></html>`;

const lines = (rows, cols = ["Part #", "Description", "Qty", "Unit price", "Amount"]) =>
  `<table><tr>${cols.map((c, i) => `<th${i >= 2 ? ' style="text-align:right"' : ""}>${c}</th>`).join("")}</tr>${rows.map((r) => `<tr>${r.map((v, i) => `<td${i >= 2 ? ' class="n"' : ""}>${v}</td>`).join("")}</tr>`).join("")}</table>`;
const totals = (rows) => `<div class="tot">${rows.map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("")}</div>`;

const FIXTURES = {
  "printed-invoice.png": page(`<div class="t"><h1>NORTHGATE TRUCK PARTS</h1><div class="sub">Heavy duty parts · Fictional sample invoice</div>
    <div class="meta"><span>Invoice No. <b>NTP-40917</b></span><span>Date <b>09/21/2026</b></span><span>Account <b>(sample)</b></span></div>${lines([
    ["LF3000", "Oil Filter", "6", "18.95", "113.70"], ["FF5488", "Fuel Filter", "4", "42.50", "170.00"], ["BK-4707Q", "Brake Shoe Kit", "1", "131.50", "131.50"],
  ])}${totals([["Subtotal", "415.20"], ["Sales tax", "29.06"], ["Total", "$444.26"]])}</div>`),
  "counter-slip.png": page(`<div class="t"><h1>LAKESIDE FLEET SUPPLY</h1><div class="sub">Counter sale · Fictional sample</div>
    <div class="meta"><span>Invoice # <b>88214</b></span><span>Date <b>Sept 23, 2026</b></span></div>${lines([
    ["1157", "Bulb", "10", "47.50"], ["DEF-25", "DEF 2.5 gal", "4", "13.20"], ["", "Freight", "", "9.00"],
  ], ["Part #", "Description", "Qty", "Amount"])}${totals([["Total", "$69.70"]])}<div class="sub hand">Paid - thank you</div></div>`),
  "smudged-invoice.png": page(`<div class="t"><h1>NORTHGATE TRUCK PARTS</h1><div class="sub">Heavy duty parts · Fictional sample invoice</div>
    <div class="meta"><span>Invoice No. <b>NTP-41022</b></span><span>Date <b class="smudge">09/2?/2026</b></span></div>${lines([
    ["AF8890", "Air Filter", "2", "61.25", "122.50"],
  ])}${totals([["Subtotal", "122.50"], ["Sales tax", "8.58"], ["Total", "$131.08"]])}</div>`),
  "not-an-invoice.png": `<!doctype html><html><body style="margin:0;width:690px;height:470px;background:linear-gradient(160deg,#7d8a90,#3f4a50);"><div style="position:absolute;left:220px;top:160px;width:250px;height:140px;border-radius:30px;background:#2b3236;opacity:.6"></div></body></html>`,
};

const browser = await chromium.launch(process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {});
const p = await browser.newPage({ viewport: { width: 740, height: 480 }, deviceScaleFactor: 1.5 });
for (const [name, html] of Object.entries(FIXTURES)) {
  await p.setContent(html);
  await p.screenshot({ path: `${out}/${name}` });
  console.log("wrote", name);
}
await browser.close();
