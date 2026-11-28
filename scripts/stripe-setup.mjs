#!/usr/bin/env node
// Taviron's plans in Stripe (PAY1, docs/BILLING.md §3). Run by hand by the owner (or Claude, with the owner's TEST key);
// never at build time and never in CI.
//
//   STRIPE_SECRET_KEY=sk_test_… node scripts/stripe-setup.mjs           check only: lists what exists and what is missing
//   STRIPE_SECRET_KEY=sk_test_… node scripts/stripe-setup.mjs --apply   creates what is missing (idempotent)
//
// Products and prices come from src/lib/site/pricing.ts (the published tiers) through src/lib/payments/price-keys.ts,
// the same lookup keys the app uses. Each price is in US dollars and before tax (tax_behavior "exclusive", so Stripe
// Tax can add tax later when the owner turns it on). An existing price with a different amount is never changed: a
// price change on the website makes a new key. Founding discounts are not here: an Admin sets them per company.
//
// Live keys are refused unless STRIPE_LIVE_APPROVED=yes AND --live are both given (the owner, after approving going
// live). The key is never printed.

import { TIERS, annualMonthlyCents } from "../src/lib/site/pricing.ts";
import { priceSpecs } from "../src/lib/payments/price-keys.ts";

const args = new Set(process.argv.slice(2));
const apply = args.has("--apply");
const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
const m = /^(sk|rk)_(test|live)_[A-Za-z0-9]{10,250}$/.exec(key);
if (!m) {
  console.error("Set STRIPE_SECRET_KEY to a Stripe test secret key (sk_test_… or rk_test_…).");
  process.exit(2);
}
if (m[2] === "live" && !(process.env.STRIPE_LIVE_APPROVED === "yes" && args.has("--live"))) {
  console.error("Refused: that is a LIVE key. Going live needs the owner's approval: STRIPE_LIVE_APPROVED=yes and --live.");
  process.exit(2);
}
const base = /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(process.env.STRIPE_API_BASE ?? "") && m[2] === "test" ? process.env.STRIPE_API_BASE : "https://api.stripe.com";

function form(params, prefix = "") {
  const out = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const name = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") out.push(...form(v, name));
    else out.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

async function stripe(method, path, params = {}, idem) {
  const body = form(params).join("&");
  const res = await fetch(method === "GET" && body ? `${base}${path}?${body}` : `${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "stripe-version": "2024-06-20", ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...(idem ? { "idempotency-key": idem } : {}) },
    body: method === "GET" ? undefined : body,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const specs = priceSpecs(TIERS, annualMonthlyCents);
console.log(`Stripe ${m[2] === "live" ? "LIVE" : "test"} mode${base === "https://api.stripe.com" ? "" : ` (local mock ${base})`}: ${specs.length} prices for ${TIERS.length} plans. ${apply ? "Creating what is missing." : "Check only (add --apply to create)."}`);

let missing = 0;
let wrong = 0;
const products = new Map(specs.map((s) => [s.productId, s.productName]));
for (const [id, name] of products) {
  const r = await stripe("GET", `/v1/products/${id}`);
  if (r.status === 200) { console.log(`  product ${id}: exists`); continue; }
  if (r.status !== 404) { console.error(`  product ${id}: Stripe answered ${r.status} (${r.json?.error?.code ?? r.json?.error?.type ?? "error"})`); process.exit(1); }
  missing++;
  if (!apply) { console.log(`  product ${id}: MISSING`); continue; }
  const c = await stripe("POST", "/v1/products", { id, name, metadata: { taviron: "plan" } }, `taviron-product-${id}`);
  if (c.status !== 200) { console.error(`  product ${id}: could not be created (${c.json?.error?.code ?? c.status})`); process.exit(1); }
  console.log(`  product ${id}: created`);
}
for (const s of specs) {
  const r = await stripe("GET", "/v1/prices", { "lookup_keys[0]": s.lookupKey, active: true, limit: 1 });
  const found = r.json?.data?.[0];
  if (found) {
    const ok = found.unit_amount === s.unitAmount && found.currency === "usd" && Boolean(found.recurring) === s.recurring;
    if (!ok) wrong++;
    console.log(`  ${s.lookupKey}: ${ok ? "exists" : "EXISTS WITH A DIFFERENT AMOUNT (left unchanged; check it in Stripe)"}`);
    continue;
  }
  missing++;
  if (!apply) { console.log(`  ${s.lookupKey}: MISSING (${(s.unitAmount / 100).toFixed(2)} USD${s.recurring ? " a month" : " once"})`); continue; }
  const c = await stripe("POST", "/v1/prices", {
    product: s.productId, currency: "usd", unit_amount: s.unitAmount, lookup_key: s.lookupKey, nickname: s.nickname, tax_behavior: "exclusive",
    recurring: s.recurring ? { interval: "month" } : undefined, metadata: { taviron_tier: s.tier, taviron_kind: s.kind },
  }, `taviron-price-${s.lookupKey}`);
  if (c.status !== 200) { console.error(`  ${s.lookupKey}: could not be created (${c.json?.error?.code ?? c.status})`); process.exit(1); }
  console.log(`  ${s.lookupKey}: created`);
}
console.log(apply ? `Done.${wrong ? ` ${wrong} price(s) differ and were left as they are.` : ""}` : missing ? `${missing} missing. Run again with --apply to create them.` : `Everything is in place.${wrong ? ` ${wrong} price(s) differ.` : ""}`);
process.exit(wrong ? 1 : 0);
