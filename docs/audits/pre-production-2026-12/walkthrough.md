# Live walkthrough + performance — 2026-12-19 (session 2)
Status: complete

Setup: backend + storefront from worktree `kind-fermi-72c835` (Develop @ 5a3808f), dev Neon DB (owner-approved
`migrate deploy` of 10 pending migrations first), Stripe test keys, PayHere sandbox, fake emails `audit+N@example.com`.

## Findings

| # | Severity | Where | Finding (observed live) | Fix approach | Sign-off? |
|---|---|---|---|---|---|
| W1 | High | env / deploy | Dev DB was **10 migrations behind** Develop (incl. Oct perf + 2FA). Every login → 500 (P2022 missing `User` column). Nothing applies migrations to this DB; production state unknown (see slice G: last prod deploy failed at migrate step). | Run `prisma migrate status` against prod before launch; deploy must run `migrate deploy` before new code serves traffic. | no |
| W2 | High | `components/AuthContext.tsx:106` + `components/account/AccountClient.tsx:15` | **Sign-in errors are never shown on /account.** `signIn` sets global `loading=true` → AccountClient unmounts `SignedOutGate` → on failure it remounts with fresh state: error text and typed email lost, form silently clears. Wrong password, unverified email, 2FA-required, 429 and 500 all look like "nothing happened". | Don't toggle the global `loading` for an explicit sign-in (use a local `submitting` state in the gate), or keep the gate mounted while loading. No visual change. | no |

| W3 | Medium | `components/account/SignedOutGate.tsx:104` (+ `lib/api` error mapping) | **Register shows only "Validation failed"** for a weak password. The API returns per-rule messages (`errors[]`: 8+ chars, uppercase, number, symbol) but the UI shows the top-level `error` only, and the form never states the password rules up front. Customers can't tell what to fix. (Same root as slice F16 for admin forms.) | Surface `errors[].message` (first or all); optionally a one-line hint under the password field (copy — sign-off). | partly |
| W4 | High (confirms B2) | Stripe webhook path | **Paid order stuck PENDING — reproduced live.** Test order `cmxtuj146000bj8txn5a0ikmz`: Stripe PI `pi_3UoE8v…` = `succeeded`, 3399 USD cents received; our order = `PENDING` (webhook can't reach localhost — Stripe CLI not logged in). Exactly the launch-day failure if the prod webhook is misregistered. Re-checked at +12 min: still PENDING, no log line. Code confirms it never self-heals: `pending-order.service.ts:62` returns `false` for `succeeded` ("settling") **before** the 24 h `force` check, silently, every sweep. | Fix B2 (sweep confirms settled intents after the same checks as the webhook) + alert on paid-but-pending > N minutes. | no |
| W5 | Medium | `/checkout/success`, cart | After paying, the **basket still contains the paid items** (only cleared on webhook confirmation). With the "we're confirming" message, a shopper is one click from paying twice. Success page shows the raw DB id `cmxtuj146000…` (confirms D5). | Clear/lock the client cart once `confirmPayment` succeeds (server still clears on webhook); show `AC-` order number. | no |
| W6 | Medium (perf) | BFF deadline `lib/api/request-deadline.ts:16` vs cold API | First `/orders` + `/wishlist` reads after idle took > 8 s → **504** twice; then 4.8 s, then 0.45 s. Account page showed "0 orders" with no error (confirms D10). `create-intent` took ~10 s. Likely Neon compute cold start / pool warm-up (owner's link may contribute — "likely"). | Prod: disable Neon autosuspend on the prod compute (or keep-warm ping), measure from the chosen API region; show an error + retry instead of "0 orders". | no |
| W7 | — | `components/checkout/CheckoutClient.tsx:731` | Dev hint "(Stripe test keys not configured…)" on the payment card. | **skipped (not a bug: already gated on `NODE_ENV !== "production"`)** | — |
| W8 | High (launch blocker) | PayHere config | **PayHere sandbox rejects the payment: "Unauthorized payment request — This is a merchant's error."** LKR checkout cannot complete; the LKR money path has never been proven end to end. PayHere issues the merchant secret per approved domain; `localhost` / this secret are not authorised for this sandbox merchant (slice B verified the hash formula, so config is the likely cause). | Owner: in the PayHere portal add the dev domain (or use a tunnelled domain) for sandbox, and before launch generate the **live** secret for the production domain; then run one real LKR order end to end incl. notify_url. | no |
| W9 | Medium | `components/checkout/CheckoutClient.tsx` | Returning from PayHere (browser Back / "Go Back") **wipes every checkout field** — shopper must retype contact + address. Each "Place order" also creates a new PENDING order (abandoned ones remain until the sweep). | Persist the checkout form to `sessionStorage` (no visual change); reuse the open PENDING order for the same cart. | no |
| W10 | Low | LKR checkout District select | District **defaults to "Colombo"** regardless of the city typed (entered Kandy); easy to ship with the wrong district. | Empty "Select district" default + required, or infer from city (owner call on UX). | yes |
| W11 | **High (perf)** | `components/home/HomeHero.tsx`, `HeroCanvas`; `public/media/*/hero/{desktop,mobile}` | **Homepage hero is a 192-frame scroll sequence: 53.8 MB desktop / 28.8 MB mobile.** Measured on the production build: page load 2.2 MB desktop / 1.5 MB mobile (4–5 frames + 306 KB poster), then **one scroll through the hero downloads 23 MB (desktop, 76 frames) and 21 MB real network transfer on mobile (142 transfers)**. On Sri Lankan mobile data this is slow and costs the visitor money; frames arrive late so the animation stutters on slow links. `prefers-reduced-motion` and Save-Data **are** handled (static poster, `HomeHero.tsx:45`) — but default visitors rarely set either, so the cost hits nearly everyone. | Owner decision (visual): cut frame count (e.g. 192→48–64) and/or quality (frames are ~400/212 KB each — 60–80 KB is achievable), serve a video (H.264/AV1, ~2–4 MB) instead of stills, or poster-only on small screens / slow `effectiveType`. | yes |
| W12 | High (confirms E) | `components/Navbar.tsx` | **Mobile (375 px): header overflows to x=904** — search, Account and Cart are off-screen and unreachable (page has no horizontal scroll). Market banner text is clipped on the left. | Mobile nav (menu button) — needs owner design sign-off. | yes |
| W13 | Medium (perf) | hosting | Backend from this machine: one DB round trip ≈ 90 ms (`/health`); `/products` ≈ 380 ms, PDP ≈ 330 ms, `/gifts` ≈ 300 ms, search ≈ 290 ms ⇒ 3–4 **sequential** queries each. Featured/bestsellers/categories served from cache (2 ms — good). In production these costs are only acceptable if the API runs **in ap-southeast-1 next to Neon** (same root as B13's 5 s webhook-transaction risk). | Pick hosting in Singapore for the API; parallelise independent queries in product list/detail (`Promise.all`). | no |

### Performance — what is fine
- Production build: shared JS 103 kB; every route's First Load JS 103–149 kB (healthy). No source maps, no oversized public files apart from the hero.
- Storefront TTFB on the production server 6–25 ms for all public pages (server/data cache working). Desktop LCP 1.1 s, CLS 0.000 on localhost.
- Paint metrics on mobile could not be captured (background pane does not paint) — run Lighthouse / PageSpeed on the real domain at launch.
- The repeated product/variant/review queries seen in the backend log earlier came from `next dev` re-rendering; the production build serves pages from cache.

## Flows tested
- **LKR / PayHere**: market switch banner works; LKR prices correct (Rs 2,150/100 g); basket Rs 2,150 + Rs 350 = Rs 2,500
  "inclusive of taxes"; switching market replaces the basket (known); checkout localised (07X phone, 25 districts);
  promo field only exists in the basket drawer, not on the checkout page; redirect to `sandbox.payhere.lk` → rejected (W8).
- **Admin console** (test account promoted to SUPERADMIN): sign-in shows errors correctly (unlike W2); no 2FA field
  (F1 confirmed). Seed default admin password `dev-only-admin-change-me` is **rejected** on the dev DB (good).
  Stuck order drawer: Ship-to = "Testville, US" only (**#4 confirmed live**); Refund card offered on PENDING (**F3
  confirmed**); Paid/Processing/Shipped/Delivered/Fulfilled offered on PENDING (**F4 confirmed**). In the B2 scenario
  the admin has no working way to reconcile a paid-but-pending order. GET `/admin/orders`, `/admin/orders/:id`,
  `/admin/users` do **not** leak `passwordHash`/2FA fields; **F29 (PATCH status response leaks them) confirmed by code**
  (`order.admin.controller.ts:183` `include:{user:true}` → line 215 `res.json({order})`, no global omit).
- **Stripe test order** (signed in, USD, 2 × cinnamon 100 g, $33.99): cart maths correct; email prefilled for signed-in
  user (good); create-intent 200 (~10 s); Stripe Payment Element loads; card 4242 accepted; client polls 12×1.5 s then
  redirects to success page with an honest "we're confirming" message (good). Order stays PENDING (W4). USD/LKR toggle
  is still live on the payment step (confirms D2 risk).
- Sign-in, wrong password: API 401 generic message (good, no enumeration); UI shows nothing (W2).
- Register: weak password → "Validation failed" only (W3). Valid → 201 neutral message (good). Duplicate email
  (different case) → same neutral 201 (good, no enumeration).
- Verification: registration **auto-verifies when `NODE_ENV=development`** (`auth.controller.ts:97`), so the email link
  path can't be exercised locally. Adds weight to slice G's NODE_ENV finding: a prod deploy without `NODE_ENV=production`
  also skips email verification for every customer. Login enforces `verified` (line 253) otherwise.
- New accounts get `newsletterOptIn: true` with no checkbox shown — **Oct #25 still open**, confirmed live.
- Test accounts created in dev DB: `audit+1@example.com`, `audit+2@example.com` (delete after audit if wanted).
- **CLEANUP REQUIRED:** dev-DB test account `audit+1@example.com` was promoted to `SUPERADMIN` for the admin walkthrough — demote (or delete both audit+N accounts) when the audit ends.
- **Search**: `<script>` in the query renders as text (safe). **No typo tolerance**: cinamon / cardamon / tumeric / peper → 0
  results (correct spellings → 9 / 4 / 2 / 6). Logged as W14.
- **Contact form**: labelled fields, `required`, consent checkbox (good). Not submitted (would email the real admin inbox).
- **Keyboard**: cart drawer is a proper `role=dialog aria-modal`, focus moves in, is trapped across 12 Tabs, Escape
  closes and returns focus to the Cart button (good). Header buttons have `outline: none` (#19 already logged).
- Session dropped once (refresh 401, cookies gone) after restarting the frontend mid-test — cause not confirmed
  (likely my own scripted parallel refresh calls tripping reuse detection, which is correct behaviour). Not logged.

| W14 | Medium | `backend/src/controllers/search*` + unused `pg_trgm` index (slice C) | **Search has no typo tolerance** — the four most common spice misspellings return nothing, showing "No matches". | When full-text search returns 0, fall back to `similarity()` / `%` on product name using the existing trigram index ("Did you mean …"). | no |
