# R1 services and environments

A one-page map of every service and environment Op4n.com uses in R1. It is
written for the founder and anyone joining later. Detail lives in the linked
documents; this page says what exists, where, and why. It holds no secret
values. State as of 2026-12-30, after the Production cutover (Order 95).

Every service runs on a free plan. Spending needs founder approval (see
`r1-quotas.md`).

## Environments

| | Local | Staging | Production |
| --- | --- | --- | --- |
| Purpose | Developer workflow only | Rehearse every release | Real users |
| Frontend | Static files, mock adapters (`data/mock-*.js`) | `https://staging.op4n.com` (Pages project `op4n-staging`) | `https://op4n.com` (Pages project `op4n-production`); `www.op4n.com` 301 → `op4n.com` |
| Short links | None | `https://staging.op4n.me/{code}` | `https://op4n.me/{code}` |
| API and data | None (mock adapters) | Supabase Staging project | Supabase `op4n-production` (Singapore) |
| Founder email sender | None | `notify-staging@op4n.com` | `notify@op4n.com` |
| Deploy | None | Automatic after merge to `main` (`deploy-staging.yml`) | Manual `deploy-production.yml`; the founder approves each run in GitHub |
| GitHub environment | None | `staging` | `production` (required reviewer: founder, `main` only) |

Rules:
- Production deploys only a release (SHA and artifact digest) that deployed
  to Staging successfully within the last 7 days.
- Staging and Production share no data, keys, or secrets, except the Google
  Web Risk project quota (see below).
- The redirect and notifier Workers read `OP4N_ENVIRONMENT` and point at their
  own frontend origin.

Details: `r1-cicd-and-rollback.md`.

## Services

### Cloudflare (one account; DNS for op4n.com and op4n.me)

| Component | Staging | Production | Role |
| --- | --- | --- | --- |
| Pages | `op4n-staging` | `op4n-production` | Hosts the static frontend with security headers (enforced CSP and HSTS on Production) |
| Worker `op4n-redirect` | `op4n-redirect-staging` on `staging.op4n.me/*` | `op4n-redirect-production` on `op4n.me/*` | Resolves a code and answers `302` with `Cache-Control: no-store`. Unknown codes get the 404 page; disabled or unsafe codes get the unavailable page |
| Worker `op4n-notifier` | `op4n-notifier-staging` | `op4n-notifier-production` | Cron `*/2 * * * *`: safety re-screening. Cron `7 1 * * *`: daily ops check and founder digest. Sends email through Cloudflare Email |
| R2 bucket `op4n-backups` | `staging/` prefix | `production/` prefix | Encrypted nightly database backups, 30-day retention |
| Email Routing | | | `support@op4n.com` forwards to the founder's Gmail |
| Redirect Rule | | | `https://www.*` → `https://${1}` (301) |

Limits worth knowing:
- Workers Free allows 5 cron triggers per account. 4 are in use.
- Workers Free allows 100,000 requests a day.
- API tokens cannot be scoped to individual Workers. Deploy safety comes from
  the GitHub environment approval instead.

### Supabase (Free Postgres)

- One project per environment. Production is `op4n-production` in
  Singapore.
- Postgres holds canonical links, issued codes, click events, reports,
  moderation actions, rate limits, and feature flags. Schema changes ship
  only through `supabase/migrations/`.
- The Edge Function `op4n-api` serves the versioned REST API under `/api/v1`.
- Auth is for the Admin console only. Public sign-up is off until R2.
  `FOUNDER_SUBJECT_ALLOWLIST` names the single Admin user. Site URL is
  `https://op4n.com`.
- The project pauses after inactivity. The 5-minute UptimeRobot checks keep
  Production awake; Staging has no monitor and may pause. Recovery steps: `runbooks/supabase-paused.md`.

### Google Web Risk (GCP project `op4n-safety`)

- Screens destinations for malware, social engineering, and unwanted
  software, both at creation and during re-screening.
- There is one API key per environment, each restricted to the Web Risk API.
- The project quota is 2 `uris.search` calls per minute, shared by both
  environments.
- Daily budgets are enforced in code: Production 2,500, Staging 300.
  Verdicts are cached for 24 hours.
- After re-screening, about 1 creation check per minute remains. When the
  quota or budget runs out, creation fails closed with `503` (try again).
  Existing links keep redirecting.
- The GCP project has its own billing account with an alerts-only budget of
  ฿10/month.

Details: `r1-safety-screening.md`.

### GitHub (`kwanchanal/op4n`, public)

- The repository holds source, Actions workflows, and all secrets (per
  environment). No secret values live in the repository.
- The repository stays public: required reviewers on GitHub environments are
  free only for public repositories.
- Workflows:
  - `ci.yml`: quality gates on every PR.
  - `deploy-staging.yml`: deploys Staging.
  - `deploy-production.yml`: deploys Production, gated.
  - `deployment-readiness.yml`: manual, non-mutating readiness check for a target; never deploys.
  - `backup.yml`: nightly at 02:23 UTC for Production and Staging; uses the
    `backup` environment.

### UptimeRobot (free plan, at most 3 monitors)

Each monitor runs every 5 minutes and alerts `support@op4n.com`:
1. Keyword "Make Link" on `https://op4n.com/`.
2. `https://op4n.me/SYNTHETIC1`, expecting a `302` to op4n.com.
3. Production API: `HEAD https://jgzrqazbpcykvbesstbm.supabase.co/functions/v1/op4n-api/api/v1/links`
   (public Latest Links), expecting `200`. It runs the same database query as
   the page, so it catches API or database failures that the redirect check
   could miss.

Staging has no uptime monitor; its deploy smoke tests cover it. Monitors 2 and
3 both reach the Production API and database, so Production Supabase does not
pause. Staging Supabase can pause after a quiet week: see
`runbooks/supabase-paused.md` before a Staging deploy.

`SYNTHETIC1` is one fixed test code that proves the redirect path works. User
links are never monitored individually.

Details: `r1-dashboards-and-alerts.md`.

### Email

- `support@op4n.com` is the single R1 contact for support, abuse, privacy
  requests, alerts, and escalation. It forwards to the founder's Gmail.
- Outbound founder notifications use `notify@op4n.com` (Production) and
  `notify-staging@op4n.com` (Staging).

Details: `r1-support.md` and `r1-founder-notifications.md`.

## Request path

```
Visitor opens op4n.me/{code}
  → Cloudflare Worker op4n-redirect (production)
  → Supabase op4n-api: resolve the code, record the click
  → 302 to the destination (unknown: 404 page; disabled or unsafe: unavailable page)

Visitor creates a link on op4n.com
  → Pages frontend → Supabase op4n-api POST /api/v1/...
  → validation, rate limit, denylist, Google Web Risk → stored in Postgres
```

## Secrets and expiring credentials

- Secrets live only in GitHub → Settings → Environments (`staging`,
  `production`, `backup`), set by name. They never pass through chat or the
  repository.
- The Production Supabase access token and the Cloudflare token
  `op4n-production-deploy` expire around **2027-03-30**. Renew both before
  that date.
- The backup age private key belongs in the founder's password manager.
  Without it no backup can be decrypted. See `r1-backup-restore.md`.

## Free-plan constraints

| Constraint | Effect | Where tracked |
| --- | --- | --- |
| Supabase Free: 500,000 Edge invocations a month | Each redirect uses 2 invocations | Daily ops check, 70% and 90% alerts (`r1-quotas.md`) |
| Workers Free: 100,000 requests a day | A 100,000-redirect spike day hits the limit | `r1-capacity-report.md` |
| Web Risk: 2 calls a minute, shared | About 1 new link a minute; bursts get `503` | `r1-safety-screening.md` |
| UptimeRobot: 3 monitors | No spare monitor | `r1-dashboards-and-alerts.md` |

Because of these limits, R1 launches as a private beta on the free plans. The
daily quota alerts trigger any upgrade, which needs founder approval.
