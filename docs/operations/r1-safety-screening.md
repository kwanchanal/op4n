# R1 malicious URL screening

Feature Inventory Order 47. Production creation commits only destinations that
passed a real threat check, and recent or reported links are checked again.

## How it works

| Step | What happens | On failure |
| --- | --- | --- |
| Creation | `op4n-api` checks the platform denylist, then Google Web Risk Lookup (`uris.search`, MALWARE, SOCIAL_ENGINEERING, UNWANTED_SOFTWARE), 3 s bound. Approved: the link and its creation verdict are written in one transaction (`create_guest_link_v3`). Blocked: `422 DESTINATION_BLOCKED`, nothing written. | Provider error, timeout, quota cap (429), or denylist read error: `503 DEPENDENCY_UNAVAILABLE`, nothing written. Existing redirects keep working. |
| Re-screen | The notifier Worker calls `POST /api/v1/internal/safety/rescreen` hourly (`17 * * * *`). It re-checks up to `OP4N_RESCREEN_BATCH` (default 20) links: each link once 24 hours after creation (window up to 8 days) and again after every new report (within 7 days), reports first. | The first provider failure stops the batch; links stay due for the next hour. |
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
reports per day. The hard Google Cloud quota cap of 3,000 `uris.search`
requests/day keeps the month under 93,000 calls, so the cost stays $0. When
the cap is hit Google returns 429 and creation fails closed (503) until the
next day; re-screening resumes on its own.

## Founder setup (at launch time)

1. Google Cloud: create project `op4n` (or `op4n-staging` first), enable the
   **Web Risk API**, attach a billing account (required even for the free tier).
2. APIs & Services → Credentials → create an API key; restrict it to the Web
   Risk API only.
3. Quotas: set `uris.search` requests per day to **3,000**.
4. Billing → Budgets: a **$1** budget with email alerts to support@op4n.com.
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
| 4 Re-screen flips a link | Report a Staging link, add its host to the denylist, wait for the hourly run (or call the endpoint with the service credential): its short URL shows the unavailable page, it leaves Latest and search, and `moderation_actions` has the `safety_block` note. PGlite test covers the same path. |
| 5 Readiness | `GET /api/v1/internal/health/ready` has a `safety` check; Production is `ready` only with `adapter: real`. |
| 6 Key only in Edge Function secrets | `tests/secret-hygiene.mjs` scans for `SAFETY_PROVIDER_KEY` values; the deploy step writes it only to the function secrets file. |
