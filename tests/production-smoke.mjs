// Post-deploy Production smoke (Order 95). Read-only: it creates no link and
// files no report, so nothing appears in Production's public surfaces. The
// full create → redirect → count → search → report → disable journey is the
// manual Definition-of-done run on Production.
//
// Before the DNS cutover, op4n.com still serves GitHub Pages and op4n.me has
// no record, so the frontend is checked on FRONTEND_URL (the Pages project's
// own *.pages.dev address) and the op4n.me checks are reported as SKIPPED.
// With CUTOVER_COMPLETE=true every check runs on the canonical hosts and none
// is skipped. Prints no secret, project reference, or destination.
//
// Env: SUPABASE_PROJECT_REF, RELEASE_SHA, INTERNAL_SERVICE_CREDENTIAL,
//      FRONTEND_URL (default https://op4n.com), CUTOVER_COMPLETE (true|false).

import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  checkAdminDenied,
  checkForeignPreflight,
  checkLookup,
  checkNoRedirect,
  checkPublicCard,
  checkSignupDisabled,
  publishableKeyFrom,
} from "./staging-smoke.mjs";

const PRODUCTION_ORIGIN = "https://op4n.com";
const SHORT_ORIGIN = "https://op4n.me";
const STAGING_ORIGIN = "https://staging.op4n.com";

export function checkProductionRuntimeConfig(text, ref) {
  return /adapter:\s*"http"/.test(text) &&
    text.includes(`https://${ref}.supabase.co/functions/v1/op4n-api`) &&
    /shortLinkHost:\s*"op4n\.me"/.test(text) &&
    /environment:\s*"production"/.test(text);
}

export function checkProductionHeaders(headers) {
  const failures = [];
  const csp = headers.get("content-security-policy") ?? "";
  if (!csp) failures.push("Content-Security-Policy is not enforced");
  if (/unsafe-inline|unsafe-eval/.test(csp)) failures.push("CSP allows unsafe-inline or unsafe-eval");
  if (!/frame-ancestors 'none'/.test(csp)) failures.push("CSP does not refuse framing");
  if (headers.get("x-content-type-options") !== "nosniff") failures.push("X-Content-Type-Options is not nosniff");
  if (!headers.get("referrer-policy")) failures.push("Referrer-Policy is missing");
  if (!headers.get("permissions-policy")) failures.push("Permissions-Policy is missing");
  const hsts = headers.get("strict-transport-security") ?? "";
  if (!/max-age=\d+/.test(hsts)) failures.push("Strict-Transport-Security is missing");
  if (/includeSubDomains|preload/i.test(hsts)) failures.push("HSTS widened without founder approval");
  if (/noindex/.test(headers.get("x-robots-tag") ?? "")) failures.push("Production pages send noindex");
  return failures;
}

export function checkAllowedPreflight(status, headers) {
  if (status === 204 && headers.get("access-control-allow-origin") === PRODUCTION_ORIGIN) return [];
  return [`preflight from ${PRODUCTION_ORIGIN} returned ${status} without its exact allow-origin`];
}

// Private beta: the Latest Links kill switch may be paused (503) at launch.
export function checkLatestLinksOrPaused(status, body) {
  if (status === 503 && body?.error?.code === "FEATURE_UNAVAILABLE") return { failures: [], paused: true };
  if (status !== 200 || !Array.isArray(body?.items) || body.items.length > 100) {
    return { failures: [`Latest Links returned ${status}`], paused: false };
  }
  return { failures: body.items.flatMap((item) => checkPublicCard(item).map((message) => `Latest Links: ${message}`)), paused: false };
}

export function checkSyntheticRedirect(status, headers) {
  const failures = [];
  if (status !== 302) failures.push(`op4n.me/SYNTHETIC1 returned ${status}, expected 302`);
  if (!String(headers.get("location") ?? "").startsWith(`${PRODUCTION_ORIGIN}/`)) failures.push("SYNTHETIC1 does not redirect to op4n.com");
  if (headers.get("cache-control") !== "no-store") failures.push("SYNTHETIC1 redirect is not no-store");
  return failures;
}

function selfTest() {
  const ref = "abcdefghijklmnopqrst";
  const goodConfig = `environment: "production", adapter: "http", apiBaseUrl: "https://${ref}.supabase.co/functions/v1/op4n-api", shortLinkHost: "op4n.me"`;
  const goodHeaders = new Headers({
    "content-security-policy": "default-src 'self'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": "camera=()",
    "strict-transport-security": "max-age=300",
  });
  const header = (overrides) => {
    const copy = new Headers(goodHeaders);
    for (const [key, value] of Object.entries(overrides)) value === null ? copy.delete(key) : copy.set(key, value);
    return copy;
  };
  const cases = [
    [checkProductionRuntimeConfig(goodConfig, ref), true],
    [checkProductionRuntimeConfig(goodConfig.replace('"production"', '"staging"'), ref), false],
    [checkProductionRuntimeConfig(goodConfig.replace('"op4n.me"', '"staging.op4n.me"'), ref), false],
    [checkProductionRuntimeConfig(goodConfig, "zzzzzzzzzzzzzzzzzzzz"), false],
    [checkProductionHeaders(goodHeaders).length, 0],
    [checkProductionHeaders(header({ "content-security-policy": null })).length > 0, true],
    [checkProductionHeaders(header({ "content-security-policy": "default-src 'self' 'unsafe-inline'; frame-ancestors 'none'" })).length > 0, true],
    [checkProductionHeaders(header({ "strict-transport-security": null })).length > 0, true],
    [checkProductionHeaders(header({ "strict-transport-security": "max-age=300; includeSubDomains" })).length > 0, true],
    [checkProductionHeaders(header({ "x-robots-tag": "noindex, nofollow" })).length > 0, true],
    [checkAllowedPreflight(204, new Headers({ "access-control-allow-origin": PRODUCTION_ORIGIN })).length, 0],
    [checkAllowedPreflight(204, new Headers({ "access-control-allow-origin": STAGING_ORIGIN })).length, 1],
    [checkLatestLinksOrPaused(503, { error: { code: "FEATURE_UNAVAILABLE" } }).paused, true],
    [checkLatestLinksOrPaused(200, { items: [] }).failures.length, 0],
    [checkLatestLinksOrPaused(500, null).failures.length, 1],
    [checkSyntheticRedirect(302, new Headers({ location: `${PRODUCTION_ORIGIN}/?monitor=synthetic`, "cache-control": "no-store" })).length, 0],
    [checkSyntheticRedirect(302, new Headers({ location: `${STAGING_ORIGIN}/?monitor=synthetic`, "cache-control": "no-store" })).length, 1],
    [checkSyntheticRedirect(404, new Headers({ "cache-control": "no-store" })).length, 2],
  ];
  cases.forEach(([actual, expected], index) => {
    if (actual !== expected) throw new Error(`production smoke self-test ${index + 1} failed`);
  });
  console.log(`PASS production smoke self-tests: ${cases.length} cases`);
}

async function run() {
  const ref = process.env.SUPABASE_PROJECT_REF ?? "";
  const releaseSha = process.env.RELEASE_SHA ?? "";
  const credential = process.env.INTERNAL_SERVICE_CREDENTIAL ?? "";
  const frontend = (process.env.FRONTEND_URL || PRODUCTION_ORIGIN).replace(/\/+$/, "");
  const cutover = process.env.CUTOVER_COMPLETE === "true";
  if (!/^[a-z0-9]{20}$/.test(ref)) throw new Error("SUPABASE_PROJECT_REF is required");
  if (!/^https:\/\//.test(frontend)) throw new Error("FRONTEND_URL must be https");
  if (cutover && frontend !== PRODUCTION_ORIGIN) throw new Error("after cutover the frontend must be checked on https://op4n.com");
  const api = `https://${ref}.supabase.co/functions/v1/op4n-api/api/v1`;
  const failures = [];
  const skipped = [];

  // Frontend: Production runtime config (Pages can lag a few seconds).
  let configText = "";
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const response = await fetch(`${frontend}/config/runtime-config.js`, { cache: "no-store" }).catch(() => null);
    configText = response?.ok ? await response.text() : "";
    if (checkProductionRuntimeConfig(configText, ref)) break;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  if (!checkProductionRuntimeConfig(configText, ref)) failures.push("frontend runtime config is not the Production http config for this project");

  const home = await fetch(`${frontend}/`, { cache: "no-store" }).catch(() => null);
  if (home?.status !== 200) failures.push(`frontend home returned ${home?.status}`);
  else failures.push(...checkProductionHeaders(home.headers).map((message) => `home: ${message}`));
  await home?.body?.cancel();

  const robots = await fetch(`${frontend}/robots.txt`, { cache: "no-store" }).catch(() => null);
  const robotsText = robots?.ok ? await robots.text() : "";
  if (!/User-agent: \*/.test(robotsText) || /^Disallow: \/\s*$/m.test(robotsText)) failures.push("Production robots.txt is missing or disallows everything");

  const securityTxt = await fetch(`${frontend}/.well-known/security.txt`, { cache: "no-store" }).catch(() => null);
  const securityText = securityTxt?.ok ? await securityTxt.text() : "";
  if (!/^Contact: mailto:support@op4n\.com$/m.test(securityText) || !/^Expires: \d{4}-/m.test(securityText)) failures.push("security.txt is missing or invalid");

  for (const path of ["/discover.html", "/showcase.html", "/showcase/hello/hello.js"]) {
    const excluded = await fetch(`${frontend}${path}`, { cache: "no-store", redirect: "manual" }).catch(() => null);
    const body = excluded ? await excluded.text() : "";
    if (excluded?.status === 200 && !/<title>OP4N\.COM<\/title>[\s\S]*id="linkForm"/.test(body)) failures.push(`${path} is still served`);
  }

  // API: exact CORS, public reads, Admin gate, disabled sign-up.
  const allowed = await fetch(`${api}/links`, {
    method: "OPTIONS",
    headers: { Origin: PRODUCTION_ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type,idempotency-key" },
  });
  await allowed.body?.cancel();
  failures.push(...checkAllowedPreflight(allowed.status, allowed.headers));
  const foreign = await fetch(`${api}/links`, {
    method: "OPTIONS",
    headers: { Origin: STAGING_ORIGIN, "Access-Control-Request-Method": "POST" },
  });
  await foreign.body?.cancel();
  failures.push(...checkForeignPreflight(foreign.status, foreign.headers).map((message) => message.replace("Production origin", "Staging origin")));

  const latest = await fetch(`${api}/links`, { headers: { Origin: PRODUCTION_ORIGIN } });
  const latestResult = checkLatestLinksOrPaused(latest.status, await latest.json().catch(() => null));
  failures.push(...latestResult.failures);

  const unknown = await fetch(`${api}/link-lookup?input=${encodeURIComponent("op4n.me/Zz9Zz9Zz9Zz9")}`, { headers: { Origin: PRODUCTION_ORIGIN } });
  failures.push(...checkLookup(unknown.status, await unknown.json().catch(() => null), "not_found"));

  const anonymousAdmin = await fetch(`${api}/admin/session`, { headers: { Origin: PRODUCTION_ORIGIN } });
  failures.push(...checkAdminDenied(anonymousAdmin.status, await anonymousAdmin.json().catch(() => null)));
  const publishableKey = publishableKeyFrom(configText);
  if (publishableKey) {
    const signup = await fetch(`https://${ref}.supabase.co/auth/v1/signup`, {
      method: "POST",
      headers: { apikey: publishableKey, "Content-Type": "application/json" },
      body: JSON.stringify({ email: `op4n-smoke-${randomUUID()}@example.com`, password: randomUUID() }),
    });
    failures.push(...checkSignupDisabled(signup.status, await signup.json().catch(() => null)));
  } else {
    failures.push("runtime config has no publishable key for Admin sign-in");
  }

  // Health and the synthetic monitoring link (never public, never counted).
  const anonymousLive = await fetch(`${api}/internal/health/live`);
  await anonymousLive.body?.cancel();
  if (anonymousLive.status !== 401) failures.push(`health/live without the credential returned ${anonymousLive.status}`);
  if (credential.length >= 32) {
    const auth = { Authorization: `Bearer ${credential}` };
    const ensured = await fetch(`${api}/internal/synthetic/ensure`, { method: "POST", headers: auth });
    await ensured.body?.cancel();
    if (ensured.status !== 200) failures.push(`synthetic ensure returned ${ensured.status}`);
    const live = await fetch(`${api}/internal/health/live`, { headers: auth });
    const liveBody = await live.json().catch(() => null);
    if (live.status !== 200 || liveBody?.status !== "live" || liveBody?.releaseSha !== releaseSha) failures.push("health/live does not report this release");
    if (JSON.stringify(liveBody ?? {}).includes(ref)) failures.push("health/live exposes the project reference");
    const ready = await fetch(`${api}/internal/health/ready`, { headers: auth });
    const readyBody = await ready.json().catch(() => null);
    if (ready.status !== 200) failures.push(`health/ready returned ${ready.status}: ${JSON.stringify(readyBody?.readiness?.checks ?? [])}`);
    const syntheticLookup = await fetch(`${api}/link-lookup?input=SYNTHETIC1`, { headers: { Origin: PRODUCTION_ORIGIN } });
    await syntheticLookup.body?.cancel();
    if (syntheticLookup.status !== 404) failures.push("the synthetic link is publicly discoverable");
  } else {
    failures.push("INTERNAL_SERVICE_CREDENTIAL is not available to the smoke test");
  }

  // Canonical hosts: only meaningful once DNS points at Cloudflare.
  if (cutover) {
    const synthetic = await fetch(`${SHORT_ORIGIN}/SYNTHETIC1`, { redirect: "manual" });
    await synthetic.body?.cancel();
    failures.push(...checkSyntheticRedirect(synthetic.status, synthetic.headers));
    const missing = await fetch(`${SHORT_ORIGIN}/Zz9Zz9Zz9Zz9`, { redirect: "manual" });
    const missingBody = await missing.text();
    failures.push(...checkNoRedirect(missing.status, missing.headers, 404).map((message) => `op4n.me unknown code: ${message}`));
    if (/https?:\/\/(?!op4n\.)/.test(missingBody.replace(/https:\/\/fonts\.[a-z.]+/g, ""))) failures.push("op4n.me unknown-code page links to a foreign host");
    const insecure = await fetch("http://op4n.com/", { redirect: "manual" }).catch(() => null);
    await insecure?.body?.cancel();
    if (![301, 308].includes(insecure?.status) || !String(insecure?.headers.get("location")).startsWith("https://op4n.com")) {
      failures.push(`http://op4n.com/ does not redirect to HTTPS (status ${insecure?.status})`);
    }
  } else {
    skipped.push("op4n.me redirect, op4n.me unknown code, http→https on op4n.com (pre-cutover)");
  }

  if (failures.length) {
    failures.forEach((message) => console.error(`FAIL ${message}`));
    process.exit(1);
  }
  skipped.forEach((message) => console.log(`SKIPPED ${message}`));
  console.log(`PASS Production smoke (${cutover ? "canonical hosts" : "pre-cutover"}): runtime config, security headers, robots, security.txt, excluded pages, exact CORS, Latest Links ${latestResult.paused ? "paused" : "served"}, lookup, Admin gate, disabled sign-up, health, synthetic link${cutover ? ", op4n.me redirect, HTTPS redirect" : ""}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.argv.includes("--self-test")) selfTest();
  else await run();
}
