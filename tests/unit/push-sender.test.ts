// Lock-screen notifications (APP1): the server sender with a mocked fetch and a mocked database client. Never calls
// Firebase: the key below is generated for the test and the "push service" is a stand-in.
import { createVerify, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseApns, parseServiceAccount, pushChannels, pushConfig, type ApnsConfig, type PushConfig } from "@/server/push/config";
import { APNS_HOST, apnsProviderToken, apnsRequest, apnsToken, classifyApns, resetApnsToken, sendApns, type ApnsRequest } from "@/server/push/apns";
import { accessToken, classify, fcmMessage, resetAccessToken, sendOne, serviceAccountAssertion, TOKEN_URL } from "@/server/push/fcm";
import { drainPush } from "@/server/push/drain";
import { pushAllowed, pushText, safePushPath } from "@/lib/push";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ACCOUNT_JSON = JSON.stringify({
  type: "service_account", project_id: "taviron-test", private_key_id: "abc", private_key: pem,
  client_email: "push-sender@taviron-test.iam.gserviceaccount.com", client_id: "1",
});
const ready = parseServiceAccount(ACCOUNT_JSON) as Extract<PushConfig, { status: "ready" }>;
const FCM_TOKEN = `f${"a".repeat(40)}:APA91b${"b".repeat(60)}`;
const APNS_TOKEN = "ab12".repeat(16); // 64 hex characters, as an iPhone gives
const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const P8 = ec.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const APNS_ENV_OK = { APNS_KEY_P8: P8, APNS_KEY_ID: "ABC123DEFG", APNS_TEAM_ID: "TEAM123456", APNS_TOPIC: "com.mytaviron.app", APNS_ENV: "production" };
const apnsReady = parseApns(APNS_ENV_OK) as Extract<ApnsConfig, { status: "ready" }>;
const off = { status: "not_configured" } as const;

type Call = { url: string; init: RequestInit };
function fakeFetch(answer: (url: string, init: RequestInit) => Response) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); });
  return { fn, calls };
}
const tokenOk = () => Response.json({ access_token: "ya29.test-token", expires_in: 3599, token_type: "Bearer" });

beforeEach(() => { resetAccessToken(); resetApnsToken(); });

describe("configuration", () => {
  it("is a no-op without the variable and refuses anything that is not one service account", () => {
    expect(pushConfig({})).toEqual({ status: "not_configured" });
    expect(pushChannels({})).toEqual({ android: { status: "not_configured" }, ios: { status: "not_configured" } });
    expect(parseServiceAccount("   ")).toEqual({ status: "not_configured" });
    expect(ready.status).toBe("ready");
    expect(ready.account).toMatchObject({ projectId: "taviron-test", clientEmail: "push-sender@taviron-test.iam.gserviceaccount.com" });
    expect(parseServiceAccount(Buffer.from(ACCOUNT_JSON).toString("base64")).status).toBe("ready");
    // Escaped newlines (as pasted into a dashboard) are accepted.
    expect(parseServiceAccount(ACCOUNT_JSON.replace(/\\n/g, "\\\\n")).status).toBe("ready");
    for (const bad of [
      "{not json",
      JSON.stringify({ ...JSON.parse(ACCOUNT_JSON), type: "authorized_user" }),
      JSON.stringify({ ...JSON.parse(ACCOUNT_JSON), client_email: "someone@gmail.com" }),
      JSON.stringify({ ...JSON.parse(ACCOUNT_JSON), project_id: "../other" }),
      JSON.stringify({ ...JSON.parse(ACCOUNT_JSON), private_key: "not a key" }),
    ]) expect(parseServiceAccount(bad)).toEqual({ status: "invalid" });
  });

  it("Apple's key: all three values needed, IDs and topic checked, an EC key only; escaped newlines accepted", () => {
    expect(apnsReady.status).toBe("ready");
    expect(apnsReady.account).toMatchObject({ keyId: "ABC123DEFG", teamId: "TEAM123456", topic: "com.mytaviron.app", env: "production" });
    expect(parseApns({ ...APNS_ENV_OK, APNS_TOPIC: undefined, APNS_ENV: undefined })).toMatchObject({ status: "ready", account: { topic: "com.mytaviron.app", env: "production" } });
    expect(parseApns({ ...APNS_ENV_OK, APNS_KEY_P8: P8.replace(/\n/g, "\\n") }).status).toBe("ready");
    expect(parseApns({ ...APNS_ENV_OK, APNS_ENV: "sandbox" })).toMatchObject({ account: { env: "sandbox" } });
    for (const bad of [
      { ...APNS_ENV_OK, APNS_KEY_ID: undefined },
      { ...APNS_ENV_OK, APNS_KEY_ID: "abc" },
      { ...APNS_ENV_OK, APNS_TEAM_ID: "team-12345" },
      { ...APNS_ENV_OK, APNS_TOPIC: "not a topic" },
      { ...APNS_ENV_OK, APNS_ENV: "staging" },
      { ...APNS_ENV_OK, APNS_KEY_P8: "not a key" },
      { ...APNS_ENV_OK, APNS_KEY_P8: pem }, // an RSA key is not Apple's push key
    ]) expect(parseApns(bad)).toEqual({ status: "invalid" });
  });

  it("never puts any part of the key in what it returns for a bad value", () => {
    const r = parseServiceAccount(JSON.stringify({ ...JSON.parse(ACCOUNT_JSON), type: "x" }));
    expect(JSON.stringify(r)).not.toContain("PRIVATE KEY");
  });
});

describe("access token", () => {
  it("signs an RS256 assertion for the messaging scope and keeps the token until shortly before it expires", async () => {
    const assertion = serviceAccountAssertion(ready.account, 1_800_000_000);
    const [h, c, sig] = assertion.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toEqual({
      iss: "push-sender@taviron-test.iam.gserviceaccount.com", scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: TOKEN_URL, iat: 1_800_000_000, exp: 1_800_003_600,
    });
    const v = createVerify("RSA-SHA256");
    v.update(`${h}.${c}`);
    expect(v.verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);

    const f = fakeFetch(() => tokenOk());
    const now = 1_800_000_000_000;
    expect(await accessToken(ready.account, f.fn, now)).toBe("ya29.test-token");
    expect(await accessToken(ready.account, f.fn, now + 3_000_000)).toBe("ya29.test-token"); // 50 min later: cached
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe(TOKEN_URL);
    const body = new URLSearchParams(String(f.calls[0].init.body));
    expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    await accessToken(ready.account, f.fn, now + 3_560_000); // within the last minute: a new one
    expect(f.calls).toHaveLength(2);
  });
});

describe("the message", () => {
  it("carries only the kind's words, the time label and the path", () => {
    const m = fcmMessage({ token: FCM_TOKEN, kind: "load_changed", timeLabel: "Tue Dec 2, 6:00 AM", count: 1, path: "/driver" });
    expect(m.message.notification).toEqual({ title: "Load changed: Tue Dec 2, 6:00 AM" });
    expect(m.message.data).toEqual({ kind: "load_changed", path: "/driver" });
    expect(Object.keys(m.message).sort()).toEqual(["android", "data", "notification", "token"]);
    expect(JSON.stringify(m).length).toBeLessThan(500);
    // A label that is not a time is dropped rather than shown.
    expect(fcmMessage({ token: FCM_TOKEN, kind: "load_new", timeLabel: "Prairie View Landscaping", count: 1, path: "/driver" }).message.notification).toEqual({ title: "New load" });
    // A path outside the allowlist never reaches the phone.
    expect(fcmMessage({ token: FCM_TOKEN, kind: "message", timeLabel: "", count: 1, path: "https://evil.example/x" }).message.data.path).toBe("/driver");
  });

  it("words for every kind", () => {
    expect(pushText("load_new", "Tue Dec 2, 6:00 AM")).toEqual({ title: "New load: Tue Dec 2, 6:00 AM" });
    expect(pushText("truck_changed", "Wed Dec 3")).toEqual({ title: "Truck changed: Wed Dec 3" });
    expect(pushText("stop_added", "Fri Dec 12, 12:30 PM")).toEqual({ title: "Stop added: Fri Dec 12, 12:30 PM" });
    expect(pushText("load_canceled", "Tue Dec 2, 6:00 AM")).toEqual({ title: "Assignment canceled: Tue Dec 2, 6:00 AM" });
    expect(pushText("load_canceled", "Prairie View Landscaping")).toEqual({ title: "Assignment canceled" });
    expect(pushText("message", "")).toEqual({ title: "New message from dispatch" });
    expect(pushText("critical", "")).toEqual({ title: "Critical alert", body: "Open Taviron when it is safe." });
    expect(pushText("catch_up", "", 1)).toEqual({ title: "1 update waiting" });
    expect(pushText("catch_up", "", 4)).toEqual({ title: "4 updates waiting" });
  });

  it("deep links: same-site paths from the allowlist only", () => {
    const id = "0b8a7f8e-3c1d-4f5e-9a2b-1c2d3e4f5a6b";
    for (const ok of ["/driver", "/maintenance/my-jobs", "/communications", `/communications/c/${id}`, `/communications/alerts/${id}`]) expect(safePushPath(ok)).toBe(ok);
    for (const bad of ["https://evil.example", "//evil.example/driver", "/driver?next=//x", "/driver/../admin", "/admin", "javascript:alert(1)",
      `/communications/c/${id}/x`, "/communications/c/not-an-id", "driver", "", null, 42, { path: "/driver" }]) expect(safePushPath(bad)).toBeNull();
  });

  it("is never offered in a demo or during a support visit", () => {
    expect(pushAllowed({ isDemo: false, support: null })).toBe(true);
    expect(pushAllowed({ isDemo: true })).toBe(false);
    expect(pushAllowed({ isDemo: false, support: { endsAt: "2026-12-01T00:00:00Z" } })).toBe(false);
    expect(pushAllowed(null)).toBe(false);
  });
});

describe("what FCM's answer means", () => {
  it("UNREGISTERED and INVALID_ARGUMENT turn the phone off; overload retries; the rest fail", () => {
    expect(classify(200, undefined, undefined)).toEqual({ outcome: "sent" });
    expect(classify(404, "NOT_FOUND", "UNREGISTERED")).toEqual({ outcome: "unregistered", error: "UNREGISTERED" });
    expect(classify(400, "INVALID_ARGUMENT", "INVALID_ARGUMENT")).toEqual({ outcome: "unregistered", error: "INVALID_ARGUMENT" });
    expect(classify(429, "RESOURCE_EXHAUSTED", "QUOTA_EXCEEDED").outcome).toBe("retry");
    expect(classify(503, "UNAVAILABLE", "UNAVAILABLE").outcome).toBe("retry");
    expect(classify(403, "PERMISSION_DENIED", "SENDER_ID_MISMATCH")).toEqual({ outcome: "retry", error: "SENDER_ID_MISMATCH" });
    expect(classify(409, "ABORTED", undefined)).toEqual({ outcome: "failed", error: "ABORTED" });
  });

  it("sends with the bearer token and reads FCM's error code", async () => {
    const f = fakeFetch((url) => url === TOKEN_URL ? tokenOk()
      : Response.json({ error: { code: 404, status: "NOT_FOUND", details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" }] } }, { status: 404 }));
    const r = await sendOne(ready.account, { token: FCM_TOKEN, kind: "message", timeLabel: "", count: 1, path: "/communications" }, f.fn);
    expect(r).toEqual({ outcome: "unregistered", error: "UNREGISTERED" });
    const send = f.calls.find((c) => c.url !== TOKEN_URL)!;
    expect(send.url).toBe("https://fcm.googleapis.com/v1/projects/taviron-test/messages:send");
    expect((send.init.headers as Record<string, string>).authorization).toBe("Bearer ya29.test-token");
    expect(JSON.parse(String(send.init.body)).message.token).toBe(FCM_TOKEN);
  });

  it("a refused credential or no network is a retry, not a dead phone", async () => {
    expect(await sendOne(ready.account, { token: FCM_TOKEN, kind: "message", timeLabel: "", count: 1, path: "/driver" }, fakeFetch(() => new Response("no", { status: 400 })).fn)).toEqual({ outcome: "retry", error: "AUTH" });
    const offline = vi.fn(async (url: string) => { if (url === TOKEN_URL) return tokenOk(); throw new TypeError("fetch failed"); });
    expect(await sendOne(ready.account, { token: FCM_TOKEN, kind: "message", timeLabel: "", count: 1, path: "/driver" }, offline)).toEqual({ outcome: "retry", error: "NETWORK" });
  });
});

describe("draining the outbox", () => {
  function fakeAdmin(batches: unknown[][]) {
    const rpc = vi.fn(async (name: string, args?: unknown) => {
      void args;
      if (name === "push_claim") return { data: batches.shift() ?? [], error: null };
      if (name === "push_report") return { data: 1, error: null };
      return { data: {}, error: null };
    });
    return { admin: { rpc } as never, rpc };
  }

  it("without the service account: no claim, no request, only the tidy-up", async () => {
    const { admin, rpc } = fakeAdmin([[{ delivery_id: "x" }]]);
    const f = fakeFetch(() => tokenOk());
    const apns = vi.fn();
    expect(await drainPush(admin, { channels: { android: off, ios: off }, fetch: f.fn, apns })).toMatchObject({ status: "not_configured", channels: { ios: "not_configured", android: "not_configured" }, sent: 0 });
    expect(rpc.mock.calls.map((c) => c[0])).toEqual(["push_housekeeping"]);
    expect((await drainPush(admin, { channels: { android: { status: "invalid" }, ios: off }, fetch: f.fn, apns })).channels.android).toBe("invalid");
    expect(f.fn).not.toHaveBeenCalled();
    expect(apns).not.toHaveBeenCalled();
  });

  it("claims, sends each, and reports sent / retry / dead token", async () => {
    const rows = [
      { delivery_id: "d1", token: `${FCM_TOKEN}1`, platform: "android", kind: "load_new", time_label: "Tue Dec 2, 6:00 AM", item_count: 1, path: "/driver" },
      { delivery_id: "d2", token: `${FCM_TOKEN}2`, platform: "android", kind: "message", time_label: "", item_count: 1, path: "/communications" },
      { delivery_id: "d3", token: `${FCM_TOKEN}3`, platform: "android", kind: "catch_up", time_label: "", item_count: 3, path: "/driver" },
    ];
    const { admin, rpc } = fakeAdmin([rows]);
    const f = fakeFetch((url, init) => {
      if (url === TOKEN_URL) return tokenOk();
      const t = JSON.parse(String(init.body)).message.token as string;
      if (t.endsWith("2")) return Response.json({ error: { status: "UNAVAILABLE", details: [{ errorCode: "UNAVAILABLE" }] } }, { status: 503 });
      if (t.endsWith("3")) return Response.json({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }, { status: 404 });
      return Response.json({ name: "projects/taviron-test/messages/1" });
    });
    const r = await drainPush(admin, { channels: { android: ready, ios: off }, fetch: f.fn });
    expect(r).toEqual({ status: "done", channels: { ios: "not_configured", android: "ready" }, sent: 1, retried: 1, failed: 0, disabled: 1 });
    // Only Android is claimed while Apple's key is missing.
    expect(rpc.mock.calls.find((c) => c[0] === "push_claim")![1]).toEqual({ p_limit: 100, p_platforms: ["android"] });
    const report = rpc.mock.calls.find((c) => c[0] === "push_report")![1] as { p_results: unknown[] };
    expect(report.p_results).toEqual([
      { id: "d1", outcome: "sent" },
      { id: "d2", outcome: "retry", error: "UNAVAILABLE" },
      { id: "d3", outcome: "unregistered", error: "UNREGISTERED" },
    ]);
    // Nothing but counts and codes is reported: no token, no text.
    expect(JSON.stringify(report)).not.toContain(FCM_TOKEN);
    expect(JSON.parse(String(f.calls.find((c) => String(c.init.body).includes(`${FCM_TOKEN}3`))!.init.body)).message.notification).toEqual({ title: "3 updates waiting" });
  });

  it("before the database update: says so and sends nothing", async () => {
    const rpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202" } }));
    const f = fakeFetch(() => tokenOk());
    expect((await drainPush({ rpc } as never, { channels: { android: ready, ios: off }, fetch: f.fn })).status).toBe("not_installed");
    expect(f.fn).not.toHaveBeenCalled();
  });
});

describe("iPhone: directly through Apple (APNs)", () => {
  it("signs an ES256 provider token (JOSE r||s) and reuses it for 50 minutes", () => {
    const t = apnsProviderToken(apnsReady.account, 1_800_000_000);
    const [h, c, sig] = t.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "ES256", kid: "ABC123DEFG" });
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toEqual({ iss: "TEAM123456", iat: 1_800_000_000 });
    const raw = Buffer.from(sig, "base64url");
    expect(raw).toHaveLength(64);
    const v = createVerify("SHA256");
    v.update(`${h}.${c}`);
    expect(v.verify({ key: ec.publicKey, dsaEncoding: "ieee-p1363" }, raw)).toBe(true);

    const now = 1_800_000_000_000;
    const first = apnsToken(apnsReady.account, now);
    expect(apnsToken(apnsReady.account, now + 49 * 60_000)).toBe(first);
    expect(apnsToken(apnsReady.account, now + 51 * 60_000)).not.toBe(first);
  });

  it("the request: the device token in the path, topic, alert type, the fixed words and the path only", () => {
    const now = 1_800_000_000_000;
    const r = apnsRequest(apnsReady.account, { token: APNS_TOKEN, kind: "stop_added", timeLabel: "Tue Dec 2, 6:00 AM", count: 1, path: "/driver" }, "JWT", now);
    expect(r.origin).toBe(APNS_HOST.production);
    expect(r.path).toBe(`/3/device/${APNS_TOKEN}`);
    expect(r.headers).toEqual({ authorization: "bearer JWT", "apns-topic": "com.mytaviron.app", "apns-push-type": "alert", "apns-priority": "5", "apns-expiration": String(1_800_000_000 + 21_600) });
    expect(JSON.parse(r.body)).toEqual({ aps: { alert: { title: "Stop added: Tue Dec 2, 6:00 AM" }, sound: "default" }, kind: "stop_added", path: "/driver" });
    const crit = apnsRequest(apnsReady.account, { token: APNS_TOKEN, kind: "critical", timeLabel: "", count: 1, path: "https://evil.example" }, "JWT", now);
    expect(crit.headers["apns-priority"]).toBe("10");
    expect(JSON.parse(crit.body).path).toBe("/driver");
    expect(apnsRequest({ ...apnsReady.account, env: "sandbox" }, { token: APNS_TOKEN, kind: "catch_up", timeLabel: "", count: 2, path: "/driver" }, "JWT", now))
      .toMatchObject({ origin: APNS_HOST.sandbox, headers: { "apns-collapse-id": "catch_up" } });
  });

  it("410, BadDeviceToken and Unregistered turn the phone off; overload and an expired provider token retry", () => {
    expect(classifyApns(200, undefined)).toEqual({ outcome: "sent" });
    expect(classifyApns(410, "Unregistered")).toEqual({ outcome: "unregistered", error: "UNREGISTERED" });
    expect(classifyApns(400, "BadDeviceToken")).toEqual({ outcome: "unregistered", error: "BAD_DEVICE_TOKEN" });
    expect(classifyApns(400, "DeviceTokenNotForTopic").outcome).toBe("unregistered");
    expect(classifyApns(429, "TooManyRequests").outcome).toBe("retry");
    expect(classifyApns(503, "ServiceUnavailable").outcome).toBe("retry");
    expect(classifyApns(403, "ExpiredProviderToken")).toEqual({ outcome: "retry", error: "EXPIRED_PROVIDER_TOKEN" });
    expect(classifyApns(400, "PayloadTooLarge")).toEqual({ outcome: "failed", error: "PAYLOAD_TOO_LARGE" });
  });

  it("sends through the transport; a dead token, a network error and a non-Apple token are handled", async () => {
    const seen: ApnsRequest[] = [];
    const ok = vi.fn(async (req: ApnsRequest) => { seen.push(req); return { status: 200, body: "" }; });
    expect(await sendApns(apnsReady.account, { token: APNS_TOKEN, kind: "message", timeLabel: "", count: 1, path: "/communications" }, ok)).toEqual({ outcome: "sent" });
    expect(seen[0].headers.authorization).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(JSON.parse(seen[0].body).aps.alert).toEqual({ title: "New message from dispatch" });
    const gone = vi.fn(async () => ({ status: 410, body: JSON.stringify({ reason: "Unregistered", timestamp: 1 }) }));
    expect(await sendApns(apnsReady.account, { token: APNS_TOKEN, kind: "message", timeLabel: "", count: 1, path: "/driver" }, gone)).toEqual({ outcome: "unregistered", error: "UNREGISTERED" });
    const down = vi.fn(async () => { throw new Error("ECONNRESET"); });
    expect(await sendApns(apnsReady.account, { token: APNS_TOKEN, kind: "message", timeLabel: "", count: 1, path: "/driver" }, down)).toEqual({ outcome: "retry", error: "NETWORK" });
    const never = vi.fn();
    expect(await sendApns(apnsReady.account, { token: FCM_TOKEN, kind: "message", timeLabel: "", count: 1, path: "/driver" }, never)).toEqual({ outcome: "unregistered", error: "BAD_DEVICE_TOKEN" });
    expect(never).not.toHaveBeenCalled();
  });

  it("the drain sends iPhones through Apple and Android phones through Firebase, each only with its keys", async () => {
    const rows = [
      { delivery_id: "i1", token: APNS_TOKEN, platform: "ios", kind: "load_new", time_label: "Tue Dec 2, 6:00 AM", item_count: 1, path: "/driver" },
      { delivery_id: "a1", token: FCM_TOKEN, platform: "android", kind: "load_new", time_label: "Tue Dec 2, 6:00 AM", item_count: 1, path: "/driver" },
    ];
    const rpc = vi.fn(async (name: string, args?: unknown) => { void args; return name === "push_claim" ? { data: rows.splice(0), error: null } : { data: 1, error: null }; });
    const apns = vi.fn(async () => ({ status: 200, body: "" }));
    const f = fakeFetch((url) => url === TOKEN_URL ? tokenOk() : Response.json({ name: "m" }));
    const r = await drainPush({ rpc } as never, { channels: { android: ready, ios: apnsReady }, fetch: f.fn, apns });
    expect(r).toMatchObject({ status: "done", channels: { ios: "ready", android: "ready" }, sent: 2 });
    expect(apns).toHaveBeenCalledTimes(1);
    expect(f.calls.filter((c) => c.url.includes("fcm.googleapis.com"))).toHaveLength(1);
    expect(rpc.mock.calls[0]).toEqual(["push_claim", { p_limit: 100, p_platforms: ["ios", "android"] }]);
  });
});
