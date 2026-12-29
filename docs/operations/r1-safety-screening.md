# R1 malicious URL screening

Feature Inventory Order 47. Production creation commits only destinations that
passed a real threat check, and recent or reported links are checked again.

## How it works

| Step | What happens | On failure |
| --- | --- | --- |
| Creation | `op4n-api` checks the platform denylist, then Google Web Risk Lookup (`uris.search`, MALWARE, SOCIAL_ENGINEERING, UNWANTED_SOFTWARE), 3 s bound. Approved: the link and its creation verdict are written in one transaction (`create_guest_link_v3`). Blocked: `422 DESTINATION_BLOCKED`, nothing written. | Provider error, timeout, quota cap (429), or denylist read error: `503 DEPENDENCY_UNAVAILABLE`, nothing written. Existing redirects keep working. |
| Re-screen | The notifier Worker calls `POST /api/v1/internal/safety/rescreen` every 2 minutes (`*/2 * * * *`). It re-checks up to `OP4N_RESCREEN_BATCH` (default 1) link: each link once 24 hours after creation (window up to 8 days) and again after every new report (within 7 days), reports first. | The first provider failure stops the batch; links stay due for the next run. |
| Newly unsafe | `record_safety_check_v1` sets `safety_state = blocked`: the redirect shows the unavailable page, the link leaves Latest Links and search, a `moderation_actions` note (`system:safety-screening`, `safety_block`) is written, and one S1 entry enters the founder digest. | — |

Stored per check (`safety_checks`, append-only): verdict, provider
(`google-web-risk`, `platform-denylist`, `deterministic`), policy version
(`r1-safety-v1`), trigger, time. Never threat types or other provider detail.
The database refuses a `deterministic` verdict in Production.

Founder decision (2026-11-20): no full daily sweep. Re-checking every active
link daily would exceed the provider's free tier.

## What is sent to Google (privacy policy r1-safety-v1)

- The fragment never leaves Op4n.
- A destination that looks private (secret parameter such as `token`/`sig`,
  secret-looking path token, auth/reset/invite path, private-share host such as
  Google Drive or Dropbox) is screened by **origin only** (`https://host/`).
- Everything else is screened as the full URL without the fragment.
- The API key travels in the `X-Goog-Api-Key` header, never in a URL.

Coverage trade-off: a malicious path on an otherwise clean host is not caught
for private-looking links. Host-level threats still are, the denylist still
applies, and those links never appear in public discovery. The founder may
change this policy; a change needs a new policy version.

## Quota and cost

Web Risk Lookup is free up to 100,000 calls/month, then $0.50 per 1,000
(check https://cloud.google.com/web-risk/pricing before activation). Budget at
the R1 target: about 1,000 creation checks + about 1,000 24-hour re-checks +
reports per day.

Google Cloud offers only a per-minute quota for `uris.search`, so the hard cap
is **SearchUris = 2 per minute** (at most 2,880/day and 89,280 in a 31-day
month, below the free 100,000). Every other Web Risk method is set to **0**,
so a leaked key cannot reach the $50/1,000 methods (`threatLists.computeDiff`
would also reprice `uris.search`). Requests over the quota get 429 and are
not processed; creation then fails closed (503 "try again") and re-screening
waits for its next run. Re-screening uses at most 720 calls/day (one every 2
minutes), which leaves at least one call per minute for creation.

Two controls in our own code sit in front of Google:

- **Daily budget (exact):** every Web Risk call first consumes one unit of a
  global counter per environment and UTC day (`rate_limit_counters`, class
  `safety-provider`, identity `global`). Defaults: Production 2,500, Staging
  300 (`OP4N_SAFETY_DAILY_BUDGET` overrides). Together that is at most 2,800
  calls a day, 86,800 in a 31-day month, regardless of how Google treats short
  bursts. An exhausted budget logs `safety_budget_exhausted` and creation fails
  closed (503) until 00:00 UTC; existing links keep redirecting.
- **Verdict cache (creation only):** a Web Risk verdict is reused for 24 hours
  for the same screening URI (stored as its SHA-256 in `safety_verdict_cache`),
  so repeated creations of one destination cost one call. Re-screening never
  uses the cache, and the denylist is checked before it.

Budgets only send alerts; they do not stop spending, and Google's enforced
spend caps do not cover Web Risk (only Cloud Run, Cloud Run Functions, Gemini
API and Vertex AI as of 2026-12-29). The quota is the cost control.

As configured on 2026-12-29: project `op4n-safety`, its own billing account
`op4n` (separate from older projects), budget "op4n any-spend alert" ฿10/month
with email at 10%, 90% and 100%.

## Founder setup (at launch time)

1. Google Cloud: one project (`op4n-safety`) for both Staging and Production,
   so one quota bounds both. Enable the **Web Risk API** and link a dedicated
   billing account (required even for the free tier).
2. APIs & Services → Web Risk API → Quotas: **SearchUris per minute = 2**, all
   other Web Risk quotas **0**.
3. APIs & Services → Credentials → create one API key per environment;
   restrict each to the Web Risk API only (application restriction: none,
   because Edge Functions have no fixed IP).
4. Billing → Budgets & caps: an alerts-only budget (฿10/month) that emails the
   billing admin.
5. GitHub → Settings → Environments → `staging` → add secret
   `SAFETY_PROVIDER_KEY`. The next Staging deploy switches Staging to
   `OP4N_SAFETY_MODE=web-risk` automatically. Production gets its own key in
   the `production` environment at cutover.

The key exists only as a GitHub Environment secret and an Edge Function
secret (`OP4N_SAFETY_PROVIDER_KEY`); it is never in the repository, the
frontend, or a Worker.

## Denylist (SQL editor, per environment)

```sql
-- Block a host and all of its subdomains.
insert into public.safety_denylist (host, reason) values ('evil.example', 'phishing campaign 2026-12');
-- Remove an entry (existing blocked links stay blocked until reviewed).
delete from public.safety_denylist where host = 'evil.example';
-- Recent verdicts.
select check_trigger, verdict, provider, checked_at from public.safety_checks order by checked_at desc limit 20;
```

Hosts are lowercase ASCII with at least one dot; no scheme, path, or wildcard.

## Verification (acceptance criteria)

| AC | How to verify |
| --- | --- |
| 1 Test-unsafe URL → 422, no rows | With the key on Staging: create `http://testsafebrowsing.appspot.com/s/phishing.html`; expect `422 DESTINATION_BLOCKED` and no new `issued_codes` row. |
| 2 Provider failure → 503, no rows | Unit tests (429, 5xx, timeout, bad body); on Staging, temporarily set a wrong key and expect 503. |
| 3 Denylist beats the provider | `insert … ('example.org', 'test')` on Staging, create `https://www.example.org/`, expect 422; then delete the entry. Unit test: the provider is not called. |
| 4 Re-screen flips a link | Report a Staging link, add its host to the denylist, wait for the next 2-minute run (or call the endpoint with the service credential): its short URL shows the unavailable page, it leaves Latest and search, and `moderation_actions` has the `safety_block` note. PGlite test covers the same path. |
| 5 Readiness | `GET /api/v1/internal/health/ready` has a `safety` check; Production is `ready` only with `adapter: real`. |
| 6 Key only in Edge Function secrets | `tests/secret-hygiene.mjs` scans for `SAFETY_PROVIDER_KEY` values; the deploy step writes it only to the function secrets file. |
