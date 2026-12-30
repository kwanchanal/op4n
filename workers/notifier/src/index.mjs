// Founder notification Worker (Feature Inventory: "Notify the founder of new
// reports and safety blocks"). Every 4 minutes it claims due outbox rows from
// op4n-api, sends one plain-text digest through Cloudflare Email (send_email
// binding, verified destination only), and completes the batch as sent or
// failed. Every 2 minutes it also triggers safety re-screening (Order 47). The
// digest contains short codes, reason categories, counts, and
// times only: never a destination, report free text, or reporter data.

import { createLogger } from "../../../supabase/functions/_shared/log.mjs";

const MAX_LINES = 50;

function utc(iso) {
  return new Date(iso).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export function renderDigest({ entries, events, environment, shortHost, adminUrl }) {
  const label = environment === "production" ? "Op4n" : `Op4n ${environment[0].toUpperCase()}${environment.slice(1)}`;
  const moderation = entries.filter((entry) => entry.kind !== "ops_alert");
  const alerts = entries.filter((entry) => entry.kind === "ops_alert");
  const links = new Set(moderation.map((entry) => entry.canonicalCode)).size;
  const urgent = entries.some((entry) => entry.priority === "S1");
  const moderationEvents = moderation.reduce((sum, entry) => sum + Number(entry.count || 0), 0);
  const subject = alerts.length
    ? `[${label}] ${urgent ? "S1 " : ""}${alerts.length} operational alert${alerts.length === 1 ? "" : "s"}${moderationEvents ? ` and ${moderationEvents} moderation event${moderationEvents === 1 ? "" : "s"}` : ""}`
    : `[${label}] ${urgent ? "S1 " : ""}${events} new moderation event${events === 1 ? "" : "s"} on ${links} link${links === 1 ? "" : "s"}`;
  const lines = entries.slice(0, MAX_LINES).map((entry) => {
    if (entry.kind === "ops_alert") {
      const detail = String(entry.alertDetail ?? "").replace(/[\r\n]+/g, " ").slice(0, 200);
      return `${entry.priority}  operational alert (${String(entry.alertCode).replace(/[^a-z0-9_]/g, "")}): ${detail}`;
    }
    const what = entry.kind === "safety_block" ? "automatic safety block" : `${entry.reasonCategory} report`;
    const code = String(entry.canonicalCode).replace(/[^A-Za-z0-9]/g, "");
    return `${entry.priority}  ${shortHost}/${code}  ${what} x${entry.count}  (first ${utc(entry.firstAt)}, last ${utc(entry.lastAt)})`;
  });
  if (entries.length > MAX_LINES) lines.push(`…and ${entries.length - MAX_LINES} more groups. Open Admin for the full queue.`);
  const text = [
    `${label}: founder notification digest`,
    "",
    ...lines,
    "",
    `Review and act in Admin: ${adminUrl}`,
    "Triage targets: S1 within 24 hours, S2 within 72 hours, S3 within 7 days.",
    "",
    "This email never includes destinations, report text, or reporter data.",
  ].join("\n");
  return { subject, text };
}

export function buildMime({ from, to, subject, text, messageId, date }) {
  const safe = (value) => String(value).replace(/[\r\n]+/g, " ");
  return [
    `From: Op4n Notifications <${safe(from)}>`,
    `To: ${safe(to)}`,
    `Subject: ${safe(subject)}`,
    `Message-ID: <${safe(messageId)}@op4n.com>`,
    `Date: ${date.toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    text.replace(/\r?\n/g, "\r\n"),
    "",
  ].join("\r\n");
}

async function callInternal(env, fetchImpl, path, body, timeoutMs = 5000) {
  const response = await fetchImpl(`${env.API_BASE_URL}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.INTERNAL_SERVICE_CREDENTIAL}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return response.json();
}

// Returns a summary for logs and tests. Throws only when the API is unreachable;
// the outbox then keeps the rows for the next run.
export async function runDigest(env, {
  fetchImpl = fetch,
  send,
  now = () => new Date(),
  log = createLogger({ service: "notifier-worker", environment: env?.OP4N_ENVIRONMENT }),
} = {}) {
  const claimed = await callInternal(env, fetchImpl, "/api/v1/internal/notifications/claim", {});
  if (!claimed.batchId) return { outcome: "empty" };

  const { subject, text } = renderDigest({
    entries: claimed.entries,
    events: claimed.events,
    environment: env.OP4N_ENVIRONMENT,
    shortHost: env.SHORT_HOST,
    adminUrl: `${env.FRONTEND_ORIGIN}/admin`,
  });
  const raw = buildMime({ from: env.NOTIFY_FROM, to: env.NOTIFY_TO, subject, text, messageId: claimed.batchId, date: now() });

  let outcome = "sent";
  try {
    await send(env.NOTIFY_FROM, env.NOTIFY_TO, raw);
  } catch (error) {
    outcome = "failed";
    log.error("founder_notification_send_failed", { outcome: "error", requestId: claimed.batchId, reason: String(error?.message || error) });
  }
  const completed = await callInternal(env, fetchImpl, "/api/v1/internal/notifications/complete", { batchId: claimed.batchId, outcome });
  if (completed.exhausted > 0) {
    // Picked up by the monitoring alert (card "Create production dashboards and actionable alerts").
    log.error("founder_notification_exhausted", { outcome: "error", requestId: claimed.batchId, rows: completed.exhausted });
  }
  log.info("founder_notification_digest", { outcome, requestId: claimed.batchId, events: claimed.events, groups: claimed.entries.length });
  return { outcome, events: claimed.events, exhausted: completed.exhausted };
}

export const DAILY_CHECK_CRON = "7 1 * * *";

// Once a day: ask op4n-api to queue quota and stale-S1 alerts (Orders 82,
// 83). A failure is logged and never blocks the digest.
export async function runDailyCheck(env, {
  fetchImpl = fetch,
  log = createLogger({ service: "notifier-worker", environment: env?.OP4N_ENVIRONMENT }),
} = {}) {
  try {
    const summary = await callInternal(env, fetchImpl, "/api/v1/internal/ops/daily-check", {});
    log.info("ops_daily_check", { outcome: "ok", ...summary });
    return summary;
  } catch (error) {
    log.error("ops_daily_check_failed", { outcome: "error", reason: String(error?.message || error) });
    return null;
  }
}

export const RESCREEN_CRON = "*/2 * * * *";

// Every 2 minutes: ask op4n-api to re-screen one link (OP4N_RESCREEN_BATCH,
// default 1) that is 24 hours old or newly reported (Order 47). The Google
// Cloud quota is 2 uris.search calls per minute (2,880/day, below the free
// 100,000/month); pacing one check every 2 minutes (720/day) leaves the rest
// for creation instead of spending a burst that the quota would reject. A block is queued in the outbox and reaches the founder
// in the next digest (at most 4 minutes later). A failure is logged; links stay due.
export async function runRescreen(env, {
  fetchImpl = fetch,
  log = createLogger({ service: "notifier-worker", environment: env?.OP4N_ENVIRONMENT }),
} = {}) {
  try {
    const summary = await callInternal(env, fetchImpl, "/api/v1/internal/safety/rescreen", {}, 25000);
    log[summary.stoppedOnProviderFailure ? "error" : "info"]("safety_rescreen", { outcome: summary.stoppedOnProviderFailure ? "error" : "ok", ...summary });
    return summary;
  } catch (error) {
    log.error("safety_rescreen_failed", { outcome: "error", reason: String(error?.message || error) });
    return null;
  }
}

// Workers Free allows 5 Cron Triggers per account, shared by Staging and
// Production, so each environment uses exactly two: the 2-minute tick
// re-screens every time and sends the digest on every second tick (minutes
// divisible by 4), and the daily tick runs the ops check and then the digest.
export const DIGEST_EVERY_MINUTES = 4;

export function scheduledPlan(cron, scheduledTime) {
  if (cron === DAILY_CHECK_CRON) return { rescreen: false, dailyCheck: true, digest: true };
  if (cron === RESCREEN_CRON) {
    const minute = new Date(Number(scheduledTime)).getUTCMinutes();
    return { rescreen: true, dailyCheck: false, digest: Number.isInteger(minute) && minute % DIGEST_EVERY_MINUTES === 0 };
  }
  return { rescreen: false, dailyCheck: false, digest: false };
}

export default {
  async scheduled(event, env, ctx) {
    const plan = scheduledPlan(event?.cron, event?.scheduledTime);
    if (plan.rescreen) ctx.waitUntil(runRescreen(env));
    if (!plan.digest) return;
    const { EmailMessage } = await import("cloudflare:email");
    ctx.waitUntil((async () => {
      if (plan.dailyCheck) await runDailyCheck(env);
      await runDigest(env, {
        send: (from, to, raw) => env.NOTIFY_EMAIL.send(new EmailMessage(from, to, raw)),
      });
    })());
  },
  async fetch() {
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  },
};
