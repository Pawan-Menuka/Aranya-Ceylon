# Deployment Checklist — Aranya Ceylon — 2026-09-03

A launch-day runbook. This does not replace `SECURITY.md` (infra-layer controls,
organized by provider) or `README.md` (env var reference) — it pulls the
actionable subset of both into an order-of-operations checklist, plus two bugs
found while compiling it.

Status legend: `pending` | `done` | `skipped (reason)`

## Bugs found and fixed while compiling this

| # | Finding | Fix | Status |
|---|---|---|---|
| 1 | `.github/workflows/deploy.yml` set the CI env var `DIRECT_DATABASE_URL`, but nothing in the codebase reads that name — `prisma.config.ts`, `prisma/seed.ts`, and `prisma/seed-catalog.ts` all read `DIRECT_URL`. So the `prisma migrate deploy` step in CI silently fell back to the pooled `DATABASE_URL` for migrations instead of the intended direct (non-pgbouncer) connection — the exact failure mode `DIRECT_URL` exists to avoid. | Renamed the env key in `deploy.yml` to `DIRECT_URL` (still sourced from the same `secrets.DIRECT_DATABASE_URL` GitHub secret, so no secret needs to be renamed/re-added). | done |
| 2 | `backend/.env.example` had `FRONTEND_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `RESEND_API_KEY` each defined **twice**, with different placeholder text in each copy (apparent merge/paste debris). Real risk: someone filling in Railway env vars from this file could copy the wrong occurrence, or not notice the file even has two. | Deduped to one canonical definition per variable. | done |

## Pre-launch checklist (infra/manual — cannot be done from here)

Grouped in the order you'd actually work through them.

### 1. Database (Neon)
- [ ] Confirm PITR (point-in-time-restore) backup retention is enabled, window acceptable (SECURITY.md recommends ≥7 days).
- [ ] `DATABASE_URL` = pooled connection string; `DIRECT_URL` = the non-pooled endpoint (no `-pooler` host) — required for `prisma migrate deploy` to run correctly (see bug #1 above).
- [ ] Run `prisma migrate deploy` against production once secrets are set; review `backend/prisma/migrations/**/migration.sql` for the hand-written raw-SQL ones first (README flags these explicitly — full-text search, CHECK constraints, index cleanup).
- [ ] **Turn off autosuspend (scale to zero) on the production compute** ([pre-production audit](../audits/pre-production-audit-2026-12.md) #64, owner decision 2026-12-20). After a few idle minutes Neon suspends the database; the first visitor afterwards waits ~5 s while it wakes, and storefront reads give up at 8 s (`aranya-next/src/lib/api/request-deadline.ts`), so a quiet spell ends in a timed-out page. Neon console → the production branch's compute → *Edit* → set suspend to *Never* (paid plans). Check: leave the site idle 15 minutes, then open `/shop` — it should load in about a second.
- [ ] **Host the API in Singapore (ap-southeast-1), next to the database** (audit #33, #63). Each database round trip is ~90–100 ms from Sri Lanka but ~1–2 ms within the region; pages that need several trips (product page, gifts, search) are 3–5× slower when the API runs anywhere else. On Railway: service → *Settings* → *Region* → Southeast Asia (Singapore).

### 2. Backend secrets (Railway or wherever it's hosted)
Set every variable from `backend/.env.example`. The app **fails to boot** if a required one is missing/invalid in production (`backend/src/config/env.ts`) — this is by design, not a bug to work around.
- [ ] `NODE_ENV=production`
- [ ] `JWT_ACCESS_SECRET`, `COOKIE_SECRET` — each ≥32 random chars (`openssl rand -hex 32`). A short/default value here is a forgeable-token / market-price-forgery hole, not just a lint warning.
- [ ] `ENABLE_DEV_ROUTES` unset or `false` — boot refuses to start if `true` in production, but don't rely on that; just don't set it.
- [ ] `PAYMENTS_MODE=live` — **only** once real Stripe + PayHere keys are in place below. Boot refuses `stub` mode in production (would let anyone mark orders PAID for free).
- [ ] `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET` — live-mode keys from the Stripe dashboard. All three are required when `PAYMENTS_MODE=live` (boot fails otherwise); without the publishable key the card form never loads and international checkout cannot be paid.
- [ ] `PAYHERE_MERCHANT_ID`, `PAYHERE_MERCHANT_SECRET`, `PAYHERE_MODE=live` — from the PayHere merchant portal. `PAYHERE_MODE` has no default in live mode: boot fails unless it is `live` or `sandbox`, so a forgotten value can no longer send real customers to the sandbox.
- [ ] **Stripe webhook events** — subscribe the endpoint to `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.canceled`, **`charge.refunded`** and **`charge.dispute.created`**. The last two put dashboard refunds and disputes on the order timeline and email `ADMIN_EMAIL`; without them they go unnoticed.
- [ ] **Account emails** — migration `20261003010000_normalise_user_emails` lower-cases stored emails, because sign-in now lower-cases what is typed. Accounts that differ only by case are left untouched and could not sign in until merged by hand; find them first with `SELECT lower(trim(email)), count(*) FROM "User" GROUP BY 1 HAVING count(*) > 1;`. Also set `SEED_ADMIN_EMAIL` in lower case.
- [ ] **Coupons** — after `prisma migrate deploy` (adds `Coupon.currency`), give every existing `FIXED_AMOUNT` coupon a currency (`LKR` or `USD`). A fixed coupon with no currency is refused; percentage coupons keep working with none.
- [ ] `API_URL` — the real public API origin (e.g. `https://api.aranyaceylon.com`). Required when `PAYMENTS_MODE=live`; it builds the PayHere `notify_url` — wrong/unset means PayHere webhooks go nowhere and orders never confirm.
- [ ] `FRONTEND_URL` — the real storefront origin(s), comma-separated if more than one. This is the CORS allow-list, not cosmetic.
- [ ] `TRUST_PROXY` / `TRUST_CLOUDFLARE` — see the Cloudflare section below; get this wrong and rate limiting + audit-log IPs key on a proxy's IP instead of the real client.
- [ ] **Client identity through the storefront BFF** — browsers never call this API directly; they go through the storefront's `/api/*` proxy, which strips `X-Forwarded-For` / `CF-Connecting-IP`. So `TRUST_PROXY` / `TRUST_CLOUDFLARE` alone do **not** give the API the shopper's IP: unless the BFF signs it (`BFF_CLIENT_IP_SECRET` on both apps, `BFF_CLIENT_IP_REQUIRED=true` here, and an ingress that sets `X-Aranya-Verified-Client-Ip` in front of Next — see [the release runbook](../performance/RELEASE_RUNBOOK.md) and [Phase 8 BFF identity](../performance/PHASE_8_BFF_IDENTITY.md)), **every visitor shares one rate-limit bucket** (10 sign-ins / 15 min, 20 checkouts / 15 min, 120 requests / min for the whole site). The API logs a warning at boot in production while this is not enforced. The same secret also moves the storefront server's own catalogue reads (every server-rendered page) out of that per-IP bucket into a dedicated 3000/min one; without it a busy minute turns catalogue pages into an error screen ([pre-production audit](../audits/pre-production-audit-2026-12.md) #50). Decide the hosting topology and close this before launch ([final audit](../audits/final-audit-report.md) #5).
- [ ] `PENDING_ORDER_TTL_MINUTES` — how long an unpaid order holds its stock (default 60). Lower releases abandoned checkouts sooner; too low risks cancelling a slow payer.
- [ ] `API_HOST` — **do not copy the `127.0.0.1` value from `.env.example` onto a PaaS**. It binds the API to loopback, which is right only when a reverse proxy on the same machine fronts it; on Railway/Render leave it unset.
- [ ] `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` — admin product-image upload silently fails without these, and journal/recipe cover uploads answer "The image service did not accept the upload" (not covered by the fail-fast boot check, since it's not security-critical — but it is functionally required for the admin console's image uploads to work at all). After setting them, upload one cover from the console once: dev runs with a dummy key, so real uploads were never exercised live (pre-production audit #52).
- [ ] `RESEND_API_KEY`, `EMAIL_FROM`, `ADMIN_EMAIL`, `SUPPORT_EMAIL` — low-stock alerts and contact/wholesale form notifications depend on these.
- [ ] `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` — set a real password before running the production seed; no insecure default ships when `NODE_ENV=production`.
- [ ] **Admin two-factor sign-in** — set `TWO_FACTOR_ENCRYPTION_KEY` (`openssl rand -base64 32`, canonical base64 of 32 bytes) before any admin turns two-factor on; back it up with the other secrets. Without it the API logs a warning at boot, admins cannot enrol, and an admin who already has two-factor on **cannot sign in** (it fails closed, with 503). The admin console's sign-in screen has to offer a code field before admins enrol: an enrolled admin signing in through a screen without one is told a code is required and cannot proceed. If that happens, or a device and its recovery codes are lost, a different SUPERADMIN can reset it with `POST /admin/users/:id/reset-2fa`.
- [ ] `REVALIDATION_SECRET` — same value here and in the frontend's env (below). Degrades gracefully if missing (ISR just falls back to its normal revalidate interval), so not launch-blocking, but worth setting.
- [ ] `LKR_USD_RATE` / `LOW_STOCK_THRESHOLD` — keep numerically equal to the frontend's `NEXT_PUBLIC_LKR_USD_RATE` / `NEXT_PUBLIC_LOW_STOCK_THRESHOLD` so admin figures agree between the two apps.

### 3. Frontend secrets (`aranya-next`, wherever it's hosted)
- [ ] `NEXT_PUBLIC_API_URL` → real API origin.
- [ ] `NEXT_PUBLIC_SITE_URL` → real storefront origin (canonical URLs, sitemap, OG tags).
- [ ] `NEXT_PUBLIC_ENABLE_DEMO` → unset or `false`. Leaving this `true` in production lets anyone into the admin console via the offline demo session when the backend is unreachable.
- [ ] `REVALIDATION_SECRET` → same value as the backend's.
- [ ] `NEXT_PUBLIC_LKR_USD_RATE` / `NEXT_PUBLIC_LOW_STOCK_THRESHOLD` → match backend values (see above).
- [ ] Deploy frontend + API on the **same parent domain** (e.g. `aranyaceylon.com` + `api.aranyaceylon.com`) — the refresh-token cookie is `sameSite=lax` and this is required for it to flow correctly (`aranya-next/README.md`).

### 4. Cloudflare (recommended front-door, per `SECURITY.md`)
- [ ] Proxy both the storefront and API hostnames (orange-cloud DNS).
- [ ] Enable the WAF Managed Ruleset (OWASP core) on both.
- [ ] Bot Fight Mode on; add a rate-limiting rule on `/auth/*` and `/checkout/*` as a network-layer backstop to the in-app limiters.
- [ ] SSL/TLS mode = "Full (strict)".
- [ ] Lock the origin to only accept Cloudflare traffic (so `CF-Connecting-IP` can't be spoofed by hitting the origin directly), then set `TRUST_CLOUDFLARE=true` and `TRUST_PROXY=2` in the backend env (Railway hop + Cloudflare hop). Skipping the origin-lock while setting `TRUST_CLOUDFLARE=true` is worse than not setting it — it lets a direct-to-origin request spoof any client IP.
- [ ] `TRUST_CLOUDFLARE=true` now also gates geo-detection (`backend/src/middleware/market.ts` — [deployment readiness plan](deploy-readiness-plan.md), #0.3): a Sri Lankan visitor's first, cookie-less request defaults to LOCAL/LKR instead of INTERNATIONAL/USD, read from Cloudflare's `CF-IPCountry` header. Without `TRUST_CLOUDFLARE=true` (or without Cloudflare proxying the API hostname), this silently falls back to the old INTERNATIONAL-always default — same origin-lock requirement as above. The frontend (`aranya-next/src/lib/market.ts`) does the same detection independently for first-paint currency/CTA colour and needs no flag (Cloudflare adds the header to any proxied request; that side is cosmetic-only, so it's unconditional).

### 5. CI/CD
- [x] `deploy.yml` env var name fixed (bug #1 above) — verify a real deploy actually applies migrations via the direct connection, not just that CI goes green.
- [ ] Confirm which branch triggers `deploy.yml` (`main`) is actually the one you intend to ship from — `Develop` is the active-work branch per [`.claude/CLAUDE.md`](../../.claude/CLAUDE.md); the current flow appears to be periodic `Develop → main` merge PRs to trigger deploys. If that's intentional, no action needed — just confirming it's a deliberate release gate, not an accident. `main` has been well behind `Develop`: sync it ([final audit](../audits/final-audit-report.md) #55) so the performance work and its migrations are what gets deployed.
- [x] `deploy.yml` now runs the whole CI workflow first (`ci` job calling `ci.yml`) and `prisma migrate deploy` only runs if it passes, so a red commit can no longer migrate production ([final audit](../audits/final-audit-report.md) #56).
- [ ] **Railway ordering** — Railway auto-deploys from `main` on its own, outside GitHub Actions, so the repository cannot make it wait. In the service's deploy settings turn on waiting for GitHub checks to pass, so new code never starts before CI is green. Migrations still run from the Actions job, in parallel with Railway's build; for strict ordering move `prisma migrate deploy` into Railway's pre-deploy command instead (and drop the Actions migration step).
- [x] `pnpm audit --audit-level=critical --prod` is enforced in CI: a critical advisory in a production dependency fails the build (an unreachable audit endpoint only warns). `--audit-level=high` stays report-only because several highs are transitive (Express 4 → `path-to-regexp` / `qs`, `isomorphic-dompurify` → jsdom → `undici`, Next's bundled `postcss`) — skim the CI log for new highs before launch ([final audit](../audits/final-audit-report.md) #57, #58).
- [x] CI fails when `schema.prisma` and the migrations disagree (`prisma migrate diff --exit-code` after `migrate deploy` in the integration job), so a future `migrate dev` cannot silently drop the search indexes or defaults the schema forgot ([pre-production audit](../audits/pre-production-audit-2026-12.md) #66).
- [ ] If `.next/cache` lives on a persistent volume, wipe `fetch-cache` on every storefront restart: Next 15 keeps its list of revalidated tags in memory only, so a restarted server would serve cache entries invalidated before the restart until they expire. Not needed on platforms where a restart starts from a clean image.

### 6. Monitoring
- [ ] Wire `/health` into an uptime monitor (Better Stack, UptimeRobot, etc.).
- [ ] Ship stdout logs to a log drain with alerting on error-rate spikes — currently `console.error`-only, no retention.
- [ ] Consider Sentry or similar before launch if budget allows — not currently wired anywhere (noted in [known issues](known-issues.md), still true).

### 7. Business details and legal copy
- [ ] **Real contact details** — fill in `aranya-next/src/lib/business.ts`: registered business name and address, customer phone, WhatsApp number, support hours and social profiles. Empty fields stay hidden, so until then the site shows only support@aranyaceylon.com and the contact form; the phone and WhatsApp buttons, the "Find us" section and the social links appear once filled in ([pre-production audit](../audits/pre-production-audit-2026-12.md) #58). Make sure support@aranyaceylon.com really receives mail.
- [ ] **Legal review** — the privacy policy and terms are still template copy; have them reviewed for Sri Lankan and buyer-country law before launch. The cookie policy now describes what the store actually sets: essential cookies and local storage only, no analytics, no banner. If analytics or marketing cookies are ever added, add a consent banner first and update that page (audit #57).
- [ ] **Marketing consent** — every account starts opted out (migration `20261220010000_marketing_opt_out_default` resets existing accounts too). Basket reminders go only to opted-in customers and carry a signed unsubscribe link (audit #61).

## What's already handled in code (verified, not re-litigated here)

Pulled from `SECURITY.md` + `backend/src/config/env.ts` — listed so this checklist doesn't duplicate work already done:
- Fail-fast env validation at boot (missing secrets, short JWT/cookie secrets, stub-mode-in-production, dev-routes-in-production, live-mode-without-keys) — `backend/src/config/env.ts`.
- Webhook signature verification (Stripe + PayHere, PayHere now constant-time as of the storefront audit), idempotent payment confirmation, atomic oversell-proof stock decrement.
- Rate limiting (global + auth/checkout/contact-specific), refresh-token rotation with reuse detection, IDOR-guarded order lookups, security headers (CSP/HSTS/etc. on both apps).
- Admin RBAC, immutable audit log.

## Not addressed here (deliberately out of scope for this pass)

- Horizontal scaling / leader election for cron jobs — only matters once running >1 backend instance; `index.ts` already has a comment flagging it for that point.
- Richer customer emails — the order-confirmation email is sent when a payment is confirmed, but it carries no line items or address, guests cannot look an order up, and there are no cancellation or refund emails ([final audit](../audits/final-audit-report.md) #45, a build-or-cut decision).
