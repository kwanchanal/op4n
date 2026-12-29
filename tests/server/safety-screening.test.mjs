// Malicious URL screening (Feature Inventory Order 47): the Web Risk adapter,
// the platform denylist, runtime modes, the re-screen handler, and the
// notifier's hourly trigger. The PGlite tests in migration-pglite.test.mjs
// cover the database side.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createSafetyRescreenHandler } from "../../supabase/functions/_shared/internal-handlers.mjs";
import { routeOperation } from "../../supabase/functions/_shared/router.mjs";
import { resolveRuntimeModes } from "../../supabase/functions/_shared/runtime-modes.mjs";
import {
  createConfiguredSafetyPort,
  createWebRiskSafetyPort,
  deterministicSafetyPort,
  SAFETY_POLICY_VERSION,
  screeningUri,
  WEB_RISK_ENDPOINT,
  withPlatformDenylist,
  withProviderBudget,
  withVerdictCache,
} from "../../supabase/functions/_shared/safety-port.mjs";
import { RESCREEN_CRON, runRescreen } from "../../workers/notifier/src/index.mjs";

const KEY = "TEST-ONLY-web-risk-key-0001";
const CREDENTIAL = "c".repeat(64);

function webRisk(respond) {
  const calls = [];
  const port = createWebRiskSafetyPort({
    apiKey: KEY,
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), init });
      return respond(new URL(url));
    },
  });
  return { port, calls };
}

test("Web Risk: no threat approves, a threat blocks, and the verdict carries provider and policy only", async () => {
  const clean = webRisk(() => Response.json({}));
  assert.deepEqual({ ...await clean.port.decide({ destinationUrl: "https://example.com/a" }) },
    { decision: "approved", provider: "google-web-risk", policyVersion: SAFETY_POLICY_VERSION });
  const unsafe = webRisk(() => Response.json({ threat: { threatTypes: ["SOCIAL_ENGINEERING"], expireTime: "2026-12-29T00:00:00Z" } }));
  const verdict = await unsafe.port.decide({ destinationUrl: "http://testsafebrowsing.appspot.com/s/phishing.html" });
  assert.deepEqual({ ...verdict }, { decision: "blocked", provider: "google-web-risk", policyVersion: SAFETY_POLICY_VERSION });
  assert.doesNotMatch(JSON.stringify(verdict), /SOCIAL_ENGINEERING|expireTime/, "threat details never leave the adapter");
});

test("Web Risk: the request uses uris.search, three threat types, and the key in a header, never the URL", async () => {
  const { port, calls } = webRisk(() => Response.json({}));
  await port.decide({ destinationUrl: "https://example.com/page?ref=news#top" });
  const [{ url, init }] = calls;
  assert.equal(`${url.origin}${url.pathname}`, WEB_RISK_ENDPOINT);
  assert.equal(WEB_RISK_ENDPOINT, "https://webrisk.googleapis.com/v1/uris:search");
  assert.deepEqual(url.searchParams.getAll("threatTypes"), ["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE"]);
  assert.equal(url.searchParams.get("uri"), "https://example.com/page?ref=news");
  assert.equal(init.headers["X-Goog-Api-Key"], KEY);
  assert.ok(!url.href.includes(KEY));
  assert.ok(init.signal instanceof AbortSignal);
});

test("Web Risk: errors, quota exhaustion, and unexpected bodies throw so callers fail closed", async () => {
  for (const respond of [
    () => new Response("quota", { status: 429 }),
    () => new Response("down", { status: 503 }),
    () => new Response("denied", { status: 403 }),
    () => Response.json([]),
    () => Response.json({ threat: {} }),
    () => new Response("not json", { status: 200 }),
    () => { throw new TypeError("network"); },
  ]) {
    const { port } = webRisk(respond);
    await assert.rejects(port.decide({ destinationUrl: "https://example.com/" }));
  }
  assert.throws(() => createWebRiskSafetyPort({ apiKey: "" }), /not configured/);
  assert.throws(() => createWebRiskSafetyPort({ apiKey: undefined }), /not configured/);
});

test("privacy: the fragment never leaves, and private-looking destinations are screened by origin only", () => {
  assert.equal(screeningUri("https://example.com/a/b?x=1#frag"), "https://example.com/a/b?x=1");
  for (const destination of [
    "https://example.com/reset?token=abc123",
    "https://example.com/path?sig=deadbeef",
    "https://example.com/files/3f2a9c1e-7b1d-4c3a-9f00-112233445566",
    "https://example.com/password-reset/start",
    "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit",
  ]) {
    assert.equal(screeningUri(destination), `${new URL(destination).origin}/`, destination);
  }
});

test("denylist: a host or any subdomain blocks before the provider is called, even if it would approve", async () => {
  const providerCalls = [];
  const provider = { async decide(input) { providerCalls.push(input); return { decision: "approved", provider: "google-web-risk", policyVersion: SAFETY_POLICY_VERSION }; } };
  const lookups = [];
  const port = withPlatformDenylist(provider, { isDenylisted: async (host) => { lookups.push(host); return host === "evil.example" || host.endsWith(".evil.example"); } });
  for (const destination of ["https://evil.example/x", "https://a.b.evil.example/x", "https://EVIL.example./x"]) {
    assert.deepEqual({ ...await port.decide({ destinationUrl: destination }) },
      { decision: "blocked", provider: "platform-denylist", policyVersion: SAFETY_POLICY_VERSION }, destination);
  }
  assert.equal(providerCalls.length, 0);
  assert.deepEqual(lookups, ["evil.example", "a.b.evil.example", "evil.example"]);
  assert.equal((await port.decide({ destinationUrl: "https://notevil.example/" })).decision, "approved");
  assert.equal(providerCalls.length, 1);
  const broken = withPlatformDenylist(provider, { isDenylisted: async () => { throw new Error("db down"); } });
  await assert.rejects(broken.decide({ destinationUrl: "https://example.com/" }), "a denylist failure fails closed");
});

test("runtime modes: web-risk is real only with the key; Production never resolves deterministic", () => {
  assert.equal(resolveRuntimeModes({ environment: "production", safetyMode: "web-risk", safetyProviderConfigured: true }).safety, "real");
  assert.equal(resolveRuntimeModes({ environment: "production", safetyMode: "web-risk" }).safety, "unavailable");
  assert.equal(resolveRuntimeModes({ environment: "staging", safetyMode: "web-risk", safetyProviderConfigured: false }).safety, "unavailable");
  assert.equal(resolveRuntimeModes({ environment: "staging", safetyMode: "web-risk", safetyProviderConfigured: true }).safety, "real");
  assert.throws(() => resolveRuntimeModes({ environment: "production", safetyMode: "deterministic-approved", safetyProviderConfigured: true }), /deterministic/);
});

test("configured port: real uses Web Risk behind the denylist; unavailable never approves", async () => {
  let fetched = 0;
  const real = createConfiguredSafetyPort({
    safetyKind: "real", apiKey: KEY, isDenylisted: async (host) => host === "bad.example",
    fetchImpl: async () => { fetched += 1; return Response.json({}); },
  });
  assert.equal((await real.decide({ destinationUrl: "https://bad.example/" })).provider, "platform-denylist");
  assert.equal((await real.decide({ destinationUrl: "https://good.example/" })).provider, "google-web-risk");
  assert.equal(fetched, 1);
  const staging = createConfiguredSafetyPort({ safetyKind: "deterministic", isDenylisted: async (host) => host === "bad.example" });
  assert.equal((await staging.decide({ destinationUrl: "https://bad.example/" })).decision, "blocked");
  assert.equal((await staging.decide({ destinationUrl: "https://good.example/" })).provider, "deterministic");
  assert.equal((await createConfiguredSafetyPort({ safetyKind: "unavailable", isDenylisted: async () => false }).decide({ destinationUrl: "https://x.example/" })).decision, "unavailable");
});

test("budget: each provider call consumes the daily budget; an exhausted or failing counter fails closed without calling Google", async () => {
  let fetched = 0;
  const provider = { decide: async () => { fetched += 1; return { decision: "approved", provider: "google-web-risk", policyVersion: SAFETY_POLICY_VERSION }; } };
  let consumed = 0;
  const allowed = withProviderBudget(provider, { consume: async () => { consumed += 1; return { decision: "allowed" }; } });
  assert.equal((await allowed.decide({ destinationUrl: "https://a.example/" })).decision, "approved");
  assert.equal(consumed, 1);
  const limited = withProviderBudget(provider, { consume: async () => ({ decision: "limited" }) });
  await assert.rejects(limited.decide({ destinationUrl: "https://a.example/" }), /daily budget/);
  const broken = withProviderBudget(provider, { consume: async () => { throw new Error("db"); } });
  await assert.rejects(broken.decide({ destinationUrl: "https://a.example/" }), /db/);
  assert.equal(fetched, 1, "Google is called only when the budget allowed it");
});

test("verdict cache: a hit skips the provider; a miss stores only Web Risk verdicts under the hash of the screening URI", async () => {
  const store = new Map();
  const cache = {
    get: async (key) => store.get(key) ?? null,
    put: async (key, value, ttl) => { assert.equal(ttl, 86400); store.set(key, value); },
  };
  let fetched = 0;
  const google = { decide: async () => { fetched += 1; return { decision: "blocked", provider: "google-web-risk", policyVersion: SAFETY_POLICY_VERSION }; } };
  const port = withVerdictCache(google, cache);
  assert.equal((await port.decide({ destinationUrl: "https://bad.example/x#one" })).decision, "blocked");
  assert.equal((await port.decide({ destinationUrl: "https://bad.example/x#two" })).decision, "blocked", "the fragment is not part of the key");
  assert.equal(fetched, 1);
  const [key] = store.keys();
  assert.match(key, /^[0-9a-f]{64}$/, "only a SHA-256 is stored, never the URL");
  const deterministic = withVerdictCache(deterministicSafetyPort("approved"), cache);
  await deterministic.decide({ destinationUrl: "https://other.example/" });
  assert.equal(store.size, 1, "non-provider verdicts are never cached");
  const failing = withVerdictCache(google, { get: async () => { throw new Error("db"); }, put: cache.put });
  await assert.rejects(failing.decide({ destinationUrl: "https://bad.example/x" }), /db/);
});

test("configured port: the denylist wins over a cached verdict, and re-screening (no cache) always asks Google", async () => {
  const store = new Map();
  const verdictCache = { get: async (key) => store.get(key) ?? null, put: async (key, value) => { store.set(key, value); } };
  let fetched = 0;
  const denied = new Set();
  const options = {
    safetyKind: "real", apiKey: KEY,
    isDenylisted: async (host) => denied.has(host),
    consumeBudget: async () => ({ decision: "allowed" }),
    fetchImpl: async () => { fetched += 1; return Response.json({}); },
  };
  const creation = createConfiguredSafetyPort({ ...options, verdictCache });
  const rescreenPort = createConfiguredSafetyPort(options);
  assert.equal((await creation.decide({ destinationUrl: "https://site.example/" })).decision, "approved");
  assert.equal((await creation.decide({ destinationUrl: "https://site.example/" })).decision, "approved");
  assert.equal(fetched, 1, "the second creation used the cache");
  denied.add("site.example");
  assert.equal((await creation.decide({ destinationUrl: "https://site.example/" })).provider, "platform-denylist");
  denied.clear();
  await rescreenPort.decide({ destinationUrl: "https://site.example/" });
  assert.equal(fetched, 2, "re-screening asked Google again");
});

function rescreen({ due, decide, record, environment = "staging", safetyKind = "deterministic", batchLimit } = {}) {
  const recorded = [];
  const logs = [];
  const persistence = {
    async safetyRescreenDue({ limit }) { persistence.limit = limit; return typeof due === "function" ? due() : due; },
    async recordSafetyCheck(input) { recorded.push(input); return record ? record(input) : { kind: "recorded", blocked: input.verdict === "blocked" }; },
  };
  const handler = createSafetyRescreenHandler({
    credential: CREDENTIAL, persistence, environment, safetyKind, batchLimit,
    safetyPort: { decide: decide ?? (async () => ({ decision: "approved", provider: "deterministic", policyVersion: SAFETY_POLICY_VERSION })) },
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  const call = () => handler(new Request("https://x/api/v1/internal/safety/rescreen", {
    method: "POST", headers: { Authorization: `Bearer ${CREDENTIAL}`, "Content-Type": "application/json" }, body: "{}",
  }));
  return { call, recorded, logs, persistence };
}
const ITEM = (code, trigger = "rescreen_24h", url = `https://example.com/${code}`) =>
  ({ linkId: `00000000-0000-4000-8000-${code.padStart(12, "0").slice(-12)}`, canonicalCode: code, fullDestinationUrl: url, checkTrigger: trigger });

test("re-screen: each due link is checked once and a newly unsafe link is recorded as blocked", async () => {
  const { call, recorded, logs } = rescreen({
    due: [ITEM("Aaa1111111", "rescreen_report", "https://bad.example/x"), ITEM("Bbb2222222")],
    decide: async ({ destinationUrl }) => ({
      decision: destinationUrl.includes("bad.example") ? "blocked" : "approved", provider: "google-web-risk", policyVersion: SAFETY_POLICY_VERSION,
    }),
  });
  const response = await call();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { due: 2, checked: 2, blocked: 1, stoppedOnProviderFailure: false });
  assert.deepEqual(recorded.map((item) => [item.checkTrigger, item.verdict, item.provider]), [
    ["rescreen_report", "blocked", "google-web-risk"], ["rescreen_24h", "approved", "google-web-risk"],
  ]);
  assert.deepEqual(logs.map((item) => [item.event, item.code]), [["safety_rescreen_blocked", "Aaa1111111"]]);
  assert.doesNotMatch(JSON.stringify(logs), /bad\.example/, "logs carry codes, never destinations");
});

test("re-screen: the first provider failure stops the batch and records nothing more", async () => {
  let calls = 0;
  const { call, recorded } = rescreen({
    due: [ITEM("Aaa1111111"), ITEM("Bbb2222222"), ITEM("Ccc3333333")],
    decide: async () => { calls += 1; if (calls === 2) throw new Error("429"); return { decision: "approved", provider: "google-web-risk", policyVersion: SAFETY_POLICY_VERSION }; },
  });
  assert.deepEqual(await (await call()).json(), { due: 3, checked: 1, blocked: 0, stoppedOnProviderFailure: true });
  assert.equal(recorded.length, 1);
  assert.equal(calls, 2);
});

test("re-screen: unavailable safety, Production without the real provider, and database failures return 503", async () => {
  assert.equal((await rescreen({ due: [], safetyKind: "unavailable" }).call()).status, 503);
  assert.equal((await rescreen({ due: [], environment: "production", safetyKind: "deterministic" }).call()).status, 503);
  assert.equal((await rescreen({ due: () => { throw new Error("db"); } }).call()).status, 503);
  assert.equal((await rescreen({ due: [ITEM("Aaa1111111")], record: () => { throw new Error("db"); } }).call()).status, 503);
  assert.equal((await rescreen({ due: [], environment: "production", safetyKind: "real" }).call()).status, 200);
});

test("re-screen: the batch is bounded to 1..100 and the route is internal", async () => {
  for (const [input, expected] of [[undefined, 1], [5, 5], [0, 1], [1000, 100]]) {
    const harness = rescreen({ due: [], batchLimit: input });
    await harness.call();
    assert.equal(harness.persistence.limit, expected);
  }
  assert.equal(routeOperation("/functions/v1/op4n-api/api/v1/internal/safety/rescreen", "POST"), "runSafetyRescreen");
});

test("notifier: the 2-minute cron calls re-screen once, logs counts, and never throws", async () => {
  assert.equal(RESCREEN_CRON, "*/2 * * * *");
  const toml = await readFile(new URL("../../workers/notifier/wrangler.toml", import.meta.url), "utf8");
  assert.match(toml, /crons = \[[^\]]*"\*\/2 \* \* \* \*"/);
  const env = { API_BASE_URL: "https://api.test/functions/v1/op4n-api", INTERNAL_SERVICE_CREDENTIAL: "c".repeat(40), OP4N_ENVIRONMENT: "staging" };
  const calls = [];
  const logs = [];
  const log = { info: (event, fields) => logs.push({ event, ...fields }), error: (event, fields) => logs.push({ event, ...fields }) };
  const summary = await runRescreen(env, {
    fetchImpl: async (url, init) => { calls.push({ url, init }); return Response.json({ due: 2, checked: 2, blocked: 1, stoppedOnProviderFailure: false }); },
    log,
  });
  assert.equal(summary.blocked, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.test/functions/v1/op4n-api/api/v1/internal/safety/rescreen");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${"c".repeat(40)}`);
  assert.equal(await runRescreen(env, { fetchImpl: async () => new Response("", { status: 503 }), log }), null);
  assert.deepEqual(logs.map((item) => item.event), ["safety_rescreen", "safety_rescreen_failed"]);
});

test("deterministic verdicts name their provider so the database can refuse them in Production", async () => {
  assert.equal((await deterministicSafetyPort("approved").decide()).provider, "deterministic");
});
