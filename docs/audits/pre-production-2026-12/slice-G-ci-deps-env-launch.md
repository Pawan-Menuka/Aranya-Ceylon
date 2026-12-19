# Pre-production audit 2026-12 — Slice G: CI/CD, dependencies, configuration, secrets, launch readiness

Status: complete (2026-12-19)

**Summary:** 0 Critical · 3 High · 13 Medium · 15 Low · 2 Info (33 rows) + a 28-item launch-day gap list (§7).
No committed secrets in the working tree or in any of the 381 commits (no rotation needed). Top issues: production deploy pipeline last failed at migrations and CI is now red on every PR; the "CI gate" doesn't actually gate Railway; public repo without branch protection / secret scanning; prod safety depends on `NODE_ENV` being set; Stripe test keys accepted in live mode; seeded prod admin can get the public default password and no SUPERADMIN can be created.

Scope: `.github/workflows/*`, env vars (backend + aranya-next), secrets in working tree and git history, dependency hygiene (not `pnpm audit`, already logged), `aranya-next/public/**`, launch-day gap list from `docs/operations/*` and `docs/performance/RELEASE_RUNBOOK.md` + `PHASE_8_RELEASE_CHECKLIST.md`.

Read-only audit. Secret values are redacted to their first 4 chars.

Finding row format: | Severity | Location | Finding | Fix approach | Confidence |

## 1. CI/CD (`.github/workflows/*`, repo settings)

Context verified with `gh api` (read-only): the repository is **public** (`visibility: public`, forking allowed); `main` and `Develop` have **no branch protection and no rulesets**; default workflow token permission is `read` (good); repo secrets present: `DATABASE_URL`, `DIRECT_DATABASE_URL`; no GitHub Environments exist; secret scanning, push protection and Dependabot security updates are all **disabled**. Workflows use `pull_request` (not `pull_request_target`), so fork PRs get no secrets — no misuse found.

| Severity | Location | Finding | Fix approach | Confidence |
|---|---|---|---|---|
| High | `.github/workflows/deploy.yml:43-53`, GitHub run 37314186907 (2026-10-05) | The last production Deploy run on `main` **failed at "Run database migrations"** (CI jobs passed). `main` (5a3808f) has not been successfully migrated by the pipeline since; PR #187 ("fail fast on a malformed database URL") is still open/unmerged. Production schema state vs. `backend/prisma/migrations` is unknown. (Root cause = known malformed `DIRECT_DATABASE_URL` secret — listed here because it is still open and blocks launch.) | Fix the `DIRECT_DATABASE_URL` secret (non-pooled Neon URL), merge #187, re-run Deploy, then confirm `prisma migrate status` against prod is clean before go-live. | confirmed |
| High | `.github/workflows/deploy.yml:7-53` | The "CI gate" is not a real gate. The comment says Railway auto-deploys from `main` on git push; that deploy is triggered by the push itself, independently of this workflow, so new backend code can go live (a) even when CI fails and (b) **before or concurrently with** `prisma migrate deploy` — new code may boot against the old schema. The job only builds the backend to "verify it compiles"; nothing deploys `aranya-next` at all, and hosting is still undecided (known #55/#60; docs also describe a Caddy/VPS topology). | Once hosting is chosen: either enable the host's "wait for CI / check suites" option, or deploy from the workflow (host CLI/deploy hook) as a step **after** migrations. Keep migrations expand-only (backward compatible) so old code survives the window. Add the storefront deploy to the same pipeline. | likely (depends on Railway project setting not visible in repo) |
| High | `ci.yml:55-67`; GitHub run for PR #193 (2026-12-18) | CI is currently **red on every PR**: the "Security audit (fails on critical)" step fails on the critical `proxy-addr <2.0.8` advisory via `express@4.22.1` (already in the audit log). Because deploy.yml calls ci.yml, any new push to `main` will also fail the gate and never run migrations — and with no branch protection, red PRs can still be merged. | Bump Express to a release that pulls `proxy-addr >=2.0.8` (or add a `pnpm.overrides` pin `proxy-addr: ^2.0.8`), get CI green, then add branch protection (below). | confirmed |
| Medium | GitHub repo settings (`main`, `Develop`) | No branch protection / rulesets on either branch: no required status checks, force-push and deletion allowed. A direct push to `main` runs production migrations immediately. | Protect `main` and `Develop`: require PR, require `Quality and unit tests`, `PostgreSQL integration tests`, `Playwright checkout tests`; block force-push/deletion. | confirmed |
| Medium | GitHub repo settings / `deploy.yml:18-22` | Production DB credentials are plain **repository** secrets, not environment-scoped. Any workflow file pushed to any branch of the repo (owner/collaborator, or a compromised Dependabot-updated action) can read `DATABASE_URL`. No `environment: production` with branch restriction / required reviewer. | Create a `production` Environment limited to `main`, move `DATABASE_URL`/`DIRECT_DATABASE_URL` into it, set `environment: production` on the deploy job. | confirmed |
| Medium | GitHub repo settings | Secret scanning, push protection and Dependabot security updates are disabled on a **public** repo (all free for public repos). A future accidental commit of a key would not be blocked or alerted. | Enable secret scanning + push protection + Dependabot security updates in Settings → Code security. | confirmed |
| Medium | `aranya-next/playwright.config.ts:24-33`, `aranya-next/e2e/` (1 spec) | The only browser test runs against `next dev` with the backend pointed at a dead port (`127.0.0.1:59999`) and mocked routes; CI never exercises the production build of the storefront against a real API (performance.yml does a production smoke but only on path-filtered PRs and is not part of the deploy gate). | Add a post-build smoke (`next start` + backend on the CI Postgres) covering home, PLP, PDP, cart, sign-in to `ci.yml`, or make the performance smoke a required check. | confirmed |
| Low | `.github/workflows/deploy.yml` | No `concurrency:` group and no `timeout-minutes` on the deploy job: two quick pushes to `main` can run overlapping migrate/deploy jobs; a hung migration holds a runner for 6 h. | `concurrency: { group: deploy-production, cancel-in-progress: false }` and `timeout-minutes: 20`. | confirmed |
| Low | all workflows | No explicit `permissions:` block (relies on the repo default `read`, which is currently correct). A later change of the repo default would silently widen the token. | Add top-level `permissions: contents: read` to each workflow. | confirmed |
| Low | `ci.yml:19,110,140`, `deploy.yml:26`, `performance.yml:45`; `ci.yml:78` | Third-party action `pnpm/action-setup@v6` pinned to a mutable major tag (first-party `actions/*` likewise); Lighthouse runs `pnpm dlx @lhci/cli@0.13.x` (floating range fetched at run time). Supply-chain exposure in a job that, under deploy.yml, runs in the same workflow as prod secrets. | Pin third-party actions to commit SHAs (Dependabot keeps them updated); pin `@lhci/cli` to an exact version. | confirmed |
| Low | open PRs #172, #173 (since 2026-10-02) | Dependabot major bumps (vitest 5, dotenv 18) left open for 2.5 months; the weekly group PR #193 is red. Dependency hygiene is drifting. | Close/ignore the majors deliberately (add to dependabot `ignore`) or schedule them; fix #193. | confirmed |

## 2. Environment variables

### 2a. Inventory

Backend = `backend/src/**`, `backend/prisma/**`, `backend/prisma.config.ts`. Validated = parsed by `backend/src/config/env.ts` (zod, fail-fast). Ex = present in `backend/.env.example` / `aranya-next/.env.example`. Chk = listed in `docs/operations/deployment-checklist.md`.

**Backend**

| Var | Validated at boot? | Prod default if unset | Ex | Chk | Note |
|---|---|---|---|---|---|
| NODE_ENV | enum, default `development` | `development` | yes (`development`) | yes | Unset ⇒ every prod guard below is skipped (see G-ENV-1) |
| PORT | yes | 4000 | yes | – | |
| API_HOST | `listenHost.ts` (IP literal) | all interfaces | yes (`127.0.0.1`) | yes | Checklist correctly warns not to copy to PaaS |
| DATABASE_URL | required | – (dev fallback only off-prod) | yes | yes | |
| DIRECT_URL | no (prisma.config + seeds) | falls back to DATABASE_URL | yes | yes | GH secret is named `DIRECT_DATABASE_URL`, mapped in deploy.yml |
| DATABASE_ADAPTER | enum, default `neon` | neon | yes | **no** | |
| JWT_ACCESS_SECRET | ≥32 in prod | none | yes | yes | |
| JWT_ACCESS_EXPIRY | default `15m` | 15m | **no** | no | undocumented, harmless |
| COOKIE_SECRET | ≥32 in prod | none | yes (placeholder 28 chars — fails prod check, good) | yes | |
| FRONTEND_URL | string, **default `http://localhost:3000`** | localhost | yes | yes | Not required in prod (G-ENV-3) |
| PAYMENTS_MODE | must be `live` in prod | stub | yes | yes | |
| ENABLE_DEV_ROUTES | must not be `true` in prod | off | yes | yes | |
| API_URL | required when live | – | yes | yes | |
| TRUST_PROXY / TRUST_CLOUDFLARE | yes | 1 / false | yes | yes | |
| STRIPE_SECRET_KEY / _PUBLISHABLE_KEY / _WEBHOOK_SECRET | required when live; **no live/test prefix check** | `sk_test_stub_unused` placeholder in `stripe.service.ts:6` | yes | yes | G-ENV-2 |
| PAYHERE_MERCHANT_ID / _SECRET / PAYHERE_MODE | required when live | – | yes (placeholders) | yes | |
| PENDING_ORDER_TTL_MINUTES | runtime | 60 | yes | yes | |
| CLOUDINARY_CLOUD_NAME / _API_KEY / _API_SECRET | **no** (`!` non-null assertion) | undefined | yes | yes | upload fails at runtime |
| RESEND_API_KEY | **no** in API (worker requires it) | `re_stub_unused_key` | yes | yes | G-ENV-4 |
| EMAIL_FROM / ADMIN_EMAIL / SUPPORT_EMAIL | no | fall back to EMAIL_FROM | yes | yes | |
| REVALIDATION_SECRET | **no** (worker requires it) | unset ⇒ no invalidation | yes (`your_revalidation_secret_here`) | yes | G-ENV-5 |
| TWO_FACTOR_ENCRYPTION_KEY | warn only (`index.ts:74`) | unset ⇒ 2FA unusable | yes | yes | |
| BFF_CLIENT_IP_SECRET / _REQUIRED / BFF_TRUSTED_PEERS | format checks; warn in prod if not required (`index.ts:63`) | off | yes | yes (backend side) | shared rate-limit bucket while off (known final-audit #5) |
| LKR_USD_RATE / LOW_STOCK_THRESHOLD | no | 300 / 10 | yes | yes | |
| SCHEDULED_JOBS_ENABLED | `true`/`false` only | **unset ⇒ jobs run** | yes | **no** | single-instance assumption (known #48) |
| DISTRIBUTED_JOBS_ENABLED / OUTBOX_ENABLED / OUTBOX_WORKER_ENABLED / OUTBOX_ENCRYPTION_KEYS / OUTBOX_ACTIVE_KEY / DASHBOARD_ROLLUPS_ENABLED / JOB_TIMEZONE | strict format checks | false / UTC | yes | **no** (only in RELEASE_RUNBOOK / PHASE_9 runbook) | |
| API_PERFORMANCE_METRICS_ENABLED / _SAMPLE_RATE | yes | off | yes | no | |
| SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD | seed only | password required in prod | yes | yes | |
| JWT_REFRESH_SECRET / JWT_REFRESH_EXPIRY | **unused** | – | no | no | still in the developer's local `backend/.env` and in `known-issues.md:141`; dead config |

**Storefront (`aranya-next`)** — there is **no env validation at all**; every var silently falls back.

| Var | Server/Client | Prod default if unset | Ex | Chk | Note |
|---|---|---|---|---|---|
| NEXT_PUBLIC_API_URL | used server-side (BFF route, `http.ts`, sitemap, middleware CSP origin) | `http://localhost:4000` | yes | yes | inlined at **build** time |
| BACKEND_URL | server (`public-cache.server.ts:6`, only if NEXT_PUBLIC_API_URL unset) | localhost | **no** | **no** | undocumented, effectively dead (NEXT_PUBLIC_API_URL always wins) |
| NEXT_PUBLIC_SITE_URL | build-time; canonical, OG, robots, sitemap | `http://localhost:3000` | yes | yes | G-ENV-6 |
| NEXT_PUBLIC_ENABLE_DEMO | client | off | yes | yes | no prod hard-guard (G-ENV-7) |
| NEXT_PUBLIC_LKR_USD_RATE / NEXT_PUBLIC_LOW_STOCK_THRESHOLD | client | 300 / 10 | yes | yes | not secret — OK |
| NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY | client, **dev-only hint** (`CheckoutClient.tsx:731`) | – | **no** | no | real key comes from the API per PaymentIntent; harmless but misleading |
| NEXT_PUBLIC_ASSETS_URL | – | – | yes | no | **documented but unused** anywhere in `src/` |
| REVALIDATION_SECRET | server | unset ⇒ 401 for all invalidations | yes (`change-me`) | yes | |
| MARKET_COOKIE_SECRET | server | unset ⇒ public reads uncached | yes | **no** | must equal backend COOKIE_SECRET |
| BFF_CLIENT_IP_SECRET | server | off | yes | partially | |
| PERFORMANCE_TELEMETRY_* / PUBLIC_READ_METRICS_* | server | off | yes | no (RELEASE_RUNBOOK) | optional |
| NODE_ENV, CI | runtime/test | – | – | – | |

No `NEXT_PUBLIC_*` var carries a secret — confirmed (the two comments in `.env.example` explicitly forbid prefixing the BFF/market secrets).

### 2b. Findings

| Severity | Location | Finding | Fix approach | Confidence |
|---|---|---|---|---|
| Medium | `backend/src/config/env.ts:21,31,147-152`; `backend/.env.example:3` | **G-ENV-1.** Every production guard keys on `NODE_ENV === 'production'`, and `NODE_ENV` defaults to `development`. A deploy that forgets `NODE_ENV` (or copies `.env.example`, which sets `NODE_ENV=development`) boots with: stub payments allowed (`POST /checkout/stub/complete` marks orders PAID for free), the public-repo dev JWT/cookie secrets substituted for any missing secret (`dev-only-insecure-jwt-secret…` is readable on GitHub ⇒ forgeable admin tokens), dev routes permitted, and — with explicit `development` — CORS reflecting **any** origin with credentials (`browserCors.ts:16`). Documented in the checklist, but nothing enforces it. | Add a second production signal that can't be forgotten: e.g. refuse to boot when `DATABASE_URL` points at a non-localhost host (or `RAILWAY_ENVIRONMENT`/`APP_ENV=production` is present) while `NODE_ENV !== 'production'`; or invert: require `ALLOW_INSECURE_DEV_DEFAULTS=true` for the fallbacks. Change `.env.example` comment to say "production MUST be `production`". | confirmed (code); likely (exploitability depends on operator error) |
| Medium | `backend/src/config/env.ts:64-71,105-121`; `backend/src/services/stripe.service.ts:6` | **G-ENV-2.** Live-mode validation checks only that Stripe keys are non-empty. A `sk_test_…`/`pk_test_…` pair with `PAYMENTS_MODE=live` and `PAYHERE_MODE=live` boots fine: international customers "pay" with test cards, orders are marked PAID by test-mode webhooks, and goods ship for no money. Mirror image of the PayHere sandbox issue already fixed. Conversely `sk_live_` with `PAYHERE_MODE=sandbox` (staging) is not flagged. | When `NODE_ENV=production && PAYHERE_MODE=live`, require `STRIPE_SECRET_KEY` to start `sk_live_`/`rk_live_`, `STRIPE_PUBLISHABLE_KEY` `pk_live_`, `STRIPE_WEBHOOK_SECRET` `whsec_`; reject live keys when `PAYHERE_MODE=sandbox`. Add an explicit `STRIPE_MODE` if staging needs test keys. | confirmed |
| Medium | `env.ts:50`; `auth.controller.ts:142`; `email.service.ts:125-288`; `payhere.service.ts:58`; `revalidate.ts:26` | **G-ENV-3.** `FRONTEND_URL` defaults to `http://localhost:3000` even in production. If unset, password-reset/verification/order emails link to localhost, PayHere `return_url`/`cancel_url` send paying customers to localhost, and revalidation calls hit localhost. The API boots green. | Make `FRONTEND_URL` required and `https://`-only in production (the outbox worker already enforces https — `outboxWorker.ts:20`; apply the same rule in `env.ts`). | confirmed |
| Medium | `backend/src/services/email.service.ts:14,47`; `env.ts` | **G-ENV-4.** `RESEND_API_KEY` is not required in production; the API constructs Resend with `re_stub_unused_key` and every transactional email (order confirmation, password reset, admin refund/dispute alerts) fails with only a log line. Same for Cloudinary (`cloudinary.service.ts:6` uses `!` on undefined). Launch-day misconfiguration would be invisible without error monitoring (known #46). | In production require `RESEND_API_KEY` (and `EMAIL_FROM` on the verified domain) and the three Cloudinary vars, or at minimum log a boot-time warning like the 2FA/BFF ones. | confirmed |
| Low | `backend/.env.example:133`, `aranya-next/.env.example:24`, `revalidate.ts`, `aranya-next/src/app/api/revalidate/route.ts:23` | **G-ENV-5.** `REVALIDATION_SECRET` has no minimum length / placeholder check on either side; examples ship `your_revalidation_secret_here` and `change-me`. If copied verbatim to prod (public repo) anyone can trigger cache purges on allow-listed paths (cache-busting load amplification against the API/DB). | Reject values < 32 chars or equal to the known placeholders in production on both apps. | confirmed |
| Low | `aranya-next/src/app/layout.tsx:9`, `robots.ts:4`, `sitemap.ts:13-14`, `(home)/page.tsx:45`, `api/[...path]/route.ts:14`, `lib/api/http.ts:15` | **G-ENV-6.** Storefront has no env validation: `NEXT_PUBLIC_SITE_URL`/`NEXT_PUBLIC_API_URL` silently fall back to localhost. Because `NEXT_PUBLIC_*` is inlined at build time, a build made without them ships canonical/OG/sitemap URLs pointing at `localhost:3000` (SEO damage, broken share cards) and a BFF that proxies to `localhost:4000`. | Add a tiny `env.server.ts` check invoked from `next.config.mjs` for `PHASE_PRODUCTION_BUILD` that fails the build when these are unset/localhost (unless `CI`). | confirmed |
| Low | `aranya-next/src/lib/demo.ts:6` | **G-ENV-7.** `NEXT_PUBLIC_ENABLE_DEMO=true` has no production hard-guard; per the file's own comment it hands a demo ADMIN UI session to anyone when the backend is unreachable. Backend still requires real auth, so impact is a fake console with demo data, but it is a one-variable footgun. | `DEMO_MODE = process.env.NEXT_PUBLIC_ENABLE_DEMO === "true" && process.env.NODE_ENV !== "production"` (or fail the production build if it is set). | confirmed |
| Low | `docs/operations/deployment-checklist.md` §2–3 | **G-ENV-8.** Checklist omits `MARKET_COOKIE_SECRET` (frontend; without it the shared public Data Cache is disabled ⇒ every public read hits the API), `DATABASE_ADAPTER`, `SCHEDULED_JOBS_ENABLED` and the Phase 9 `OUTBOX_*`/`DISTRIBUTED_JOBS_ENABLED` flags (only in RELEASE_RUNBOOK/PHASE_9 runbook). Documented-but-unused: `NEXT_PUBLIC_ASSETS_URL`; used-but-undocumented: `BACKEND_URL`, `JWT_ACCESS_EXPIRY`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`; dead: `JWT_REFRESH_*`. | Add the missing vars to the checklist, delete `NEXT_PUBLIC_ASSETS_URL` from the example, remove `BACKEND_URL` fallback or document it. | confirmed |

## 3. Secrets in git (working tree + full history)

Method: `git grep` over all 381 commits from `git rev-list --all` (lockfile excluded) for `sk_live_`, `rk_live_`, `pk_live_`, long `sk_test_`, long `whsec_`, `AKIA…`, `BEGIN … PRIVATE KEY`, Resend `re_…_…`, Neon `npg_…`, `ghp_…`, Slack tokens, `postgres(ql)://user:pass@host`, `cloudinary://`, and generic `(SECRET|API_KEY|PASSWORD|TOKEN|MERCHANT_ID)=<12+ chars>`; plus every file name ever added matching `.env*`, `*.pem`, `*.key`, `credentials`, `service-account`, `secrets.*`.

Result: **no committed secret found.** Every hit is a placeholder or fixture: `sk_test_your…`, `whse…_your_webhook_secret_here`, `re_y…our_key_here`, `TESTMERCHANT`, `test-…`/`ci-o…`/`fixt…`/`perf…`/`dev-…` test secrets, and Postgres URLs only to `localhost` (`aranya:aran…`, `dev:dev`, `fixture:fixt…`). The only env files ever committed are the three `.env.example` files. Live developer secrets exist on disk in the ignored `backend/.env` (real-looking Resend key `re_W…`, Neon URLs to `ep-noisy-fog-….ap-southeast-1.aws.neon.tech/neondb`, JWT secret `0b4f…`) and are correctly ignored (`backend/.gitignore:3`, `aranya-next/.gitignore:24`). **No rotation required from git.**

| Severity | Location | Finding | Fix approach | Confidence |
|---|---|---|---|---|
| Low | `.gitignore:9-12` | Root ignore covers only `.env`, `.env.local`, `.env.production`. `backend/.gitignore` adds `.env`; `aranya-next` adds `.env*.local`. Not covered anywhere: `.env.staging`, `.env.development`, `.env.test`, `backend/.env.local`-style variants outside aranya-next. With secret-scanning push protection off (§1) an accidental `git add backend/.env.staging` would publish prod-like secrets to a public repo. | Replace with `.env*` + `!.env.example` at the root. | confirmed |
| Low | `docs/testing/backend-test-execution-results.md:194,205,234-237` | The owner's personal Gmail address (`pawa…@gmail.com`, plus the base address in clear on line 194) is published in a public repo doc — spam/phishing target, and it ties the business to a personal inbox. | Replace with a role address or `<owner-alias>` before launch (history rewrite optional). | confirmed |
| Info | `backend/.env` (local, ignored) | The local dev environment points at a hosted Neon database (`neondb` on `ep-noisy-fog-…`). Nothing in the repo shows whether production uses a **separate** Neon project/branch; if prod = this DB, it already contains test orders, test users and seed admins created during testing. | Confirm production uses its own Neon branch/project with fresh credentials, and that the local Resend key is a dev-scoped key (or rotate before launch). | likely |

## 4. Dependencies (hygiene — `pnpm audit` results already logged elsewhere)

Verified OK: every backend runtime dependency is imported by non-test code (cloudinary, compression, cookie-parser, cors, helmet, jose, multer, node-cron, pg, ws, @neondatabase/serverless, @node-rs/bcrypt, cuid2, adapters, dotenv, zod, resend, stripe, express-rate-limit); storefront runtime deps all used (`isomorphic-dompurify` via `require` in `src/lib/sanitize.ts:21`). No devDependency is imported by runtime code and no type-only/tooling package sits in `dependencies`. Lockfile v9 is in sync with all manifests (`pnpm install --frozen-lockfile --lockfile-only` succeeded with no content change). Node pinned consistently: root `engines.node >=22 <23`, `.nvmrc` = 22, CI `node-version: 22`, `packageManager: pnpm@9.15.9` = CI pnpm. Duplicated majors in the lockfile are limited to tooling (eslint 8/10, minimatch 3/10, semver 6/7, debug 2/3/4) — none in runtime-critical packages (zod, react, next, prisma, typescript are single-version).

| Severity | Location | Finding | Fix approach | Confidence |
|---|---|---|---|---|
| Medium | `backend/prisma.config.ts:10`, `backend/package.json:47` (seed scripts), `backend/package.json` devDependencies `prisma`, `tsx` | Creating the production admin (`prisma db seed`, the documented launch step) and `prisma migrate deploy` both need **devDependencies** (`prisma` CLI, `tsx`). A production host that installs with `--prod` (Railway/Nixpacks can prune dev deps) cannot run them; the prisma seed hook is `npx tsx …`, which would silently download `tsx` from the registry at run time if absent. No compiled seed (`dist/…`) exists. | Either run seed/migrations only from CI/a one-off job with a full install (document it), or move `prisma` to `dependencies` and add a compiled `start:seed` (`node dist/prisma/seed.js`). Replace `npx tsx` with `tsx` so it never fetches from the network. | confirmed (dependency placement); likely (impact depends on host install mode) |
| Low | `backend/package.json` `@types/node ^20.19.43`, `aranya-next/package.json` `@types/node 20.19.43` vs `engines.node 22` | Type definitions target Node 20 while the runtime is pinned to Node 22 — Node 22-only APIs aren't type-checked and Node 20 typings may accept APIs whose behaviour changed. | Bump both to `@types/node@22` (Dependabot `ignore` currently blocks the major — lift it for this one). | confirmed |
| Low | `aranya-next/package.json` `eslint ^8.57.0`, script `"lint": "next lint"` | Storefront lint runs on ESLint 8 (EOL since Oct 2024) via `next lint`, which is deprecated in Next 15.5 and removed in Next 16; backend already on ESLint 10 (two majors in the workspace). | Migrate storefront to flat config + ESLint 9/10 and call `eslint .` directly before the next Next major. | confirmed |
| Low | `.github/dependabot.yml:10-12` | Comment says majors are ignored to protect "the Next 14 build", but the app is on Next 15.5.27 / React 19.3 — stale guidance that will mislead future upgrade decisions. | Update the comment. | confirmed |
| Info | `package.json` `engines.node ">=22.0.0 <23"` | Node 22 reaches end-of-life in April 2027 — about 4 months after launch. | Plan the Node 24 LTS move (engines, `.nvmrc`, CI, host image) for Q1 2027. | confirmed |

## 5. Public assets (`aranya-next/public/**`) and build exposure

Inventory: 540 tracked files, 101.2 MB (hero frames 80.1 MB across 384 `.webp`, images 20.4 MB, pinned fonts 0.6 MB). Types: 491 `.webp`, 44 `.woff2`, 3 font licence `.txt`, `fonts/pinned/manifest.json`, `image-slot.js`. **No single file exceeds 500 KB.** No source files, `.map` files, internal docs, `.env`, or data dumps under `public/`. `productionBrowserSourceMaps` is not set in `next.config.mjs` (defaults to `false`) — client source maps are not published. `public/media/` is generated at build and gitignored. `robots.ts` and `sitemap.ts` exist (disallow `/admin`, `/account`, `/api/`, `/checkout`). Media weight in git is the known #52 — not re-reported.

| Severity | Location | Finding | Fix approach | Confidence |
|---|---|---|---|---|
| Medium | `aranya-next/src/app/` (no `favicon.ico` / `icon.*` / `apple-icon.*`), `aranya-next/public/` (no `favicon.ico`, no `site.webmanifest`), `src/app/layout.tsx` metadata (no `icons`) | **No favicon, app icon, apple-touch icon or web manifest anywhere.** Every tab, bookmark, home-screen shortcut and Google result shows the generic browser icon, and `/favicon.ico` is requested (404) on every first visit. Visible brand gap on launch day. | Add `src/app/icon.png` (or `favicon.ico`), `apple-icon.png`, and optionally `manifest.ts` — file-convention only, no visual change to the UI. Needs brand artwork from the owner. | confirmed |
| Low | `aranya-next/src/app/layout.tsx:19-26` | `openGraph` has no `images` and `twitter.card` is `summary_large_image` with no image: links shared on WhatsApp/Facebook/X show no preview image. | Add `src/app/opengraph-image.(png|jpg)` (file convention) or `openGraph.images`; owner supplies artwork. | confirmed |
| Low | `aranya-next/public/image-slot.js` (31.9 KB); `src/components/primitives/ImageSlotEditor.tsx:9` | A design-tool authoring script ("omelette runtime", sidecar `.image-slots.state.json` writes) is publicly served. It is only loaded when `ImageSlot` gets `editor`, which no page sets — so it is dead in production but still downloadable and advertises internal tooling. | Remove from `public/` for production builds (or move behind a dev-only path). Ask the owner first — it is part of their design workflow. | confirmed |

## 6. Launch-readiness code/config findings (found while reading the ops docs)

| Severity | Location | Finding | Fix approach | Confidence |
|---|---|---|---|---|
| Medium | `backend/prisma/seed.ts:343-369` | **Seeded admin can get a public password.** The production guard is `NODE_ENV === 'production'`. Seeds are run from a workstation (nothing in CI/deploy seeds), and the developer's `backend/.env` has `NODE_ENV=development`. Pointing `DIRECT_URL` at prod and forgetting `SEED_ADMIN_PASSWORD` creates the prod admin with `dev-only-admin-change-me` — readable in this public repo. `upsert … update: {}` means re-running with the right password does **not** fix it. The same run also upserts the sample catalog (cinnamon / black pepper / Ceylon tea) and a sample blog post into production. | Require `SEED_ADMIN_PASSWORD` unconditionally whenever the DB host isn't localhost; split admin creation into its own script (`seed:admin`) that seeds no catalog data; let `update` reset the hash when an explicit password is passed. | confirmed (code); likely (operator path) |
| Medium | `backend/prisma/seed.ts:366`; `backend/src/routes/admin.routes.ts:64-67`; migrations | **No way to create the first SUPERADMIN.** The seed creates `role: 'ADMIN'`; no migration, script or doc promotes anyone. On a fresh production DB, user management (`/admin/users/*`) and the two-factor reset (`POST /admin/users/:id/reset-2fa`) — which the runbooks name as the recovery path — are unusable until someone runs SQL by hand. | Seed the owner as `SUPERADMIN` (or add `SEED_ADMIN_ROLE`), and document the one-line promotion SQL in `deployment-checklist.md`. | confirmed |
| Medium | `aranya-next/src` (no two-factor/TOTP field anywhere); `docs/operations/main-sync-runbook.md` §7.7 | The admin sign-in screen still has **no two-factor code field**, so admins must not enable 2FA (an enrolled admin is locked out). The admin console therefore launches protected by password only. | Owner decision: add the code field (wiring only, in the existing markup) before launch, or accept password-only admin auth for launch and record it. | confirmed |

## 7. Launch-day gap list (what is still not done)

Sources: DRP = `docs/operations/deploy-readiness-plan.md` (every item below is ⬜ there); DC = `docs/operations/deployment-checklist.md`; MSR = `docs/operations/main-sync-runbook.md`; RR = `docs/performance/RELEASE_RUNBOOK.md`; P8 = `docs/performance/PHASE_8_RELEASE_CHECKLIST.md`. "Verified" = I confirmed the state from the repo / GitHub API in this audit.

**Blockers — the platform does not exist yet**
1. **Hosting not chosen / not provisioned.** P8 "Provider / region / capacity — Pending; no hosting selected"; RR status line; known #55/#60. Docs describe two incompatible topologies (Railway PaaS in DC/MSR vs. single VPS + Caddy in RR/`docs/performance/deployment/Caddyfile.example`). Everything below depends on this.
2. **Production deploy pipeline broken.** Verified: last Deploy run (2026-10-05, `main` 5a3808f) failed at migrations; PR #187 unmerged; CI now red on the critical `proxy-addr` advisory (§1). DC §5 "verify a real deploy actually applies migrations" still open.
3. **Railway ordering** — "wait for GitHub checks" or pre-deploy `migrate deploy` not configured (DC §5, MSR §2.5). Also verify whether a Railway service is already connected and auto-deployed 5a3808f **without** its 9 migrations (MSR §4) — if so, the running API is on an unmigrated schema.
4. **Storefront deploy** has no pipeline at all (deploy.yml builds only the backend). Frontend + API must be deployed together (MSR §5.3) on the same parent domain (DC §3).

**Payments**
5. Stripe **live** keys (`sk_live_`/`pk_live_`/`whsec_`) not set; endpoint not registered; events `payment_intent.succeeded/.payment_failed/.canceled`, `charge.refunded`, `charge.dispute.created` not subscribed (DRP 1.1–1.2, DC §2, MSR §2.4). No code check that live keys are live (G-ENV-2).
6. PayHere **live merchant** (ID/secret, `PAYHERE_MODE=live`, notify URL reachable at `API_URL`) not set up (DRP 1.1–1.2, DC §2).
7. No end-to-end purchase has been done in any market/gateway combination, incl. decline, abandon, coupon, last-unit, gift box (DRP 1.3–1.11), nor one real-card purchase + refund on production (DRP 8.5, MSR §7.5).

**Email**
8. Resend domain verification + **SPF / DKIM / DMARC** DNS records (DRP 2.1), `EMAIL_FROM` on the verified domain (DRP 2.2), inbox-placement test on Gmail/Outlook/Yahoo (DRP 2.3), all transactional templates checked on prod domains (DRP 2.4–2.10).
9. Email failures are only `console.error` — make them visible (DRP 2.11; G-ENV-4).

**Domain / edge**
10. DNS + SSL: HTTPS with valid cert and HTTP→HTTPS redirect (DRP 7.10); Cloudflare proxying, WAF, bot fight, `/auth` + `/checkout` rate rules, Full (strict), origin lock, then `TRUST_CLOUDFLARE=true` / `TRUST_PROXY=2` (DC §4) — geo-detection silently defaults everyone to USD without it (DRP appendix #5).
11. HSTS ships with `preload; includeSubDomains` (`next.config.mjs:49`) — confirm every subdomain of the final domain is HTTPS before going live, and don't submit to the preload list until stable.
12. Per-visitor rate limiting needs the signed BFF client-IP rollout (`BFF_CLIENT_IP_SECRET` both apps + `BFF_CLIENT_IP_REQUIRED=true` + ingress); until then the whole site shares one sign-in/checkout bucket (DC §2, MSR §9, final audit #5).

**Data**
13. **Backups:** confirm Neon PITR retention (≥7 days) and take/record a restore point before the first migration (DC §1, DRP 7.13, MSR §2.1); restore rehearsal not done (P8 "Rollback", RR "Database release procedure").
14. Production DB must be a separate Neon project/branch from the developer's `ep-noisy-fog-…/neondb` (§3 Info) with fresh credentials; staging DB for rehearsal (RR).
15. Pre-migration data checks: case-duplicate emails query, then `FIXED_AMOUNT` coupons need a currency after migrating (DC §2, MSR §2.2/§4). The search-vector repair migration "remains unapplied" on any real DB (P8).
16. **Catalog/content seeding plan** — real products, prices in both currencies, shipping rates, stock (DRP 6.2–6.3); the only seed scripts insert sample products/blog (§6).

**Accounts / admin**
17. Admin account creation: run the seed with a real `SEED_ADMIN_PASSWORD` (DC §2, DRP 7.8) — beware the public default-password path (§6) — and promote the owner to **SUPERADMIN** by hand (no tooling, §6). 2FA unusable until the sign-in field exists (MSR §7.7).
18. `ADMIN_EMAIL` / `SUPPORT_EMAIL` must be monitored inboxes (DRP 7.9); `TWO_FACTOR_ENCRYPTION_KEY` generated and backed up (DC §2).

**Configuration**
19. Every backend/frontend env var set per DC §2–3 + MSR §3 (plus the gaps in G-ENV-8: `MARKET_COOKIE_SECRET`, scheduler/outbox flags); `NODE_ENV=production`, `NEXT_PUBLIC_ENABLE_DEMO` unset, `ENABLE_DEV_ROUTES` unset, `NEXT_PUBLIC_API_URL`/`NEXT_PUBLIC_SITE_URL` set **at build time** (DRP 7.1–7.7). Node 22 on build + runtime (MSR §2.6).
20. Exactly one scheduler owner (`SCHEDULED_JOBS_ENABLED` true on one instance only; single-instance #48) (RR, MSR §9).

**Observability & operations**
21. **Error tracking** (Sentry or equivalent) — none wired (DRP 8.3, DC §6, known #46).
22. **Uptime monitoring** on `/health` with phone alerting (DRP 8.2, DC §6); log drain with retention/alerting (DC §6).
23. Post-deploy smoke script (DRP 8.1) — none exists.
24. **Written rollback plan** + rehearsal: MSR §8 covers code rollback for the sync release only; DRP 8.4 and P8 "Rollback / compatible rollout — restore rehearsal … observed rollback duration" still open.

**Content / UX / legal**
25. Legal pages exist (`/privacy`, `/terms`, `/cookies`, `/shipping`, `/faq`) but have not been reviewed for a real Sri Lankan business (DRP 6.4); no placeholder/demo copy check yet (DRP 6.1); broken-link crawl (DRP 6.5); branded 404 check (DRP 6.6).
26. No favicon / app icons / OG image (§5) — OG preview check DRP 6.8 will fail.
27. Real-device checks: Android + iPhone purchase, small-screen checkout, admin on tablet, iOS Safari session/cart (DRP 3.7, 5.1–5.6); performance budgets under hosted/real-device conditions (P8 "Navigation / performance budgets — Open", DRP 4.5–4.8).

**Repository / GitHub**
28. Branch protection, `production` environment for secrets, secret scanning + push protection (§1) — 10 minutes of settings, worth doing before launch because the repo is public.
