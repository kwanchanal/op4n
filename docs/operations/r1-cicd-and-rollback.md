# R1 CI/CD quality gates and production rollback

- Status: Proposed for review
- Scope: Feature Inventory R1, Batch 1, Order 8
- Decision owner and sole initial operator: Founder
- Last updated: 2026-11-08
- Related foundation: [production architecture](../architecture/r1-production-architecture.md), [redirect SLO](../architecture/r1-redirect-slo.md), [environment strategy](../architecture/r1-environment-strategy.md), [database migration process](../architecture/r1-database-migration-process.md), [API contract](../api/r1-api-contract.md), and [secrets/access](../security/r1-secrets-and-access.md)

## Purpose and activation boundary

This record defines executable credential-free CI, a non-mutating release
candidate, fail-closed deployment readiness, and component rollback. It creates
no GitHub Environment, secret, provider target, DNS record, Worker route,
Supabase project, database change, or deployment.

CI is enabled by `.github/workflows/ci.yml` for pull requests, `main`, and
manual verification. `.github/workflows/deployment-readiness.yml` is explicitly
`READINESS_ONLY`: it has no `environment:` binding, no secret reference, no
provider command, and always reports `NOT_DEPLOYED`. This prevents GitHub from
implicitly creating an unprotected Environment. Skipping or passing this dry
run is not a Staging or Production deployment.

Actual deployment remains blocked until the founder configures and verifies
separate protected `Staging` and `Production` GitHub Environments and provider
targets under Orders 3, 5, 6, and 7. That later activation requires review of a
workflow change; it must never be achieved by adding a fallback in this record.

**Staging activation (Feature Inventory: “Provision Staging and enable gated
deployments”).** The founder created the protected `staging` GitHub
Environment (required reviewer: founder; deployment branch: `main` only) and
the Staging Supabase project and Cloudflare credentials. The reviewed
`.github/workflows/deploy-staging.yml` is the only workflow allowed to bind an
Environment or reference secrets; see [Staging deploy](#staging-deploy).

**Production activation (Order 95).** `.github/workflows/deploy-production.yml`
is the second and last workflow allowed to bind an Environment; see
[Production deploy](#production-deploy). It promotes only a release that a
successful Staging deploy already carried.

## Quality-gate flow

```mermaid
flowchart LR
  Change[PR or main SHA] --> CI[Credential-free CI]
  CI --> Hygiene[Secret hygiene]
  CI --> Foundation[Docs API Mermaid workflow validation]
  CI --> Smoke[Headless prototype smoke]
  CI --> Dependency[Conditional dependency and build check]
  Hygiene --> Gate{All pass?}
  Foundation --> Gate
  Smoke --> Gate
  Dependency --> Gate
  Gate -->|No| Block[Block release]
  Gate -->|Yes on main| Artifact[Release-SHA artifact plus sanitized manifest]
  Artifact --> Ready[Non-mutating readiness only]
  Ready -->|No protected environments or targets| Blocked[NOT_DEPLOYED]
```

The local and CI entrypoints are identical:

```text
npm ci --ignore-scripts --no-audit
node tests/dependency-build-check.mjs
node tests/secret-hygiene.mjs
node tests/foundation-validation.mjs
node tests/deployment-readiness.mjs --self-test
node tests/release-artifact.mjs --self-test
node tests/run-prototype-smoke.mjs
node tests/release-artifact.mjs .ci-artifacts <exact-release-sha>
git diff --check
```

The smoke runner starts an ephemeral loopback-only static server and an
isolated headless Chrome profile, invokes the existing product assertions, then
removes the profile. It changes no product behavior or UI. Output is limited to
test names, counts, release SHA, content digest, and `NOT_DEPLOYED`; it must not
print a credential, secret-derived value, connection string, provider project
identifier, request body, or protected destination.

## Workflow security and concurrency

| Path | Trigger | Permission | Credential boundary | Concurrency |
| --- | --- | --- | --- | --- |
| CI | PR, push to `main`, manual | `contents: read` | No Environment, provider, Staging, or Production secret | Same PR/ref may cancel an obsolete CI run. |
| Deployment readiness | Manual only | `contents: read` | No Environment or secret; no provider operation | One target readiness run at a time; `cancel-in-progress: false`. |
| Staging deploy | Manual only (`workflow_dispatch`) | `contents: read`; secrets only in the job bound to the protected `staging` Environment | Credential-free verify job first; Staging-named, Singapore, healthy project preflight; Production origin refusal smoke | `deploy-staging` group; `cancel-in-progress: false`. |
| Production deploy | Manual only (`workflow_dispatch`) | `contents: read`; the credential-free verify job adds `actions: read` to find the Staging run; secrets only in the job bound to the protected `production` Environment | Staging evidence for the exact SHA and digest (≤ 7 days); Production-named, Singapore, healthy project preflight; Web Risk key required; read-only Production smoke | `deploy-production` group; `cancel-in-progress: false`. |

Every external Action is pinned to a reviewed 40-character commit SHA with a
version comment. Checkout does not persist the GitHub credential. CI must never
use a fork-PR secret, `pull_request_target`, hosted-environment credential, or
write permission. `package.json` pins the semantic validators to exact versions,
requires Node 24.15.0 or newer, and `package-lock.json` is the sole install graph
used by `npm ci`. A manifest
without its matching lockfile fails closed.

## Semantic validation and structural policy checks

These are independent gates and neither is described as the other:

- **Semantic OpenAPI validation** uses the dependency-locked Redocly CLI against
  OpenAPI 3.1. It resolves every `$ref` and rejects invalid schemas, media-type
  and parameter examples, missing/duplicate operation IDs, and invalid document
  structure. The repository policy layer separately confirms the approved 12
  operations and absence of status `425`.
- **Semantic Mermaid validation** parses every `mermaid` fence with the pinned
  Mermaid parser in a deterministic Node DOM. It does not merely count fences
  or inspect the first keyword.
- **Semantic workflow YAML validation** parses both workflows with the pinned
  YAML parser using duplicate-key rejection. The policy layer then checks exact
  top-level permissions, full-SHA Action pins, concurrency, no secret reference,
  no accidental `environment:`, and the readiness-only markers.
- **Markdown/repository policy validation** checks fence closure, permitted hard
  breaks, and every relative link. These checks do not claim to be a semantic
  OpenAPI, Mermaid, or GitHub Actions schema validator.

Committed negative fixtures prove rejection of an unresolved OpenAPI reference,
invalid OpenAPI example, duplicate operation ID, malformed Mermaid source, and
malformed/duplicate-unsafe YAML. A future validator upgrade changes both the
exact package version and lockfile only after compatibility review and these
positive and negative cases pass.

## Release identity and evidence

`tests/release-artifact.mjs` accepts only an exact 40-character commit SHA. It
reads `tests/static-site-files.json` from that commit's Git blob, then reads every
approved site file from the same commit's Git tree/blob objects. It never reads
artifact bytes from the working tree. The sorted explicit allowlist means a new
repository file cannot enter an artifact until the allowlist change is reviewed.
Markdown, docs, tests, workflows, and any path outside the approved static roots
are rejected. Every entry must be a regular non-executable `100644` blob;
symlinks, executable modes, missing/ambiguous entries, traversal, backslashes,
and unexpected roots fail closed.

The sanitized manifest contains:

- full release SHA and commit time normalized to ISO UTC `Z`;
- deterministic SHA-256 digest of ordered file paths, modes, hashes, and sizes;
- Git object ID, mode, per-file SHA-256, and byte size; and
- explicit `deploymentState: NOT_DEPLOYED`.

The artifact self-test creates an isolated Git fixture, builds one commit twice
before and after dirtying an allowlisted working-tree file and adding an
unapproved file, and requires byte-for-byte identical outputs and digest. It
also requires a symlink and an unexpected allowlist path to be rejected. The
self-test touches neither the project working tree nor a hosted environment.

The CI artifact name includes the release SHA. An artifact is acceptable only
when the downloaded bytes reproduce the manifest digest and the workflow run
belongs to that SHA. Expired artifacts are missing evidence and block release;
they are not rebuilt under a different SHA and called equivalent. The future
durable release manifest must follow the sanitized, version-controlled evidence
rules from Order 5; expiring Actions artifacts and logs are not its only copy.

## Staging and Production activation gate

The future mutating workflows must be separate jobs bound to exact protected
GitHub Environments. They must prove the expected environment and target using
protected configuration without printing identifiers, and must prove reciprocal
credential denial. No missing variable, placeholder, stale health result,
skipped job, ambiguous target, or unavailable approval may degrade to a warning.
There is no Staging-to-Production or Production-to-Staging fallback.

The sequence is:

1. Select one full release SHA and artifact digest produced by passing `main` CI.
2. Queue a Staging deployment; verify target identity, configuration, platform
   health, active Supabase project, migration/recovery gate, and credential scope.
3. Deploy that immutable artifact to Staging and record sanitized evidence.
4. Run end-to-end Staging smoke, API readiness, canonical redirect destination
   correctness, analytics isolation, and the release gates from the redirect SLO.
5. Freeze the exact Staging SHA, digest, configuration version, migration set,
   evidence timestamps, and workflow/run reference in the release manifest.
6. Founder explicitly promotes that identity through the protected Production
   Environment. If repository visibility/plan cannot enforce approval, block.
7. After approval, revalidate all mutable health, configuration, migration,
   recovery, smoke, redirect-correctness, and SLO evidence. Evidence older than
   its reviewed TTL, missing, skipped, or ambiguous blocks before mutation.
8. Deploy components in their reviewed compatibility order, then repeat the
   post-deploy checks and retain sanitized evidence.

The current readiness workflow exercises only identity and fail-closed rules.
It cannot satisfy steps 2–8 and must never be represented as successful deploy.

## Staging deploy

`.github/workflows/deploy-staging.yml` implements steps 1–4 above for Staging
only. Inputs are one full release SHA that is already an ancestor of `main` and
the artifact digest from that SHA's CI release candidate.

1. **verify-candidate** (no Environment, no secrets): validates the inputs,
   checks out the exact SHA, proves it is on `main`, re-runs every
   credential-free gate, and rebuilds the artifact to compare its digest.
2. **deploy-staging** (Environment `staging`, waits for founder approval):
   rebuilds and re-verifies the artifact, then in order:
   1. `tests/staging-preflight.mjs` confirms through the Supabase Management API
      that the project is `ACTIVE_HEALTHY`, in Singapore, Staging-named, not
      Production-named, and that `db` and `rest` are healthy. Any failure stops
      before mutation.
   2. `supabase db push` applies pending migrations.
   3. `supabase secrets set` writes function secrets from a mode-600 temporary
      file: `OP4N_ENVIRONMENT=staging`, deterministic safety and rate-limit
      modes, `OP4N_SUPABASE_SECRET_KEY` (Supabase reserves the `SUPABASE_`
      prefix for function secrets), the destination HMAC key and version, and
      `INTERNAL_SERVICE_CREDENTIAL` (at least 32 characters; checked before
      any mutation).
   4. `supabase functions deploy op4n-api --no-verify-jwt --use-api`.
   5. `wrangler deploy --env staging` publishes `workers/redirect` on the
      route `staging.op4n.me/*` with `API_BASE_URL` for this project, then
      `wrangler secret put INTERNAL_SERVICE_CREDENTIAL` sets the same
      credential on the Worker. Until the secret is set the Worker fails
      closed with its 503 page.
   6. Writes `config/runtime-config.js` with `environment: "staging"`,
      `adapter: "http"`, the Staging `op4n-api` base URL, and
      `staging.op4n.me`. This is the only deployed file that differs from the
      verified artifact, and it contains no secret; the committed default
      keeps local development on the mock adapter.
   7. `wrangler pages deploy` publishes the allowlisted site to the
      `op4n-staging` Cloudflare Pages project (created on first run).
   8. `tests/staging-smoke.mjs` creates one synthetic link from Origin
      `https://staging.op4n.com` (expects `201`, the exact six PublicLinkCard
      fields, a `staging.op4n.me` short URL, and `no-store`) and sends a
      preflight from Origin `https://op4n.com` (expects no allow-origin), then
      confirms `https://staging.op4n.com/config/runtime-config.js` selects
      the http adapter for this project. It then requests the new code on
      `https://staging.op4n.me` (GET and HEAD expect `302` to the stored
      destination with `no-store`) and checks that an unknown code and a
      malformed path return `404` and `POST` returns `405`, all without
      `Location`.

Pinned tool versions: Supabase CLI `3.0.0`, wrangler `4.158.0`, run through
`npx` because the Supabase package installs its binary in a postinstall script
that the locked `npm ci --ignore-scripts` install deliberately skips.

Deterministic safety and rate-limit modes are accepted only in `local` and
`staging`. `supabase/functions/_shared/runtime-modes.mjs` throws at startup for
an unknown environment or any deterministic mode in Production, so the function
cannot serve requests in that state (`tests/server/runtime-modes.test.mjs`).

**Founder one-time steps for the redirect Worker:** add the GitHub
Environment secret `INTERNAL_SERVICE_CREDENTIAL` (`openssl rand -hex 32`) and
a proxied placeholder DNS record `AAAA staging → 100::` in the `op4n.me` zone
so the Worker route receives traffic.

**Founder one-time step after the first run:** in Cloudflare Pages →
`op4n-staging` → Custom domains, add `staging.op4n.com`. Until then the Staging
frontend is reachable only on its `pages.dev` address.

**Staging rollback:** frontend — Cloudflare Pages → `op4n-staging` →
Deployments → roll back to the previous deployment, or re-dispatch the workflow
with the previous SHA and digest. Edge Function and redirect Worker — re-dispatch the previous SHA, or roll
back the Worker in Cloudflare → Workers & Pages → `op4n-redirect-staging` →
Deployments.
Database — migrations are forward-only; follow Order 5 for any corrective
migration. Each rollback re-runs the Staging smoke.

## Production deploy

`.github/workflows/deploy-production.yml` promotes one release to Production.
Inputs: the full release SHA, its artifact digest, and `cutover_complete`
(whether `op4n.com` and `op4n.me` already point at Cloudflare).

1. **verify-candidate** (no Environment, no secrets, `actions: read`):
   validates the inputs, then requires a successful "R1 Staging deploy" run
   whose name is exactly `Staging deploy <sha> <digest>` and that finished
   within 7 days. The Staging workflow sets that name from its own inputs, and
   a Staging run itself needs founder approval, so the name is trustworthy
   evidence. It then checks out the SHA, proves it is on `main`, re-runs every
   credential-free gate, and rebuilds the artifact to compare the digest.
2. **deploy-production** (Environment `production`, waits for founder
   approval): rebuilds and re-verifies the artifact, then:
   1. refuses to start unless `INTERNAL_SERVICE_CREDENTIAL` (≥ 32 characters),
      `SAFETY_PROVIDER_KEY` (Google Web Risk), `NOTIFY_DESTINATION_EMAIL`, and
      `FOUNDER_SUBJECT_ALLOWLIST` are all present — Production never runs a
      deterministic safety mode;
   2. `DEPLOY_TARGET=production node tests/staging-preflight.mjs` requires an
      `ACTIVE_HEALTHY`, Singapore project whose name says Production and not
      Staging, test, or dev;
   3. `supabase db push`, function secrets (`OP4N_ENVIRONMENT=production`,
      `OP4N_SAFETY_MODE=web-risk`, `OP4N_RATE_LIMIT_MODE=postgres`,
      `OP4N_CONFIG_VERSION=production-r1`), and `supabase functions deploy`;
   4. `wrangler deploy --env production` for the redirect Worker (route
      `op4n.me/*`) and the notifier Worker (`notify@op4n.com`, two Cron
      Triggers), each with its Worker secrets;
   5. the Production runtime config (`environment: "production"`,
      `shortLinkHost: "op4n.me"`) and `_headers` from `tests/site-headers.mjs`
      (enforced CSP, staged HSTS, no `noindex`);
   6. `wrangler pages deploy` to the `op4n-production` Pages project; the
      committed `robots.txt` and `sitemap.xml` are served unchanged;
   7. `tests/production-smoke.mjs`, which is read-only (no link, no report):
      runtime config, security headers, robots, `security.txt`, excluded
      Discover/Showcase paths, exact CORS for `https://op4n.com` and refusal of
      the Staging origin, Latest Links served or paused by its kill switch,
      unknown lookup, Admin gate, disabled sign-up, health, and the synthetic
      link. Before the cutover it checks the frontend on
      `op4n-production.pages.dev` and prints `SKIPPED` for the `op4n.me` and
      HTTP→HTTPS checks; with `cutover_complete=true` it runs all of them on
      the canonical hosts.

**Security headers (card 9).** `tests/site-headers.mjs` builds the CSP from
the artifact: inline `<style>` blocks are allowed by SHA-256 hash, so there is
no `unsafe-inline` or `unsafe-eval`. Staging sends it as
`Content-Security-Policy-Report-Only` (check the browser console on every page
before a Production deploy); Production enforces it. HSTS starts at
`max-age=300` with no `includeSubDomains` or `preload`. The `production`
Environment variables `CSP_MODE=report-only` and `HSTS_MAX_AGE` change either
without a code change (redeploy the same release). Raising HSTS (for example to
1 day, then 1 year) is a founder decision after the rollback rehearsal;
`includeSubDomains` and `preload` need a separate founder approval.

**Founder one-time setup before the first Production deploy:**

1. Supabase: create the Production project (Free, Singapore) with a name that
   contains `production`; in Authentication, turn off public sign-up, create the
   founder Admin user, and set the Site URL to `https://op4n.com`.
2. GitHub → Settings → Environments → `production`: required reviewer =
   founder, deployment branch = `main` only. Secrets: `SUPABASE_ACCESS_TOKEN`,
   `SUPABASE_PROJECT_REF`, `SUPABASE_DB_PASSWORD`, `SUPABASE_SECRET_KEY`,
   `DESTINATION_FINGERPRINT_HMAC_KEY_CURRENT` (new value, `openssl rand -hex
   32`, never the Staging key), `DESTINATION_FINGERPRINT_HMAC_VERSION_CURRENT`,
   `INTERNAL_SERVICE_CREDENTIAL` (new value), `SAFETY_PROVIDER_KEY`,
   `NOTIFY_DESTINATION_EMAIL`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
   Variable: `FOUNDER_SUBJECT_ALLOWLIST` (the Production Admin user's UUID).
3. Google Web Risk: a Production key restricted to the Web Risk API. The
   project quota cap (3,000 `uris.search`/day) covers Staging's 300/day budget
   plus Production's 2,500/day budget; the $1 budget alert stays.

**Cutover (after a green pre-cutover deploy):**

1. Cloudflare Pages → `op4n-production` → Custom domains → add `op4n.com`
   (and `www.op4n.com`, redirected to `op4n.com` by a Bulk Redirect or
   redirect rule). This replaces the GitHub Pages DNS records.
2. `op4n.me` zone: add a proxied `AAAA @ → 100::` record so the Worker route
   receives traffic.
3. Re-dispatch the same SHA and digest with `cutover_complete=true`; every
   canonical-host check must pass.
4. UptimeRobot: add `https://op4n.me/SYNTHETIC1` (5 minutes, follow redirects
   off) and keep it green for 24 hours before any announcement.
5. Backups: `backup.yml` backs up Production nightly with its own secrets
   (`BACKUP_PRODUCTION_SUPABASE_PROJECT_REF`, `BACKUP_PRODUCTION_SUPABASE_DB_PASSWORD`).

**Production rollback:** frontend — Cloudflare Pages → `op4n-production` →
Deployments → roll back, or re-dispatch the previous Staging-verified SHA and
digest. Workers — Cloudflare → `op4n-redirect-production` /
`op4n-notifier-production` → Deployments → roll back. Edge Function —
re-dispatch the previous release. DNS (last resort) — remove the Pages custom
domain and restore the GitHub Pages records for `op4n.com`; delete the
`op4n.me` record so short links fail closed rather than guess. Headers — set
`CSP_MODE=report-only` and redeploy. Database — forward-only, Order 5.

## Rollback and feature shutdown

```mermaid
flowchart TD
  Incident[Post-deploy gate fails] --> Stop[Stop further promotion]
  Stop --> Compatible{Last known-good artifact compatible?}
  Compatible -->|Yes| Component[Roll back affected frontend API or Worker component]
  Compatible -->|No or uncertain| Shutdown[Disable affected feature safely]
  Component --> Verify[Re-run health smoke redirect correctness and SLO gates]
  Shutdown --> Verify
  Verify -->|Pass| Observe[Observe and record incident evidence]
  Verify -->|Fail| Escalate[Founder incident response]
  Escalate --> Database{Database action needed?}
  Database -->|No| Component
  Database -->|Yes| Order5[Follow Order 5 approved restore or corrective migration]
```

- Frontend rollback restores the last known-good GitHub Pages artifact compatible
  with the current API/configuration; it does not change DNS or proxy mode.
- API or Worker rollback restores only the affected versioned artifact and its
  compatible configuration. Never guess a route or target and never move
  `op4n.com` TLS/proxy responsibility.
- A rollback manifest records incident ID, component, bad and restored SHA/digest,
  compatibility evidence, UTC timestamps, operator, checks, and outcome without
  provider identifiers or protected data.
- Database migration is never reversed or restored automatically. Code rollback
  is not database rollback. Any corrective migration or approved restore follows
  Order 5, including recovery-point and attended-release requirements.
- If no compatible application artifact exists, shut down creation, discovery,
  analytics, reporting, or Admin mutation independently as appropriate. Preserve
  the canonical redirect path whenever it is correct and safe. If redirect
  correctness is uncertain, fail closed rather than emit a guessed destination.
- One incorrect destination opens a critical incident immediately. Rollback does
  not close it until authoritative mapping and synthetic correctness pass.

`tests/deployment-readiness.mjs --self-test` provides synthetic evidence that
missing/skipped/stale evidence, mismatched Staging/Production identities,
missing founder approval, and automated database reversal all fail closed. It
does not contact or mutate a real environment.

## Operator checklist

- [ ] Exact release SHA and artifact digest are recorded and reproducible.
- [ ] Required CI checks passed on that SHA; none are skipped or stale.
- [ ] Target and credential reciprocal-negative checks passed without logging IDs.
- [ ] Staging deployment and post-deploy evidence belong to the same identity.
- [ ] Founder approval is enforceable and recorded before Production starts.
- [ ] Mutable Production preflight was rerun after approval.
- [ ] Component order is schema/config compatible and rollback candidates exist.
- [ ] Post-deploy health, smoke, redirect correctness, and SLO gates passed.
- [ ] Sanitized durable manifest is retained; expiring logs are supplemental only.
- [ ] Any rollback or shutdown is attended, bounded, verified, and recorded.

## Acceptance-criteria traceability

| Acceptance criterion | Evidence |
| --- | --- |
| PR and `main` run reproducible credential-free gates with minimum permissions and pinned Actions. | CI workflow, common Node entrypoints, action-pin validator. |
| Secret hygiene, repository/docs/API/Mermaid, smoke, and locked dependency/build checks run. | CI steps, exact package versions/lockfile, semantic validators, structural policy checks, and negative fixtures. |
| CI may cancel obsolete work; deployment cannot. | Separate concurrency policies and structural tests. |
| Separate target/credential boundaries, exact immutable identity, and Production promotion are defined. | Git-object-only allowlisted artifact, reproducibility self-test, activation gate, release manifest, and workflow dry-run identity checks. |
| Unconfigured GitHub Environments cannot be created or used accidentally. | Readiness workflow has no `environment:`/secret/provider command and emits `NOT_DEPLOYED`. |
| Missing, stale, skipped, mismatched, or ambiguous evidence blocks. | Readiness self-tests and activation rules. |
| Rollback is component-bounded and database recovery follows Order 5 only. | Rollback decision tree and runbook. |
| Rollback path is verified without touching real systems. | Synthetic fail-closed self-tests and readiness-only workflow. |

## Principal PO/Architect review

Review should confirm the readiness-only boundary while GitHub Environments are
absent; the future activation sequence and evidence TTL; immutable artifact
allowlist; action versions/pins; provider-neutral target proof; component
rollback order; feature-shutdown policy; and the rule that database recovery is
never automatic. Approval of this record does not authorize deployment or
environment/provider creation.
