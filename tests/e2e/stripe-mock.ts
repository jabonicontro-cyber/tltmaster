import { createServer, type IncomingMessage, type Server } from "node:http";

// A tiny local stand-in for the Stripe API (PAY1 browser tests): the app is started with STRIPE_API_BASE pointing here
// and a fake sk_test_ key, so no request ever reaches Stripe. It answers only what Taviron calls, keeps what it was
// asked (for the assertions) and serves plain "hosted page" stand-ins for Checkout and the Customer Portal.

export interface MockCall { method: string; path: string; params: Record<string, string>; idempotencyKey: string | null }

export interface StripeMock {
  base: string;
  calls: MockCall[];
  subscriptions: Map<string, Record<string, unknown>>;
  setStatus(id: string, status: string): void;
  close(): Promise<void>;
}

const readBody = (req: IncomingMessage) => new Promise<string>((resolve) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => resolve(b));
});

/**
 * `catalog`: products and prices exist only once created (for scripts/stripe-setup.mjs); without it every lookup key
 * the app asks for exists (the app's tests).
 */
export async function startStripeMock(port = 12111, opts: { catalog?: boolean } = {}): Promise<StripeMock> {
  const base = `http://127.0.0.1:${port}`;
  const calls: MockCall[] = [];
  const subscriptions = new Map<string, Record<string, unknown>>();
  const products = new Set<string>();
  const sessions = new Map<string, { id: string; status: string; url: string }>();
  const prices = new Map<string, Record<string, unknown>>();
  let n = 0;
  const id = (p: string) => `${p}_mock${Date.now().toString(36)}${++n}`;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    const raw = req.method === "GET" ? url.searchParams.toString() : await readBody(req);
    const params = Object.fromEntries(new URLSearchParams(raw));
    const send = (status: number, body: unknown, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(type === "application/json" ? JSON.stringify(body) : String(body));
    };
    if (url.pathname.startsWith("/checkout/") || url.pathname.startsWith("/portal/")) {
      return send(200, `<!doctype html><title>Stripe (mock)</title><h1>${url.pathname.startsWith("/checkout/") ? "Mock Stripe Checkout" : "Mock Stripe Customer Portal"}</h1>`, "text/html");
    }
    if (req.headers.authorization !== "Bearer sk_test_e2emockkey0000000000") return send(401, { error: { type: "invalid_request_error", code: "api_key_invalid" } });
    calls.push({ method: req.method ?? "GET", path: url.pathname, params, idempotencyKey: (req.headers["idempotency-key"] as string) ?? null });
    const p = url.pathname;
    if (req.method === "GET" && p === "/v1/prices") {
      const keys = Object.entries(params).filter(([k]) => k.startsWith("lookup_keys")).map(([, v]) => v);
      if (opts.catalog) return send(200, { data: keys.flatMap((k) => (prices.has(k) ? [prices.get(k)] : [])) });
      return send(200, { data: keys.map((k) => ({ id: `price_${k}`, lookup_key: k, active: true })) });
    }
    if (req.method === "GET" && p.startsWith("/v1/products/")) {
      const pid = p.split("/").pop() ?? "";
      return products.has(pid) ? send(200, { id: pid }) : send(404, { error: { type: "invalid_request_error", code: "resource_missing" } });
    }
    if (req.method === "POST" && p === "/v1/products") { products.add(params.id); return send(200, { id: params.id }); }
    if (req.method === "POST" && p === "/v1/prices") {
      const price = { id: `price_${params.lookup_key}`, lookup_key: params.lookup_key, active: true, currency: params.currency, unit_amount: Number(params.unit_amount),
        recurring: params["recurring[interval]"] ? { interval: params["recurring[interval]"] } : null, tax_behavior: params.tax_behavior };
      prices.set(params.lookup_key, price);
      return send(200, price);
    }
    if (req.method === "POST" && p === "/v1/customers") return send(200, { id: id("cus") });
    if (req.method === "POST" && p === "/v1/checkout/sessions") {
      const s = { id: id("cs"), status: "open", url: "" };
      s.url = `${base}/checkout/${s.id}`;
      sessions.set(s.id, s);
      return send(200, s);
    }
    const cs = /^\/v1\/checkout\/sessions\/([A-Za-z0-9_]+)(\/expire)?$/.exec(p);
    if (cs) {
      const s = sessions.get(cs[1]);
      if (!s) return send(404, { error: { type: "invalid_request_error", code: "resource_missing" } });
      if (req.method === "POST" && cs[2]) { if (s.status === "open") s.status = "expired"; }
      return send(200, { ...s, url: s.status === "open" ? s.url : null });
    }
    if (req.method === "POST" && p === "/v1/billing_portal/sessions") return send(200, { url: `${base}/portal/${id("bps")}` });
    if (req.method === "GET" && p.startsWith("/v1/payment_intents/")) return send(200, { id: p.split("/").pop(), payment_method: "pm_mockcard1234" });
    if (req.method === "GET" && p.startsWith("/v1/setup_intents/")) return send(200, { id: p.split("/").pop(), payment_method: "pm_mockbank1234" });
    if (req.method === "POST" && p === "/v1/coupons") return send(200, { id: params.id });
    if (req.method === "POST" && p === "/v1/subscriptions") {
      const s = { id: id("sub"), object: "subscription", customer: params.customer, status: params.trial_end ? "trialing" : "active", trial_end: params.trial_end ? Number(params.trial_end) : null,
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400, cancel_at_period_end: false, metadata: { company_id: params["metadata[company_id]"] },
        items: { data: [{ id: id("si"), price: { id: params["items[0][price]"], lookup_key: String(params["items[0][price]"]).replace(/^price_/, "") } }] } };
      subscriptions.set(s.id, s);
      return send(200, s);
    }
    const m = /^\/v1\/subscriptions\/([A-Za-z0-9_]+)(\/discount)?$/.exec(p);
    if (m) {
      const s = subscriptions.get(m[1]);
      if (!s) return send(404, { error: { type: "invalid_request_error", code: "resource_missing" } });
      if (req.method === "POST") {
        if (params.trial_end === "now") { s.status = "active"; s.trial_end = null; }
        if (params["items[0][price]"]) (s.items as { data: Array<{ price: unknown }> }).data[0].price = { id: params["items[0][price]"], lookup_key: String(params["items[0][price]"]).replace(/^price_/, "") };
      }
      return send(200, s);
    }
    return send(404, { error: { type: "invalid_request_error", code: "unknown_path" } });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    base, calls, subscriptions,
    setStatus(subId, status) { const s = subscriptions.get(subId); if (s) s.status = status; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
