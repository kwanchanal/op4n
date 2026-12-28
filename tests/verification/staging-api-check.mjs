// Staging-only verification for Orders 42, 43, 44, 50 (API side).
import { randomUUID } from "node:crypto";

const API = "https://lynrpgsnbbeztqiqlbzc.supabase.co/functions/v1/op4n-api/api/v1";
const SHORT = "https://staging.op4n.me";
const ORIGIN = "https://staging.op4n.com";
const H = { Origin: ORIGIN };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (k, v) => console.log(JSON.stringify({ check: k, ...v }));

const dest = "https://example.com/r1-check/clicks?utm_source=qa-hidden#topfrag";
const createRes = await fetch(`${API}/links`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID(), ...H },
  body: JSON.stringify({ destinationUrl: dest, title: "R1 check 2026-12-28" }),
});
const created = await createRes.json();
log("create", { status: createRes.status, requestId: createRes.headers.get("x-request-id"), created });
const code = created.canonicalCode;
const card = async () => {
  const r = await fetch(`${API}/links/${code}`, { headers: H });
  return { status: r.status, requestId: r.headers.get("x-request-id"), body: await r.json() };
};
const c0 = await card();
log("card-before", { ...c0 });
const raw = JSON.stringify(c0.body);
log("no-query-leak", { leaks: /qa-hidden|topfrag|utm_source/.test(raw) });

// N GET redirects
const N = 3;
for (let i = 0; i < N; i++) {
  const r = await fetch(`${SHORT}/${code}`, { redirect: "manual" });
  log("redirect-get", { i, status: r.status, location: r.headers.get("location"), cacheControl: r.headers.get("cache-control"), correct: r.headers.get("location") === dest });
}
// Non-counting requests
const head = await fetch(`${SHORT}/${code}`, { method: "HEAD", redirect: "manual" });
log("redirect-head", { status: head.status });
const post = await fetch(`${SHORT}/${code}`, { method: "POST", redirect: "manual" });
log("redirect-post", { status: post.status, allow: post.headers.get("allow") });
const unknown = await fetch(`${SHORT}/ZZZZZZZZ9q`, { redirect: "manual" });
log("redirect-unknown", { status: unknown.status });
const extra = await fetch(`${SHORT}/${code}/extra`, { redirect: "manual" });
log("redirect-extra-path", { status: extra.status });

await sleep(10000);
const c1 = await card();
log("card-after", { status: c1.status, clicks: c1.body.aggregateTotalClicks, expected: (c0.body.aggregateTotalClicks ?? 0) + N });

// Discovery (Order 50)
const latest = await fetch(`${API}/links?limit=100`, { headers: H });
const latestBody = await latest.json();
const item = (latestBody.items ?? []).find((x) => x.canonicalCode === code);
log("latest", { status: latest.status, found: Boolean(item), position: (latestBody.items ?? []).findIndex((x) => x.canonicalCode === code), fields: item ? Object.keys(item).sort() : null, clicks: item?.aggregateTotalClicks });
for (const input of [`https://staging.op4n.me/${code}`, `staging.op4n.me/${code}`, code]) {
  const r = await fetch(`${API}/link-lookup?input=${encodeURIComponent(input)}`, { headers: H });
  const b = await r.json();
  log("lookup", { input, status: r.status, same: b.canonicalCode === code, clicks: b.aggregateTotalClicks, requestId: r.headers.get("x-request-id") });
}
console.log(`CODE=${code}`);
