// Destination safety screening (Feature Inventory Order 47).
//
// A port answers decide({destinationUrl}) with
//   {decision: "approved" | "blocked" | "unavailable", provider, policyVersion}
// and throws when the provider fails. Callers fail closed: creation returns
// 503 and the re-screen job stops its batch. Threat details are never
// returned, stored, or logged.
//
// Adapters:
//   * Google Web Risk Lookup API (uris.search) for Production. Commercial use
//     is permitted; Google Safe Browsing is non-commercial and must not be
//     used. The Update API (computeDiff/hashes.search) is not used because it
//     moves lookups to the higher price.
//   * deterministic "approved" for local and Staging without a provider key.
//   * the platform denylist wraps either adapter and wins over the provider.

import { evaluateDiscovery } from "./discovery-policy.mjs";
import { TIMEOUTS } from "./timeouts.mjs";

export const SAFETY_POLICY_VERSION = "r1-safety-v1";
export const WEB_RISK_ENDPOINT = "https://webrisk.googleapis.com/v1/uris:search";
export const WEB_RISK_THREAT_TYPES = Object.freeze(["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE"]);

const verdict = (decision, provider) => Object.freeze({ decision, provider, policyVersion: SAFETY_POLICY_VERSION });

export function deterministicSafetyPort(decision) {
  if (!["approved", "blocked", "unavailable"].includes(decision)) {
    throw new TypeError("Unsupported deterministic safety decision.");
  }
  return Object.freeze({
    async decide() {
      return verdict(decision, "deterministic");
    },
  });
}

export function unavailableSafetyPort() {
  return Object.freeze({
    async decide() {
      return { decision: "unavailable" };
    },
  });
}

// The minimum destination sent to the provider (privacy policy
// r1-safety-v1). The fragment never leaves Op4n. A destination that looks
// private (the discovery rules flag a secret parameter, a secret-looking path
// token, an auth/reset/invite path, or a private-share host) is screened by
// origin only, so tokens and invitation IDs never reach the provider.
// Trade-off: a malicious path on an otherwise clean host is not caught for
// those links; host-level threats still are, and those links never appear in
// public discovery.
export function screeningUri(destinationUrl) {
  const url = new URL(destinationUrl);
  url.hash = "";
  if (!evaluateDiscovery(new URL(destinationUrl)).eligible) return `${url.origin}/`;
  return url.href;
}

export function createWebRiskSafetyPort({ apiKey, fetchImpl = fetch, timeoutMs = TIMEOUTS.SAFETY_MS }) {
  if (typeof apiKey !== "string" || apiKey.length < 20) {
    throw new Error("The safety provider key is not configured.");
  }
  return Object.freeze({
    async decide({ destinationUrl }) {
      const params = new URLSearchParams();
      for (const type of WEB_RISK_THREAT_TYPES) params.append("threatTypes", type);
      params.set("uri", screeningUri(destinationUrl));
      // The key travels in a header so it never appears in a URL or access log.
      const response = await fetchImpl(`${WEB_RISK_ENDPOINT}?${params}`, {
        method: "GET",
        headers: { "X-Goog-Api-Key": apiKey, Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel();
        // 429 means the daily quota cap is reached: fail closed like an outage.
        throw new Error(`safety provider returned ${response.status}`);
      }
      const body = await response.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error("safety provider returned an unexpected body");
      }
      if (body.threat === undefined) return verdict("approved", "google-web-risk");
      if (Array.isArray(body.threat?.threatTypes) && body.threat.threatTypes.length > 0) {
        return verdict("blocked", "google-web-risk");
      }
      throw new Error("safety provider returned an unexpected body");
    },
  });
}

export function normalizedHost(destinationUrl) {
  return new URL(destinationUrl).hostname.toLowerCase().replace(/\.$/, "");
}

// isDenylisted(host) -> boolean; it throws when the denylist cannot be read,
// and the caller fails closed. A match blocks without spending provider quota.
export function withPlatformDenylist(port, { isDenylisted }) {
  return Object.freeze({
    async decide(input) {
      if (await isDenylisted(normalizedHost(input.destinationUrl))) {
        return verdict("blocked", "platform-denylist");
      }
      return port.decide(input);
    },
  });
}

// `safetyKind` comes from resolveRuntimeModes, which already refuses
// deterministic modes in Production and reports "real" only when the
// provider key is configured.
export const SAFETY_CACHE_TTL_SECONDS = 24 * 60 * 60;

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Counts every provider call against a daily budget held in Postgres (one
// global counter per environment and UTC day). Google's per-minute quota
// tolerates short bursts, so this exact counter is what bounds the month. An
// exhausted budget or a counter failure throws, so screening fails closed.
export function withProviderBudget(port, { consume }) {
  return Object.freeze({
    async decide(input) {
      const result = await consume();
      if (result?.decision !== "allowed") throw new Error("safety provider daily budget reached");
      return port.decide(input);
    },
  });
}

// Reuses a provider verdict for the same screening URI (fragment removed,
// private destinations reduced to their origin) for 24 hours, keyed by its
// SHA-256. Used for creation only: re-screening always asks the provider.
export function withVerdictCache(port, { get, put, ttlSeconds = SAFETY_CACHE_TTL_SECONDS }) {
  return Object.freeze({
    async decide(input) {
      const key = await sha256Hex(screeningUri(input.destinationUrl));
      const cached = await get(key);
      if (cached && (cached.decision === "approved" || cached.decision === "blocked")) {
        return verdict(cached.decision, cached.provider);
      }
      const fresh = await port.decide(input);
      if (fresh.provider === "google-web-risk") await put(key, fresh, ttlSeconds);
      return fresh;
    },
  });
}

// Real screening: denylist -> (creation only) verdict cache -> daily budget ->
// Web Risk. The denylist runs first so a new entry wins over a cached verdict.
export function createConfiguredSafetyPort({
  safetyKind, apiKey, fetchImpl, timeoutMs, isDenylisted, consumeBudget, verdictCache,
}) {
  let port;
  if (safetyKind === "real") {
    port = createWebRiskSafetyPort({ apiKey, fetchImpl, timeoutMs });
    if (typeof consumeBudget === "function") port = withProviderBudget(port, { consume: consumeBudget });
    if (verdictCache) port = withVerdictCache(port, verdictCache);
  } else if (safetyKind === "deterministic") {
    port = deterministicSafetyPort("approved");
  } else {
    return unavailableSafetyPort();
  }
  return typeof isDenylisted === "function" ? withPlatformDenylist(port, { isDenylisted }) : port;
}
