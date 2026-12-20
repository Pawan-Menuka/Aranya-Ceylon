# Pre-production Audit — Aranya Ceylon — 2026-12-19

Status legend: `pending` | `in-progress` | `done` | `skipped (reason)` | `decision` (owner decision needed)

Audited: `Develop` content (worktree `kind-fermi-72c835`, identical tree to `origin/Develop` @ `5a3808f`).
Mode: **audit only — no source code changed.** Fixing starts only after owner sign-off, one wave at a time.

Session 1 produced findings #1–#24 and was cut off by the usage limit. Session 2 (same day) re-ran the seven code-slice
audits (A–G), finished the live walkthrough, added a performance pass, and merged everything below.

**Totals:** 0 Critical · 21 High · 78 Medium · 125 Low across the slice files, plus the 24 session-1 findings.
Waves 1–10 below hold every High and the Mediums that matter for launch; **all remaining Medium/Low rows live in the
detail files** and form Wave 11 (backlog). Severity is from the source file; wave order is by **launch risk**.

Detail files (`docs/audits/pre-production-2026-12/`): `slice-A-auth-security.md` (A1–A13) ·
`slice-B-money-path.md` (B1–B14) · `slice-C-catalog-admin-data.md` · `slice-D-storefront-logic.md` (D1–D17) ·
`slice-E-storefront-ui.md` (83 rows) · `slice-F-admin-contract.md` (F1–F31) · `slice-G-ci-deps-env-launch.md`
(33 rows + **§7 launch-day gap list**) · `walkthrough.md` (W1–W14, live + performance evidence).

## Tooling evidence

| Check | Result |
|---|---|
| `pnpm typecheck` | Pass (all workspaces) — needs `pnpm --filter @aranya/shared build` + `prisma generate` first on a fresh checkout |
| `pnpm lint` | Pass, 0 warnings (`next lint` deprecated) |
| `pnpm test:unit` (backend) | 667 / 667 pass |
| `pnpm perf:test` (storefront) | 233 / 233 pass |
| `pnpm audit --prod` | 47: 3 critical, 19 high, 19 moderate, 6 low |
| Storefront production build | Pass. Shared JS 103 kB; every route 103–149 kB First Load JS |
| Secrets in git (381 commits, all branches) | **None** — only `.env.example` files ever committed |
| Live walkthrough | Backend + storefront from this worktree on the dev Neon DB (owner-approved `migrate deploy` of 10 pending migrations), Stripe test mode, PayHere sandbox, fake `audit+N@example.com` accounts |

## Verdict

**Not ready for production yet.** The code base is solid in the places that are hardest to get right — no SQL
injection, price tampering, open redirect, SSRF or committed secret was found; webhook signatures, amount/currency
binding, stock/coupon reservation, refresh-token rotation, CSRF/CSP and admin route gating all held up under review.
What blocks launch is (1) two critical dependency advisories, (2) a deploy pipeline that has not successfully
migrated production and can ship code ahead of its schema, (3) a paid Stripe order that is never confirmed if the
webhook misses (reproduced live), (4) an admin API that returns password hashes, (5) an unproven LKR/PayHere path,
and (6) production guards that silently fall back to development behaviour if `NODE_ENV` is not set.

## Wave 1 — Release blockers (security, deploy, payment confirmation)

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 1 | Critical | `aranya-next/package.json` (next 15.5.27) | GHSA-2464-fhr4-w9xw: unauthenticated RCE in the Image Optimization API with SVG; plus Server Actions DoS. | Bump `next` ≥ 15.5.28; re-run build + browser smoke. | done (next + eslint-config-next 15.5.31; production build passes, shared JS unchanged at 103 kB) |
| 2 | Critical | `backend/package.json` (express 4.22.1 → proxy-addr 2.0.7) | IP spoofing via IPv4-mapped IPv6 — client IP feeds every rate limiter. **This advisory is also why CI is red on every PR** (G: `ci.yml:55-67` security-audit step), so nothing new can reach `main`'s migrate step. | Bump Express (or pnpm override `proxy-addr >=2.0.8`); confirm CI goes green. | done (express 4.22.3 + overrides proxy-addr ^2.0.8, cross-spawn@7 ^7.1.2; CI critical gate exit 0; trust proxy is a hop count — unaffected) |
| 25 | High | `.github/workflows/deploy.yml:43-53`; run 37314186907 | Last production deploy (2026-10-05, `main` 5a3808f) **failed at "Run database migrations"**; PR #187 unmerged. Production schema state is unknown. Live evidence: the dev DB was **10 migrations behind** and every login returned 500 (W1). | Owner: run `prisma migrate status` against prod; merge #187; re-run deploy; record result. | in-progress — owner (root cause found: all 3 latest deploys failed with Prisma **P1013 "scheme is not recognized"** — the `DATABASE_URL` and/or `DIRECT_DATABASE_URL` GitHub secret value is malformed, not the code. Steps: re-save both secrets as bare `postgresql://…` strings (no quotes/spaces/`psql` prefix); merge PR #187 (fail-fast check naming the bad secret); `prisma migrate status` on prod; re-run Deploy) |
| 26 | High | `.github/workflows/deploy.yml:7-53` | The CI "gate" is not a gate: Railway deploys on the push itself, so new code can go live when CI fails and **before** `migrate deploy` runs. The storefront is not deployed by any workflow. | Turn on Railway "wait for CI" (or deploy from the workflow), run migrations as a pre-deploy step, add branch protection (#83). | decision — owner (Railway dashboard, not repo: turn on "Wait for CI"; set pre-deploy command `pnpm --filter @aranya/backend exec prisma migrate deploy`, then drop the Actions migration step; branch protection is #83. No `railway.json` added — it would override service settings that cannot be seen from the repo) |
| 27 | High | `backend/src/controllers/admin/order.admin.controller.ts:162,183,215` | **`PATCH /admin/orders/:id` returns the customer's full `User` row — `passwordHash`, `twoFactorSecret`, recovery-code hashes.** `include:{user:true}` → `res.json({order})`, no global omit. GET routes verified clean (F29). | `include: { user: { select: { id, name, email } } }` (or Prisma `omit`); add a test that no response contains `passwordHash`. | done (shared `ORDER_RESPONSE_INCLUDE` selects id/name/email; 2 regression tests) |
| 28 | High | `backend/src/services/pending-order.service.ts:62`, `jobs/scheduler.ts:147` | **A paid Stripe order stays PENDING forever if the webhook misses — reproduced live** (Stripe PI `succeeded`, 3399 cents; order PENDING; no log). The sweep returns early for "settling" before the 24 h force rule, every 10 min, silently (B2/W4). | Sweep confirms a `succeeded` intent through the same checks as the webhook; log + alert on paid-but-pending > 15 min. | done (sweep confirms a `succeeded` intent via shared `settleSucceededStripeIntent` — same amount/currency/intent checks as the webhook; never cancels it; console.warn/error on every hit; 3 tests) |
| 29 | Medium→launch | `backend/src/config/env.ts:21,31,51,87,147-152`; `backend/.env.example:3`; `auth.controller.ts:97` | **Every production guard keys on `NODE_ENV`, which defaults to `development`.** A deploy without it boots with **stub payments (`/checkout/stub/complete` marks any order PAID for free)**, the dev JWT/cookie secrets that are in this public repo, CORS reflecting any origin, and **auto-verified sign-ups** (G-ENV-1, B14, walkthrough). | Fail closed: refuse to start unless `NODE_ENV` is set explicitly; key guards on an explicit `APP_ENV`; `.env.example` → `production` comments. | done (`NODE_ENV` required — unset/misspelled refuses to boot; dev secret fallbacks only for explicit development/test; `.env.example` documented; 5 tests. Correction: CORS (`browserCors`) and sign-up auto-verify already failed closed — both relax only on an exact `development` — so the real exposure was stub payments + dev secrets. Owner: confirm the prod host sets `NODE_ENV=production`) |
| 30 | Medium→launch | `backend/src/config/env.ts:64-71,105-121` | Live mode only checks that Stripe keys exist — `sk_test_`/`pk_test_` pass with `PAYMENTS_MODE=live`, so real orders could be marked PAID with test cards (G-ENV-2). | In production require `sk_live_`/`pk_live_` and `PAYHERE_MODE=live` when `PAYMENTS_MODE=live`. | done (production live mode refuses `sk_test_`/`pk_test_` and `PAYHERE_MODE=sandbox`; mismatched Stripe pair always refused; `rk_live_` accepted; staging opt-in `PAYMENTS_ALLOW_TEST_KEYS=true` warns at boot; 7 tests) |

**Wave 1 result (2026-12-19, branch `claude/wave1-release-blockers` off `Develop`, uncommitted):** 6 of 8 fixed in code; #25/#26 are owner actions (GitHub secrets, Railway dashboard).

**Wave 1 test gate: PASSED. All 8 checks ran; none skipped.**

| # | Check | Result |
|---|---|---|
| 1 | `pnpm test:unit` | ✅ 683/683, up from 667 (+16 new) |
| 2 | Storefront/BFF regression suite | ✅ 233/233 |
| 3 | `pnpm test:integration` (disposable local PostgreSQL 18.4, all migrations applied) | ✅ 20/20 |
| 4 | `pnpm test:e2e` (Playwright checkout) | ✅ 4/4 |
| 5 | `pnpm typecheck`, `pnpm lint` | ✅ clean |
| 6 | Production builds: shared, backend, storefront (Next 15.5.31) | ✅ all pass; storefront shared JS unchanged at 103 kB |
| 7 | `pnpm audit --audit-level=critical --prod` (CI gate) | ✅ exit 0. Prod audit is now 0 critical / 13 high, down from 3 / 19; the remaining highs are Wave 10 #3. |
| 8 | Live checks in the running app | ✅ see below |

Live checks:
- The real server refuses to boot with `NODE_ENV` unset.
- Local dev boots normally.
- A real `PATCH /admin/orders/:id` response carries `user {id,name,email}` only, with no secret fields.

**Wave 1 CI after pushing (PR #194): the Performance smoke job failed, and the failures were fixed in commit `2a0bfca`.**
- **Next 15.5.31 breaks the BFF's own gzip.** It drops `Content-Encoding` from route-handler responses but still sends the body. The BFF's gzip therefore reached browsers as gzip bytes labelled as plain JSON, and every public catalogue read failed to parse under `next start`. Reproduced on a local production build. The Dependabot runs on Develop had been failing the same way since 4 Dec.
  - Fix: the BFF relays plain bytes and keeps `Vary: Accept-Encoding` and the weak ETag. Encoding is left to Next and the edge (finding #90).
  - Tests updated: regression suite 233/233; the smoke now fails on any gzip body without its header.
- **The phase-eight smoke** imports backend middleware without `NODE_ENV`, which #29 now refuses. The script now sets the old implicit default.
- **Why the local gate missed it:** checks 1–8 never run a production build in a browser. The gate now has a 9th check: the PR's CI must be green.

## Wave 2 — Money and orders

> Owner sign-off (2026-12-19) for the UI-touching items (#4, #34, #35, #37): make the changes that are needed. Prefer no UI change; where one is unavoidable, reuse the existing markup and styles, and leave the screen neither less attractive nor harder to use. Work happens on branch `claude/wave2-money-orders`, stacked on Wave 1 (PR #194).

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 4 | High | `aranya-next/src/components/admin/AdminOrders.tsx:23-31` | Admin order view shows only city + country — no street, name, phone, postcode, gift wrap/note; guests shown as "Guest"; LKR orders converted to USD. **Confirmed live** ("Testville, US"). | Render full address + phone + gift details; amounts in the order's own currency. (Markup addition — sign-off.) | done (drawer 'Ship to' shows recipient, street, city/region/postcode, country and phone; a 'Gift' block shows wrap + note; guests are named from the delivery name; table, items and totals show the order's own currency (Rs for LKR) — dashboards still sum USD; the gift-wrap fee gets its own totals row instead of being folded into Subtotal; the items card no longer clips its totals in a long drawer. The phone is now saved on the order snapshot (new orders only; it was only ever sent to PayHere). Existing classes and text styles reused; verified live) |
| 31 | High | PayHere configuration | **PayHere sandbox rejects the payment ("Unauthorized payment request — merchant's error").** The LKR money path has never completed end to end. Hash formula verified (B), so the domain/secret pairing is the likely cause (W8). | Owner: authorise the dev domain in the PayHere sandbox portal; before launch generate the live secret for the production domain and complete one real LKR order incl. notify_url. | decision — owner (PayHere sandbox portal: authorise the dev domain; before launch, live secret for the production domain + one real LKR order) |
| 32 | High | `aranya-next/src/lib/market.ts:46-47` vs `backend/src/middleware/market.ts:36-39`; `CartContext.tsx:270` | **Storefront and API pick different markets for a cookie-less Sri Lankan visitor** in the documented prod config (Cloudflare + `MARKET_COOKIE_SECRET` + `TRUST_CLOUDFLARE`): page shows USD, API uses LKR, **every add-to-cart is rejected and silently rolled back** (D1). | One market resolver (storefront reads the same country header), and `CartContext` adopts the market the cart API returns. | done (one rule for a cookie-less visitor, shared by the page shell, the cached catalogue reads and the API: valid cookie wins, else LK + `TRUST_CLOUDFLARE=true` → local, else intl; an invalid cookie falls back the same way the API does. Also fixed the reverse mismatch: without the cookie secret the shell trusted `cf-ipcountry` unconditionally. 5 tests. The CartContext 'adopt the API market' safeguard was not needed once both sides use the same rule. Owner: set `TRUST_CLOUDFLARE` identically on storefront and API) |
| 33 | Medium | `backend/src/controllers/webhook.controller.ts:50` | Payment-confirmation transaction uses Prisma's 5 s default and ~40 sequential round trips for a gift-box order; with the API far from Singapore it times out on every retry and the paid order never confirms (B13). Measured: 1 DB round trip ≈ 90 ms from Sri Lanka (W13). | Host the API in ap-southeast-1; set an explicit `timeout`; batch the per-component lookups. | done (gift components resolved in 4 batched reads instead of 1 + 2 per box + 2 per component; explicit 20 s transaction timeout; 1 test. Owner: still host the API in ap-southeast-1, next to Neon) |
| 34 | Medium | `backend/src/controllers/admin/order.admin.controller.ts:244-260` | An order already refunded at Stripe (dashboard refund, or retry after the 24 h idempotency window) can't be reconciled — every Stripe error → 502, order stays PAID and can still be shipped (B1). | Treat `charge_already_refunded` as success and record the refund; add a "mark refunded" admin action. | done (Stripe `charge_already_refunded` now records the refund, restocks and audits it as 'already refunded' instead of a 502; any other Stripe error still leaves the order untouched; 2 tests. No new admin button needed — the existing Refund action now reconciles such orders) |
| 35 | Medium | `aranya-next/src/components/admin/AdminOrders.tsx` | Refund card shown on PENDING/SHIPPED/DELIVERED (backend refunds only PAID/PROCESSING); PENDING orders offer Paid/Processing/Shipped/Delivered/Fulfilled but can't be cancelled. **Confirmed live** on the stuck order — the admin has no working action (F3, F4). | Show only actions the API accepts per status; add "Cancel unpaid order". (Sign-off.) | done (status buttons clickable only for transitions the API accepts (mirrors `ADMIN_TRANSITIONS`); PENDING orders get a two-step 'Cancel order' (same pattern as Refund) instead of fulfilment buttons; the Refund card only shows for PAID/PROCESSING; a real cancel verified live) |
| 36 | Medium | `/checkout/success`; cart | After paying, **the basket still holds the paid items** until the webhook lands, next to "we're confirming your order" — one click from paying twice; success page shows the raw DB id, not `AC-XXXXXX` (W5, D5). | Lock/clear the client cart once `confirmPayment` succeeds; show the `AC-` number. | done (basket emptied the moment Stripe accepts the payment, and on the success page once per order (also the PayHere return) instead of only after the webhook; success and in-checkout confirmation show `AC-XXXXXX` via `formatOrderNumber`. Live check in the test gate) |
| 37 | Medium | `components/checkout/StripePaymentForm.tsx`, `CheckoutClient.tsx` | "Pay now" amount recomputed on every render, and the USD/LKR toggle stays live on the payment step (button can show Rs while Stripe charges USD); total stays discounted after a coupon is rejected (D2, D12, B7). | Take the amount from the PaymentIntent response; hide the market toggle during payment; refetch totals when `cart.promo` changes. | done (Pay button shows the PaymentIntent's own amount/currency, now returned by the API; the USD/LKR switch is hidden on the Stripe, stub and PayHere payment screens only; checkout refetches server totals when the promo changes and after a removal reaches the server (`couponRevision`); 1 API test) |
| 38 | Medium | `backend/src/services/stripe.service.ts` (PaymentIntent create) | `automatic_payment_methods` without `allow_redirects:'never'` and no `return_url` — any redirect-based method enabled in the Stripe Dashboard fails (D3, likely). | Set `allow_redirects:'never'` or pass `return_url`. | done (`allow_redirects: 'never'` on PaymentIntent creation — cards and wallets confirm in place; 1 test) |
| 39 | Medium | `backend/src/jobs/outboxWorker.ts:135-141` | With `OUTBOX_ENABLED=true`, failed emails leave no log and no `EMAIL_SEND_FAILED` audit row — a bad Resend key silently dead-letters every confirmation (B3). | Log + audit on failure; alert on dead-letter count. | done (worker logs every failure with our error code and row id only — never the recipient or provider text; a dead-lettered email writes an `EMAIL_SEND_FAILED` audit row; an audit-write failure cannot break the worker; 2 tests. Alerting = the error log line) |

**Wave 2 result (2026-12-19, branch `claude/wave2-money-orders`, stacked on Wave 1):** 8 of 9 fixed in code; #31 is an owner action (PayHere portal). Owner follow-ups: set `TRUST_CLOUDFLARE` the same on storefront and API (#32), and host the API in ap-southeast-1 (#33).

**Wave 2 test gate: PASSED. All 8 checks ran; none skipped.**

| # | Check | Result |
|---|---|---|
| 1 | `pnpm test:unit` | ✅ 690/690 (+7 new) |
| 2 | Storefront/BFF regression suite | ✅ 238/238 (+5 new) |
| 3 | `pnpm test:integration` (disposable local PostgreSQL 18.4, all migrations applied) | ✅ 20/20, including the real-database gift-box payment test that exercises the batched reads (#33) |
| 4 | `pnpm test:e2e` (Playwright checkout) | ✅ 4/4. The first run failed: the success-page test still expected the raw order id, which #36 replaced with `AC-XXXXXX`. The test now checks the `AC-` number and that the raw id is gone. |
| 5 | `pnpm typecheck`, `pnpm lint` | ✅ clean (re-run after the last admin-drawer fix) |
| 6 | Production builds: shared, backend, storefront | ✅ all pass (storefront rebuilt after the last admin-drawer fix) |
| 7 | `pnpm audit --audit-level=critical --prod` (CI gate) | ✅ exit 0 |
| 8 | Live checks in the running app | ✅ see below |

Live checks:
- **Admin, an LKR order (#4):** shows `Rs 2,150 / Rs 350 / Rs 2,500` in the table and drawer, and the full delivery address.
- **Admin, a paid order (#35):** only "Processing" is clickable. "Shipped" waits for a tracking number. The Refund card is shown.
- **A real Stripe test-mode checkout in USD**, with gift wrap, a gift note and a phone number:
  - The Pay button reads "Pay now — $24.99" from the PaymentIntent (#37).
  - The USD/LKR switch is absent on the payment screen (#37).
- **The same order in admin (#4):**
  - Delivery name, both street lines, `Testville, CA, 94105`, the country and the phone are shown.
  - The Gift block shows "Gift wrapped" and the note.
  - The totals read Subtotal $15.50, Gift wrapping $4.50, Shipping $4.99, Total $24.99.
- **Cancelling that unpaid order (#35):** "Cancel order", then "Confirm cancel", sent `PATCH` 200. The order became Cancelled, with no status or refund actions left.
- **Bugs the live check caught and fixed in this wave:**
  - The items card clipped its totals once the drawer grew past the screen height. It is a card with `overflow: hidden` inside a scrolling flex column; it now keeps its height (`flexShrink: 0`).
  - The gift-wrap fee had been folded into "Subtotal".
- **Wave 1 confirmed end to end on real data:** the old pending Stripe test order (`…a0ikmz`) had been paid, but its webhook never arrived. The pending-order sweep confirmed it as PAID and logged a warning instead of cancelling it.
- **Not live-tested, with the reason:**
  - The paid Stripe success page: no local Stripe webhook listener. The `AC-` number and basket clearing are covered by the e2e test.
  - The PayHere screen: the sandbox is blocked by #31.
  - The Cloudflare market rule (#32): no Cloudflare header locally. It is covered by 5 regression tests.

New findings from the Wave 2 test gate (Low; added to the backlog, not fixed in this wave):

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 87 | Low | `aranya-next/src/components/checkout/CheckoutClient.tsx` (totals effect) | Right after sign-in the checkout summary flashes "Subtotal Rs 0" for about a second. The first `/cart/totals` request races the basket load, and the second request corrects it. Pre-existing. | Skip the totals request until the cart bootstrap has finished. | pending |
| 88 | Low | `aranya-next/src/components/CartContext.tsx` | Gift wrap and the gift note live only in memory: a page reload or a typed `/checkout` URL drops them silently, while the items persist. Pre-existing. | Persist them with the basket in `localStorage`. | pending |
| 89 | Low | checkout market switch | Switching USD ↔ LKR at checkout empties the basket without a word, because baskets are per market. Probably intended; it needs a message. | Owner: confirm intended; if so, show "your basket is kept per currency". | pending |
| 90 | Medium | `aranya-next/src/lib/api/public-compression.server.ts` | After the Wave 1 CI fix, public catalogue JSON leaves the origin uncompressed (about 25 kB instead of about 4 kB for 60 products). Next 15.5.31 no longer lets a route handler set `Content-Encoding`, and Next does not compress route-handler output itself. | Owner: confirm the production host or Cloudflare compresses `application/json` (check a live `/api/products` response for `content-encoding`). If it doesn't, turn on edge compression. | pending |

## Wave 3 — Sign-in, accounts and admin access

> Owner decisions (2026-12-19):
> - **#41:** add the sign-in code step and one small "Account security" admin screen to turn 2FA on and off. It shows the setup key, the otpauth link and the recovery codes; no new libraries; existing styles reused.
> - **#42:** a promote-by-email script that makes an existing verified account SUPERADMIN. No password on the command line or in env; audited; run once per superadmin (ideally two).
>
> Work happens on branch `claude/wave3-auth-admin`, off `Develop` after #195 was merged.

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 40 | High | `components/AuthContext.tsx:106`; `components/account/AccountClient.tsx:15` | **Sign-in errors are never shown on `/account`** — `signIn` sets global `loading`, the gate unmounts and remounts blank: wrong password, unverified, 2FA-required, 429 and 500 all look like "nothing happened". Reproduced live (W2). | Local `submitting` state in the gate; keep the gate mounted. No visual change. | done: the account gate stays mounted during sign-in (`AccountClient.tsx`), so its error now shows; verified live |
| 41 | High | `aranya-next/src/components/admin/AdminGate.tsx:14,66-73` | **Console sign-in has no 2FA code field** (confirmed live) — any admin who enrols is locked out; enrol/disable/reset have no screens (F1, F2). | Add the code step on `TWO_FACTOR_REQUIRED`; add setup/disable screens. (Sign-off.) | done: the console sign-in asks for a 6-digit or recovery code on `TWO_FACTOR_REQUIRED` and keeps its state (`AdminGate.tsx`, `AdminApp.tsx`); new Account → Security screen to turn 2FA on/off (`AdminSecurity.tsx`); full cycle verified live |
| 42 | Medium | `backend/prisma/seed.ts:359-368`; `admin.routes.ts:64-69` | **No way to create the first SUPERADMIN** — user management and 2FA reset unreachable at launch without hand SQL (A8, C, G). | Owner decision: seed/CLI command that creates SUPERADMIN(s) — ideally two. | done: `promote-superadmin` script (`backend/src/scripts/promote-superadmin.ts`). **Owner action before launch:** register, then run it for two people (see the Wave 3 result below) |
| 43 | Medium | `backend/src/controllers/two-factor.controller.ts`; user admin controller | 2FA setup/enable need no password; role change / suspend / reset-2FA need no step-up — one stolen 15-min token can enrol the attacker's authenticator or promote their own account (A1, A2). | Require password (+ code when enabled) on these routes. | done: `requireStepUp` (password, plus a code when 2FA is on) on 2FA setup and on role change, suspend, unsuspend and reset-2FA; verified live |
| 44 | Medium | `backend/src/middleware/rateLimit.ts` (`loginLimiter`) | Password and TOTP guessing limited per IP only — no per-account lockout or delay (A3). | Per-email counter with exponential delay. | done: per-account brake (5 free failures, then 30 s doubling to 15 min) on sign-in, step-up and 2FA disable (`services/account-throttle.ts`); verified live |
| 45 | Medium | `backend/prisma/seed.ts:343-369`; `seed-catalog.ts`, `seed-gifts.ts`, `seed-recipes.ts` | Seeding prod from a dev machine creates the admin with the **public** password `dev-only-admin-change-me` (re-running can't fix it); seed scripts re-activate archived products, reset gift stock to 999, add demo products with ORGANIC/FAIR_TRADE claims. (Dev DB admin password verified **not** default.) | Guard seeds on the target DB (explicit `--allow-prod` + confirm); never default a password. | done: every seed refuses a non-local database unless `SEED_CONFIRM_HOST` names it (`prisma/seed-guard.ts`); the default admin password is only used for a local database |
| 46 | High | `aranya-next/src/components/admin/AdminProducts.tsx:58-62` | **DRAFT products show as Active + Visible, and the next save publishes them**; gift-set backing products `gift-<slug>` appear as editable products, so one edit puts a gift box in the catalogue (F7, F22 — code verified). | Map DRAFT → Draft, `visible = status === 'ACTIVE'`; hide `gift-*` backing products from the list. | done: DRAFT shows as Draft and stays a draft on save; `gift-*` backing products are excluded from both admin product lists; verified live |
| 47 | Medium | `SignedOutGate.tsx:104`, admin `makeError` | Validation errors show only "Validation failed" — the API's per-field messages (e.g. the 4 password rules) are dropped, on register and every admin form (W3, F16). | Surface `errors[].message`. | done: `makeError` shows the API's per-field messages; verified live on register |

**Wave 3 result (2026-12-19, branch `claude/wave3-auth-admin`, off `Develop`):** all 8 findings fixed in code.

Owner actions before launch:
- **#42, create the SUPERADMINs.** Each person registers on the site and verifies their email. Then, on the API host, run once per person (two people, so one can always reset the other's 2FA):
  - `node dist/scripts/promote-superadmin.js you@example.com`
  - Locally: `pnpm --filter @aranya/backend promote-superadmin you@example.com`
  - It asks you to type the email again (`--yes` skips this), ends that account's sessions, and writes a `USER_ROLE_CHANGE` audit row. No password is passed.
- **#41, turn on 2FA.** Each admin then opens Security in the console and turns on two-step verification. This needs `TWO_FACTOR_ENCRYPTION_KEY` (32 random bytes, base64) set on the API host; without it the screen reports that 2FA is unavailable.
- **#45, seeding a remote database.** Seeds now refuse any non-local database. To seed one on purpose, set `SEED_CONFIRM_HOST=<that host>`. Seeding the admin there also needs `SEED_ADMIN_PASSWORD`.

Design notes:
- **The lockout (#44) lives in memory**, like the existing per-IP limiters. That is correct for one API instance. Running several instances would need a shared store for both (backlog).
- **The step-up (#43) takes the password in the request body.** It is removed from the body before the controller runs, so it can't reach logs or audit diffs.

**Wave 3 test gate: PASSED. All 9 checks ran; none skipped.** Check 9: PR #197 CI 4/4 green (including Performance smoke); merged into `Develop` as a9c000d.

| # | Check | Result |
|---|---|---|
| 1 | `pnpm test:unit` | ✅ 701/701 (+11 new: step-up, account throttle, login lockout, promote script) |
| 2 | Storefront/BFF regression suite | ✅ 240/240 (+2 new: field-level API errors) |
| 3 | `pnpm test:integration` (disposable local PostgreSQL 18.4, all migrations applied) | ✅ 20/20 |
| 4 | `pnpm test:e2e` (Playwright checkout) | ✅ 4/4 |
| 5 | `pnpm typecheck`, `pnpm lint` | ✅ clean. The backend typecheck caught a step-up bug on its first run: recovery codes were not selected, so they could never have matched. Fixed before the gate. |
| 6 | Production builds: shared, backend, storefront | ✅ all pass; the backend build ships `dist/scripts/promote-superadmin.js` |
| 7 | `pnpm audit --audit-level=critical --prod` (CI gate) | ✅ exit 0 (no dependency changes in this wave) |
| 8 | Live checks in the running app | ✅ see below |

Live checks, on a backend given a throwaway `TWO_FACTOR_ENCRYPTION_KEY` for the test only:
- **#42 promote script, run against the dev database:**
  - A mismatched confirmation was refused with nothing changed.
  - `--yes` promoted a freshly registered test account and wrote the audit row.
  - A second run was a no-op.
  - An unknown email was refused.
- **#43 step-up, through the API:**
  - `POST /auth/2fa/setup`: with no password, 400 `STEP_UP_REQUIRED`; with a wrong one, 401; with the right one, 200.
  - `PATCH /admin/users/:id/role`: with no password, 400. With the right password and an unknown user, 404, which shows the step-up passed and the controller ran.
- **#44 lockout, on a made-up email:** five 401s, then 429 `ACCOUNT_THROTTLED` with `Retry-After`. This was on a fresh backend, before the per-IP limit.
- **#41, the full 2FA cycle in the console:**
  - Security screen: Off → "Turn on" → a wrong password showed an inline error → the right password showed the setup key and the "Open in authenticator app" link.
  - The current code turned 2FA on and showed 10 recovery codes once.
  - After signing out, sign-in asked for the code. A wrong code said "That code is not valid", not "Invalid email or password", and the gate kept its state.
  - The right code entered the console.
  - 2FA was then turned off with the password and a lower-cased recovery code.
- **#46 products:**
  - No `gift-*` rows in either admin product list (API and UI, 15 products).
  - A product switched to DRAFT for the test showed the Draft pill. It was then restored to ARCHIVED.
- **#40:** a failed sign-in on `/account` now shows its message, and the typed email and password stay.
- **#47:** registering with `abcdefgh` lists the three broken password rules instead of "Validation failed".
- **Cleanup:** the test 2FA was turned off, and the temporary launch entry with the throwaway key was removed. The test accounts `audit+2fa@example.com` (SUPERADMIN) and `audit+1@example.com` stay until the end-of-audit cleanup.


## Wave 4 — Customer-facing breakage (things that look broken or fake)

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 48 | High | `components/Navbar.tsx:96-170`; `app/globals.css` | **No mobile navigation**: at 375 px the header runs to x=904 — **Cart, Account and search are unreachable on phones** (confirmed live, W12). | Mobile menu — needs owner design sign-off. | done — ☰ menu below 860 px opens a panel with search + Shop/Categories/Blog/About; desktop unchanged. Live: 375 px page width 375 (was 904) |
| 49 | High | `lib/account-data.ts:332`; `AccountDashboard.tsx:171`; `AccountTracking.tsx:228` | Every open order shows **"Arriving undefined"**; cancelled/refunded orders read as live tracking; unpaid PENDING orders show as "Processing / payment received" (E, D6 — code verified). | Real ETA or omit the phrase; correct status mapping. | done — real status lines ("Delivered 6 Dec 2026", "Awaiting payment", "On its way"), finished orders never live-tracked, PENDING shown as awaiting payment |
| 50 | High | `aranya-next/src/lib/api/read-failure.ts:4-6` | **A 429 (or any 4xx except 404) on a server read renders the demo catalogue** — fake prices/ratings, unbuyable. All server reads share one 120/min limiter bucket, so traffic can trigger it (D11 + E — code verified). | Re-throw every non-404 failure in production; exempt the storefront server from the global limiter (signed identity). | done — storefront server reads carry an HMAC token (shared BFF_CLIENT_IP_SECRET) and get their own 3000/min bucket; any non-404 read failure reaches the retry screen; gifts/recipes demo fallbacks gated on DEMO_MODE. Owner: set the secret on both apps (deployment checklist) |
| 51 | High | `app/(storefront)/products/[slug]/page.tsx:70-112`; `lib/pd-content.ts` | **The product's real description is never shown** — story, meta description and JSON-LD come from a hard-coded table for 6 spices; others get a generic template with invented flavour bars. | Render `product.description`; keep `pd-content` only as fallback. | done — products without hand-written copy tell their own description (story, meta description, JSON-LD) instead of the generic template, with no invented flavour scores or grading claims. The 6 curated spices keep their hand-written story (corrected after Performance smoke phase 7 caught the first version replacing it with the one-line catalogue blurb) |
| 52 | High | `components/primitives/ImageSlot.tsx:37-50`; Blog/Recipe schema | **"Drop the … photo" authoring placeholders show to customers** for any journal post or recipe created in the console (no image field) (E, F19). | Add image fields + upload; neutral fallback image. | done — customers no longer see "Drop …" prompts (plain tinted block). Owner approved cover uploads (2026-12-20): `Blog`/`Recipe` gain `imageUrl` + `imagePublicId` (migration `20261220000000_blog_recipe_cover_images`); `POST/DELETE /admin/{blogs,recipes}/:id/image` (JPEG/PNG/WebP ≤5 MB, magic-byte checked, Cloudinary 2000 px, replaced/removed/deleted-record files cleaned up, storage refusal → 502 with a plain message); the editors' "Cover image" block uploads, previews, replaces and removes; journal and recipe cards, heroes, related, search, og:image and JSON-LD use the upload, else the curated slot photo. `imagePublicId` never leaves the API |
| 53 | Medium | `components/recipes/RecipesClient.tsx`; `components/marketing/GiftsClient.tsx` | `/recipes` and `/gifts` **crash when their list is empty**. | Empty states. | done — both pages render with empty lists (regression test reproduces the old crash) |
| 54 | Medium | `AccountDashboard.tsx:430-481`; `lib/api/request-deadline.ts:16` | Account page: failed wishlist shows **demo items** (with a hard-coded 4.8 rating, LKR with "$"); failed orders show **"0 orders"** with no error. Live: first reads after idle took > 8 s → 504 twice (W6, D9, D10, E). | Error + retry states; never show demo data outside demo mode. | done — failed orders/wishlist show "Couldn't load … Try again" and "—" tiles; demo items only in demo mode; wishlist cards use real photo, rating and price |
| 55 | Medium | `components/account/*` reorder | "Reorder" puts wrong prices in the cart (2.3× for 250 g, 0.6× for 50 g, stale /148 FX); other-market lines silently dropped (D7). | Re-resolve variants from the API. | done — Reorder re-reads products for today's variant and price in the current store; unavailable lines named in a notice; order lines keep the real pack size and charged currency (no /148) |
| 56 | Medium | `backend/src/services/product.service.ts:146-151`; `Editorial.tsx:135` | `GET /products/:slug` exposes reviewers' **full names and user ids** (and order ids); PDP shows the full name — goes live with the first approved review (C). | Use the "Amara W." projection used by `/reviews`. | done — product read selects only public review fields; reviewer shown as "Amara W."; no user/order ids |

New findings from Wave 4 (Low; added to the backlog, not fixed in this wave):

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 91 | Low | `aranya-next/src/app/sitemap.ts` (`recipeEntries`, `journalEntries`) | When the recipe or blog list read fails or is empty, the production sitemap falls back to the **demo** recipe and article slugs, so search engines are sent to URLs that 404. | Gate the fallback on `DEMO_MODE` like the pages (#50); omit the section otherwise. | pending |
| 92 | Low | `aranya-next/src/lib/pd-content.ts` (generic `pairings` / `uses`) | Products without curated copy still get the same generic "Ways to use it" pairings (Rice, Coconut, Black tea…) whatever the spice. Harmless advice, but not product-specific. | Add pairings/uses fields to the product editor, or hide the section when there is no curated copy. Owner call. | pending |
| 93 | High | `backend/src/middleware/bffClientIdentity.ts:84` | **Signed BFF identity rejects requests stamped even 1 ms "in the future"** (`timestamp > currentTime`, no tolerance). The storefront and API are separate processes/hosts: measured on this machine, a sibling Node process's `Date.now()` is ahead of the receiver's in 46% of samples (up to 1 ms) even after transit, so correctly signed requests — sign-in included — intermittently get 403. Found as the Wave 6 Phase 8 smoke flake. Once `BFF_CLIENT_IP_SECRET` is set in production, any clock skew between the storefront and API hosts makes this frequent. | Accept a small future skew (e.g. ≤ 5 s) alongside the 30 s max age; keep the unit test for far-future stamps; re-run Phase 8 in sequence. | done (2026-12-20, owner: "Fix #93 here"; PR after #200 merged: stamps up to 5 s ahead are accepted, > 5 s ahead and > 30 s old still rejected; unit tests 77/77 incl. +1 ms / +5 s accepted and +5.001 s rejected. Gate: unit 748/748, regression 274/274, typecheck/lint/backend build clean; full smoke `run.mjs` + phases 1–9 pass, and phases 7→8 back to back pass 3/3, where they failed 2/2 before) |

**Wave 4 test gate** (#48–#56):

1. Unit: `pnpm test:unit` 707/707 (6 new: storefront read token and bucket, review projection).
2. Regression: 255/255 (15 new: order status and lines, product content, read failures, token parity with the API, empty recipes/gifts render — this one reproduces the old crash on the pre-fix code).
3. Integration: 20/20 on a disposable local PostgreSQL 18.
4. e2e: 4/4.
5. `pnpm typecheck` and `pnpm lint`: clean.
6. Builds: shared, backend and storefront all succeed.
7. `pnpm audit --audit-level=critical --prod`: exit 0 (30 known: 5 low, 12 moderate, 13 high; none critical — unchanged).
8. Live checks (dev DB, throwaway customer `audit+w4@example.com` with one test order):
   - #48: at 375 px the page is 375 px wide; menu panel, its search and links work; desktop unchanged.
   - #49: a delivered order reads "Delivered 20 Dec 2026" with "View order"; no live-tracking card for it.
   - #50: on an API started with a test secret, a token-bearing catalogue read gets `RateLimit-Policy: 3000;w=60`; plain, wrong-token and `/orders` requests stay on 120/min; after a visitor IP hit 429 the storefront still got 200.
   - #51: Kandyan Garam Masala's meta description, JSON-LD and story are its own description; no flavour bars or invented specs (lone details column centred); Whole Cloves keeps both columns with its real story.
   - #52: the console-created blog post renders with no "Drop …" text.
   - #54: with orders and wishlist reads forced to 429, the page shows "—" / "Couldn't load" and "Try again" (no demo items); retry recovers. Wishlist card shows the real photo, rating and price.
   - #55: Reorder of a 2 × 50 g Whole Cloves + Mace Blades (archived) order put 50 g × 2 at today's $6.75 in the basket and named Mace Blades as unavailable; order lines show 50 g and the charged USD prices.
   - #56: the live query selects only id, rating, title, body, date and the reviewer's name; the dev DB has no approved reviews, so the "Amara W." output is covered by the unit test.
   - Not live: #53 needs an empty catalogue; covered by the render regression test.
9. CI: Performance smoke failed on both Wave 4 pushes (the local gate runs the vitest regression suite, not the browser phases). Three causes, fixed in the follow-up commit:
   - phase 2 clicked the desktop "Shop" link at 390 px, where it now lives in the #48 menu panel → the check opens the menu first (test only);
   - phase 3 required the empty slot to show "Missing photography" → now requires no authoring caption, the #52 contract (test only);
   - phase 7 found **a real regression**: #51 replaced the curated two-paragraph stories of the hand-written spices with the one-sentence catalogue description → curated copy wins again, the description fills in for every uncurated product; regression test corrected.
   All nine browser phases pass locally against the fixture build (`run.mjs --smoke`, then phases 1–9). CI result: 4/4 green on `6988635` (incl. Performance smoke); PR #198 merged into Develop as `db2ae6d`.

**#52 cover uploads, added to Wave 4 on owner approval** (same gate re-run after the change):

1. Unit: 725/725 (18 new: cover upload/replace/remove/rollback/502, the 5 MB/type/field wrapper on a real multipart stream, public reads omit the storage id, delete discards the cover).
2. Regression: 259/259 (4 new: journal/recipe mapping and every photo slot wired).
3. Integration: 20/20 on a disposable PostgreSQL 18 with the new migration applied.
4. e2e: 4/4. 5. typecheck and lint clean. 6. Builds all succeed. 7. Audit unchanged (no new dependencies).
8. Live (dev DB, migration applied with the owner's standing approval; throwaway SUPERADMIN `audit+w5@example.com`, promoted with `promote-superadmin`):
   - New post/recipe: cover block shows "Save first to add a cover photo." with Upload disabled.
   - Saved post: Upload sends the file; the dev `.env` holds a dummy Cloudinary key, so storage refused it and the editor showed "The image service did not accept the upload…" (502; log has only the status code). **Real Cloudinary uploads therefore remain unverified live** — covered by unit tests; check once with production keys.
   - With a cover set on the record (Cloudinary demo `sample.jpg`): admin preview with Remove/Replace; `/journal` featured card, article hero, `/search` result, `/recipes` card and recipe hero all show it; og:image and JSON-LD `image` set; no storage id in the HTML. Posts/recipes without one keep their curated photo or plain block.
   - Remove asks for confirmation, clears the cover and returns the block to "Upload"; storage cleanup failure (dummy key) is logged without the id and does not block it. Deleting the test recipe tried to discard its cover the same way. Test post and recipe deleted.

## Wave 5 — Honesty, legal and business content (mostly owner decisions)

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 5 | High | `BuyBox.tsx:88,128,187`; `lib/cart.ts:182-186` | "Whole quills / Freshly ground" choice is silently dropped — customer picks ground, receives whole. | Remove the selector or model grind end to end. | done — Cut selector removed; the basket line records the product's own form (Whole/Ground from its name/category) |
| 6 | High | `components/home/Heritage.tsx:66` | Newsletter signup is fake ("check your inbox", nothing sent). | Hide or wire to a real endpoint. | done — homepage signup hidden until an email-list service is chosen (component kept in `Heritage.tsx`); the account "Harvest List" switch is the real consent flag |
| 7 | High | `SignedOutGate.tsx:126-129`; `legal-content.tsx:32,52` | "Harvest Club" loyalty points promised (incl. privacy policy); no backend. | Remove claims or build. | done — sign-in page benefit is now "Saved spices"; Harvest Club gone from the privacy policy and the account meta description |
| 8 | Medium | `gifts/page.tsx:11`; `GiftsClient.tsx:132`; `cart.service.ts:24` | "Complimentary gift wrap" vs $4.50 / Rs 400 charged. | Align copy or pricing. | done — "Gift wrapping available" / "Optional gift wrapping"; the $4.50 / Rs 400 charge stays |
| 10 | Medium | Footer, badges, buy box | Unverified claims: "Organic — EU & USDA", "GI Certified", "Ships in 24 hours", "Tracked & insured", "256-bit SSL". | Owner confirms each; remove untrue ones. | done — footer, buy box, About, FAQ, Shipping, Wholesale, order tracking and admin label: no GI, Organic EU & USDA or "tracked & insured" claims; "Ships in 24 hours" and SSL kept (owner-confirmed / true); product certification row was already data-driven (BUG-20) |
| 57 | High | `components/legal/legal-content.tsx` | **Legal pages are unreviewed template copy** ("review with counsel before publishing"): cookie policy promises a banner and preferences link that don't exist, lists cookies the site doesn't set; **no legal entity name or address**. | Counsel review; owner supplies entity details. | partly done — cookie policy rewritten to what the store sets (essential cookies + local storage, Stripe/PayHere, no analytics, no banner); passwords described as hashed; privacy shows the operator once `lib/business.ts` has it. **Owner actions:** legal entity details; legal review of privacy/terms (deployment checklist §7) |
| 58 | High | `ContactClient.tsx`, `SupportCommon.tsx`, `ShippingClient.tsx`, `WholesaleClient.tsx` | Contact details look like placeholders and disagree ("+94 81 249 0000" as phone and WhatsApp on 4 pages; "No. 24, Spice Garden Road"; mailboxes that may not exist). | Owner supplies real details; one shared constant. | partly done — all contact details come from `lib/business.ts`; placeholder phone, WhatsApp, street address, extra mailboxes, "Find us" section and dead `#` social links (contact page + footer) hidden until filled in; only support@ shown. **Owner action:** fill in `lib/business.ts` (checklist §7) |
| 59 | Medium | `GiftsClient.tsx:86-93`; `lib/gifts-data.ts` | Gift "Save X%" strike-through price computed from the static demo catalogue (reference-pricing compliance risk). | Compute from live component prices or remove. | done — "bought separately" = each item's live variant at the set's jar size in the shopper's market; no saving shown if any item has no live price |
| 60 | Medium | `WholesaleClient.tsx:309-312`; `wholesale.controller.ts:26-48` | Wholesale form's only checkbox is required **and signs applicants up for marketing**; success screen claims "We've emailed a copy" (nothing sent). | Separate optional consent; fix copy or send the copy. | done — marketing box optional and sent to the trade inbox as "Marketing updates: yes/no"; "We've emailed a copy" replaced by "We'll reply to …" |
| 61 | Low→legal | `schema.prisma:118` | Oct #25 still open, **confirmed live**: new accounts get `newsletterOptIn: true` with no checkbox shown; abandoned-cart mail ignores it, no unsubscribe link. | Default `false`, honour flag, add unsubscribe. | done — default `false`; migration resets every existing account to opted out; reminders only to opted-in users (checked when queued and again at send time) with a signed one-click unsubscribe link + `List-Unsubscribe` header |

**Wave 5 test gate** (#5–#8, #10, #57–#61):

1. Unit: `pnpm test:unit` 737/737 (12 new: unsubscribe tokens and route, reminders skip opted-out users when queued and at send time, unsubscribe link and header in the reminder, headers through the outbox transport).
2. Regression: 270/270 (11 new in `honest-claims.test.ts`: each removed claim/control stays removed, live gift savings maths).
3. Integration: 20/20 on a disposable PostgreSQL 18; the new migration applied and the column default reads `false`. The leased reminder job's changed SQL, run against that database with one opted-in and one opted-out stale cart, queued only the opted-in one.
4. e2e: 4/4. 5. typecheck and lint clean. 6. Builds all succeed. 7. Audit unchanged (30: 0 critical; no new dependencies).
8. Live (dev DB, migration applied with the owner's standing approval):
   - Home has no newsletter block; footer strip shows Ships in 24 hours / Secure Checkout / Worldwide Shipping; footer social links hidden.
   - Product page: no Cut row; trust rows "Ships in 24 hours · Worldwide delivery" and "Secure checkout · Paid through Stripe"; basket line "100g · Whole".
   - Gifts: "Gift wrapping available"; USD and LKR "bought separately" totals match an independent recomputation from the live API ($32.19 / Rs 4,782 etc.); the two sets containing Mace Blades (no live 50 g price) show no saving.
   - Contact: cards Send a message / Email us / Find an answer; only support@aranyaceylon.com; no "Find us", socials or `#` links. FAQ, Shipping and support CTAs offer "Email us" in place of WhatsApp. Cookie policy: two rows, Stripe/PayHere, no banner, dated December 2026.
   - Wholesale: submitted with the marketing box unticked → "Application received … We'll reply to …".
   - Unsubscribe through the BFF: a tampered link → `/account?unsubscribed=0`, flag unchanged; the signed link → `/account?unsubscribed=1`, flag off; signed in, the page opens Profile showing "You're unsubscribed". The signed-out notice was checked in code only (the test browser session was not signed out).
9. Performance smoke run locally before pushing: `run.mjs --smoke` and browser phases 1–9 all pass. CI result: see the PR.

## Wave 6 — Performance

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 62 | High | `components/home/HomeHero.tsx`, `HeroCanvas`; `public/media/*/hero/` | **Homepage hero = 192 frames: 53.8 MB desktop / 28.8 MB mobile.** Measured (prod build): load 2.2 MB / 1.5 MB, then **one scroll through the hero downloads 23 MB desktop / 21 MB real network on mobile**. Reduced-motion and Save-Data are handled, but default visitors pay full cost (W11). | Owner decision (visual): fewer/lighter frames (~400 KB → 60–80 KB each), a short video instead of stills, or poster-only on small screens / slow connections. | done (owner 2026-12-20: lighter frames. Same 192 frames and motion, re-encoded 1600×900 / 960×540 WebP q60: desktop 53→26 MB, mobile 29→12 MB, so one scroll ≈ 11 MB desktop / 9 MB phone; slow-2g/2g connections keep the still poster like Save-Data (not "3g": Chrome reports it for any RTT ≥ 270 ms, and this machine's ordinary broadband flipped between 3g and 4g during the live check, so it would have hidden the animation for many local visitors). `hero-weight.test.ts` fixes the budget) |
| 63 | Medium | Hosting; `product.service.ts`, gift/search services | One DB round trip ≈ 90 ms from here; `/products` ≈ 380 ms, PDP ≈ 330 ms, `/gifts` ≈ 300 ms (3–4 sequential queries). Acceptable only with the API in ap-southeast-1 next to Neon (W13; same root as #33). | Host API in Singapore; `Promise.all` independent queries. | done (product page: relations read side by side through the unique slug, 7 sequential trips → 2, median 395 → 185 ms on dev with identical output for all 42 product×market cases; /gifts reads gift sets and backing products together, 3 → 2 trips; catalogue and search were already parallel. Owner: host the API in ap-southeast-1 — deployment checklist §1) |
| 64 | Medium | Neon compute; `lib/api/request-deadline.ts:16` | Cold start: first reads after idle > 8 s (504), then 4.8 s, then 0.45 s; `create-intent` ~10 s (W6, likely Neon autosuspend). | Disable autosuspend on the prod compute (or keep-warm ping); measure from the chosen region. | done (owner action: turn off Neon autosuspend on the production compute — deployment checklist §1, with a 15-minute idle check) |
| 65 | Medium | `backend/src/controllers/search*`; unused `pg_trgm` index | **Search has no typo tolerance** — cinamon / cardamon / tumeric / peper → 0 results (W14). | Trigram fallback ("Did you mean …") when FTS returns nothing. | done (an empty first page is retried once with misspelt words swapped for the closest live catalogue word via pg_trgm, similarity ≥ 0.4; shows “N results for “cinnamon” · you searched “cinamon””, and load-more pages the corrected query. cinamon/cardamon/tumeric/peper/nutmg verified on dev; prefixes, real words and nonsense untouched; market- and status-scoped; unit + real-PG tests) |
| 66 | Medium | `backend/prisma/schema.prisma` vs migrations | `Product_searchVector_idx` and the trigram index aren't declared in the schema — the next `prisma migrate dev` drops search again (as Oct PERF-01); CI has no drift check (C). | Declare via `@@index(..., type: Gin)` / `Unsupported`; add `migrate diff --exit-code` to CI. | done (schema declares `Product_searchVector_idx` and `Product_name_trgm_idx`, plus two more drifts found by the diff: Recipe `[]` defaults and the Outbox UTC default text; migrated DB ↔ schema diff is now empty, and CI runs `prisma migrate diff --exit-code` after `migrate deploy`; an integration test checks both indexes exist) |

**Wave 6 test gate (2026-12-20)** — all on branch `claude/wave6-performance`:
1. `pnpm test:unit`: 746/746 (new: product page round trips, gifts parallel read, search correction).
2. Regression suite (`scripts/performance`): 274/274 (new `hero-weight.test.ts`: 192 frames per variant, 1600×900 / 960×540, < 30 MB / < 15 MB).
3. `pnpm test:integration` on a disposable PostgreSQL 16: 24/24 (new `search-correction.integration.test.ts` — real pg_trgm corrections, market/status scoping, both search indexes present). `prisma migrate diff --from-config-datasource --to-schema … --exit-code` returns 0 after `migrate deploy`, and 2 when an index is removed from the schema.
4. `pnpm test:e2e`: 4/4.
5. `pnpm typecheck` and `pnpm lint`: clean.
6. Builds: shared, backend and storefront OK (build-time `fetch failed` lines are the expected no-API refusals).
7. `pnpm audit --audit-level=critical --prod`: 0 critical (30 total: 5 low, 12 moderate, 13 high — unchanged).
8. Live on the dev database (audit preview servers):
   - Product page: old and new `getProductBySlug` return identical JSON for all 42 product × market cases (incl. a missing slug); median 395 → 185 ms with a 106 ms round trip. The page renders with "Add to Cart — Rs 2,150" and only LKR variants for Sri Lanka.
   - `/gifts`: all five sets keep their backing product and variants.
   - Search on the dev catalogue: cinamon → cinnamon (4), cardamon → cardamom (2), tumeric → turmeric (1), peper / black peper → pepper, nutmg → nutmeg; cinn, pepper, curry, chai and xyzzy unchanged. In the browser: "1 result for “turmeric” · you searched “tumeric”" (typed, client path) and the server-rendered `?q=cinamon`.
   - Hero: frames come from the new `/media/2f56bca8954fd135/hero/` generation at 1600×900, averaging 109 KB (was ~250 KB); the animation and look are unchanged. The first live check showed this machine's ordinary broadband reported as Chrome "3g" (RTT ≥ 270 ms) and the hero stayed on its poster, so the slow-connection rule was narrowed to slow-2g/2g before shipping.
9. Performance smoke run locally (`run.mjs --smoke` + browser phases 1–9) on the final code: `run.mjs` and phases 1–7 and 9 pass. Phase 8's "Signed BFF identity" check fails intermittently (2 of 2 full sequences and 1 of 2 runs of 7→8; 4 of 4 runs alone pass) with a 403: a pre-existing bug, new finding #93 — not caused by this wave. PR CI 4/4 green; merged as c628b6c. #93 was then fixed in its own PR; the full smoke sequence, phase 8 included, passes on top of it. Phase 2's visibility check was updated: throttling now reads as 2g (poster), so it pins a 4g connection and polls for in-flight frames on a fresh range; a new "Static poster respects slow-connection" check covers the rule. CI result: see the PR.

What is fine: route JS bundles 103–149 kB; storefront TTFB 6–25 ms on the production server (caching works); desktop
LCP 1.1 s, CLS 0.000; featured/bestsellers/categories served from cache in 2 ms. **Run PageSpeed/Lighthouse on the real
domain at launch** — mobile paint metrics could not be captured here.

## Wave 7 — Checkout and sign-in usability / accessibility

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 11 | Medium | `CheckoutClient.tsx` | Validation shows one error at a time, far from the field; no focus move, `aria-invalid` or live region. | Validate all; inline messages; focus first invalid; `role="alert"`. | pending |
| 12 | Medium | Checkout, sign-in, register, contact | No `autocomplete` / `name` attributes — autofill and password managers don't work. | Add attributes (no visual change). | pending |
| 13 | Medium | `SignedOutGate.tsx`, `CheckoutClient.tsx`, `Heritage.tsx`, `Navbar.tsx` | Labels not associated with inputs (password's name is "••••••••"; search/newsletter unlabelled). | `htmlFor`/`id` or `aria-label`. | pending |
| 14 | Medium | `CartDrawer.tsx:141-144` | Gift-wrap "checkbox" is a clickable `<span>`. | Real checkbox, same look. | pending |
| 15 | Low | `CheckoutClient.tsx:756` | "terms & privacy policy" not linked. | Link them. | pending |
| 67 | Medium | `CheckoutClient.tsx` | Returning from PayHere (Back / "Go Back") **wipes every checkout field**; each attempt creates another PENDING order (W9). | Persist form to `sessionStorage`; reuse the open order for the same cart. | pending |
| 68 | Low | LKR checkout District | District defaults to "Colombo" whatever city is typed (W10). | "Select district" + required. | decision |
| 69 | Medium | `components/cart/SignInModal.tsx:72-89` | Header Account modal has no "Forgot password?" (E). | Add the link to the existing flow. | pending |
| 70 | Medium | `CartDrawer.tsx:168`; promo logic | Every rejected code says "That code isn't valid. Try CEYLON10." — a code that may not exist; backend's reason discarded; hard-coded 10% estimate (E, D13). | Show the API's message; drop the suggestion. | pending |

## Wave 8 — Catalogue, navigation and SEO

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 9 | Medium | `components/home/Sections.tsx:74-78` | Homepage categories hard-coded with fake counts and non-existent categories. | Drive from `/categories`. | pending |
| 16 | Medium | `Stars.tsx` usage | Every product shows "0.0 (0)"; counts include PENDING/REJECTED reviews ("0.0 (5)" possible). | Hide until approved reviews exist; count approved only. | pending |
| 17 | Medium | `Footer.tsx`, `ContactClient.tsx:217-219` | Social icons and "Get directions" → `#`; category links unfiltered; "Track Order" guest-unusable. | Real URLs or remove. | pending |
| 18 | Medium | `app/layout.tsx`, `SiteChrome.tsx` | No `<main>`, no skip link; homepage has no `<h1>`. | Add (no visual change). | pending |
| 19 | Low | header buttons, inputs | `outline: none` with no replacement. | `:focus-visible` style. | pending |
| 20 | Medium | `Navbar.tsx:121-124` | Top-strip market switcher is not operable (E upgrades #20). | Real button/select. | pending |
| 71 | Medium | `components/cards/Cards.tsx`; `BuyBox.tsx:87` | Cards never show sold-out ("Add to Cart" always enabled); PDP defaults to 100 g even when there is no 100 g variant; card wishlist heart is local-only. | Drive from variant stock/availability. | pending |
| 72 | Medium | `BuyBox.tsx:18-29`; `lib/spice-data.ts:75-80`; `CategoriesClient.tsx:16-23` | Breadcrumb hard-coded "Whole Spices" for every product; badge text derived falsely; `/categories` renders a hard-coded list of three. | Use real category data. | pending |
| 73 | Medium | `Editorial.tsx:172` | "Write a review" button does nothing (API exists). | Wire or hide. | pending |
| 74 | Medium | `Footer.tsx:84-85`; `CartContext.tsx:235-247` | One tap on the footer USD/LKR pill empties the basket without warning. | Confirm before switching when the basket isn't empty. | pending |
| 75 | Medium | `products/[slug]/page.tsx:86-107` | Product JSON-LD incomplete/misleading for rich results (price/availability/brand). | Build from live variant data. | pending |
| 21 | Low | PDP ≤ 1024 px | Add to Cart ~2 screens below gallery. | Owner decision (layout). | decision |
| 22 | Low | `HomeHero.tsx` | `next/image fill` inside a sticky parent (console warning). | Relative wrapper. | pending |

## Wave 9 — Admin console

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 76 | Medium | `AdminProducts.tsx` tabs | "Ground & Powders" tab never matches (category is "Ground") (F8). | Match on category slug. | pending |
| 77 | Medium | `AdminProducts.tsx` | Existing product images never shown; delete/reorder APIs have no UI (F9). | Gallery with delete/reorder. (Sign-off.) | pending |
| 78 | Medium | `AdminBlog.tsx` | Editing a post replaces all tags with the first one; author picker / "Feature this post" / cover image save nothing; if the body fails to load the editor shows empty and saving overwrites the article (F13, F14, F15). | Send full tags; remove or wire dead fields; block save when body failed to load. | pending |
| 79 | Medium | `AdminRecipes.tsx`, `AdminGifts.tsx` | Save errors shown behind the open editor; no "saving" state, so a double click creates duplicates (F18, F20). | Inline error; disable while saving. | pending |
| 80 | Medium | admin dashboard | When dashboard data fails/loads, a real admin sees **made-up demo numbers** with no error (F23; same class as Oct BUG-20). | Skeleton + error/retry. | pending |
| 81 | Low | auth / 2FA controllers | Failed admin sign-ins, failed 2FA, recovery-code use, 2FA setup and password resets not in the audit log (A10). | Audit them. | pending |

## Wave 10 — Repository, CI and configuration hygiene

| # | Severity | File:line | Finding | Fix approach | Status |
|---|---|---|---|---|---|
| 3 | High | lockfile | Other prod advisories (body-parser, path-to-regexp, multer, ws, dompurify, undici, zod 3 → needs major). | One dependency PR + overrides; decide zod 4 separately. | pending |
| 82 | Medium | GitHub settings | **Public repo** with no branch protection on `main`/`Develop`; secret scanning, push protection and Dependabot security updates off; prod DB secrets are repo-wide, not environment-scoped. | Owner: enable all four (free). | decision |
| 83 | Medium | `env.ts:50`; `email.service.ts` | `FRONTEND_URL` falls back to localhost in production (email links, PayHere return URLs); `RESEND_API_KEY`/Cloudinary not required at boot (G-ENV-3/4). | Require in production. | pending |
| 84 | Medium | `backend/package.json`, `prisma.config.ts` | Seeding and migrations need devDependencies (`prisma`, `tsx`); seed hook uses `npx tsx`. | Move to dependencies or a release image step. | pending |
| 85 | Medium | `aranya-next/src/app`, `public/` | No favicon, app icon or web manifest. | Add (owner supplies artwork). | decision |
| 86 | Medium | `aranya-next/playwright.config.ts`, `e2e/` | The only browser test runs against `next dev` with a mocked backend. | One e2e against built app + real API (test Stripe). | pending |
| 23 | Low | `aranya-next/package.json` | `next lint` deprecated. | ESLint CLI. | pending |
| 24 | Low | engines / `.nvmrc` | Node `>=22 <23` required; this machine runs 24. | Install 22 or widen after testing. | pending |

## Wave 11 — Backlog (remaining Medium + all Low)

Everything not listed above stays in the slice files with its own ID (A4–A7, A9, A11–A13; B4–B12; C lows; D4, D8,
D10, D13–D17; ~60 E rows; F5–F6, F10–F12, F17, F21, F24–F28, F30–F31; G lows). Work them slice by slice after Waves
1–10, owner choosing order.

## Launch-day checklist (outside the code)

See `slice-G-ci-deps-env-launch.md` §7 (28 items with sources). The critical ones: choose and provision hosting (API
in ap-southeast-1); separate production Neon project with PITR + a rehearsed restore; Stripe live keys + webhook
endpoint with all 5 events; PayHere live merchant + domain secret (#31); Resend domain SPF/DKIM/DMARC; DNS/SSL/
Cloudflare origin lock + `TRUST_CLOUDFLARE`; error tracking + uptime monitoring; post-deploy smoke script; written
rollback plan; SUPERADMIN creation (#42); legal review (#57); one real purchase per market on real devices.

## Housekeeping from this audit (undo when done)

- Dev DB: test accounts `audit+1@example.com` (**promoted to SUPERADMIN — demote or delete**) and `audit+2@example.com`;
  test orders `cmxtuj146000bj8txn5a0ikmz` (Stripe test, paid at Stripe, PENDING locally) and one PayHere PENDING order.
- Dev DB: 10 migrations applied 2026-12-19 (owner-approved) — permanent, intended.
- Main checkout `.claude/launch.json`: temporary `audit-backend`, `audit-frontend`, `audit-frontend-prod` entries —
  remove when the audit ends.
- Worktree `aranya-next/.next` now holds a production build (harmless; `next dev` rebuilds).

## Known still-open items from the October report (not repeated above)

#5 BFF identity enforcement, #16, #17, #38 viewCount, #45 customer comms, #46 error monitoring, #48 single-instance,
#52 media in git, #55/#60 deploy docs + hosting decision, #64, #65 e2e coverage; deploy secret `DIRECT_DATABASE_URL`
malformed (the cause of #25's failed run).
