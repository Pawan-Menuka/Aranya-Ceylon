import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { Request } from 'express';
import { getClientIp } from '../lib/clientIp.js';
import { isStorefrontRead } from './storefrontRead.js';

// ── Rate limiters (#10) ─────────────────────────────────────────────
// Protect auth endpoints from brute-force and registration spam.
// NOTE: behind a proxy (Render/Railway/Fly/Nginx) set TRUST_PROXY (hop count)
// and, when fronted by Cloudflare, TRUST_CLOUDFLARE=true so the limiter keys on
// the real client IP, not an edge IP — see lib/clientIp.ts + index.ts.

const json429 = (message: string) => ({
    handler: (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }) => {
        res.status(429).json({ error: message });
    },
});

// All limiters key on the resolved client IP. ipKeyGenerator normalises IPv6
// (grouping a /64) so a single client can't sidestep limits by rotating within
// its address block.
const keyGenerator = (req: Request) => ipKeyGenerator(getClientIp(req));

// Tight limiter for login: brute-force protection on credentials.
export const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    limit: 10,                // 10 attempts per IP per window
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator,
    ...json429('Too many login attempts. Please try again in a few minutes.'),
});

// Broader limiter for the rest of the auth surface (register, logout, etc.).
export const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 50,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator,
    ...json429('Too many requests. Please slow down and try again shortly.'),
});

// Session refresh is not a guessing surface: it needs an unguessable 48-char
// cookie, and reuse of a spent one already revokes the whole token family.
// A signed-in shopper legitimately calls it on every full page load and every
// 15 minutes, and many shoppers can sit behind one address (carrier NAT), so
// it gets its own, much roomier bucket instead of sharing authLimiter's 50 —
// exhausting that left signed-in visitors unable to restore their session.
export const refreshLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator,
    ...json429('Too many requests. Please slow down and try again shortly.'),
});

// Global baseline limiter applied to every API route (mounted in index.ts).
// Generous enough for normal browsing — a product page fires several API calls —
// but caps scripted abuse on the endpoints that previously had no limiter at all
// (cart, products, etc.). Webhooks are mounted ABOVE this in index.ts and are
// intentionally exempt: payment gateways legitimately retry. /health is skipped
// so uptime monitors aren't throttled.
export const globalLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    limit: 120,          // 120 requests per IP per minute
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator,
    // The storefront server's verified catalogue reads have their own bucket below (audit #50).
    skip: (req: Request) => req.path === '/health' || isStorefrontRead(req),
    ...json429('Too many requests. Please slow down.'),
});

// The storefront server's own public reads (audit #50): one shared bucket,
// roomy enough for every visitor's server-rendered pages, but still bounded.
export const storefrontReadLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 3000,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: () => 'storefront-server',
    skip: (req: Request) => !isStorefrontRead(req),
    ...json429('Too many requests. Please slow down.'),
});

// Admin endpoints can fan out into expensive aggregation queries. Apply this
// after authentication so limits are isolated per staff account (with the
// resolved client IP as a defensive fallback) rather than shared by an office.
export const adminLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req: Request) => req.user?.userId ?? keyGenerator(req),
    ...json429('Too many admin requests. Please wait a moment and try again.'),
});

// Tight limiter for checkout: POST /checkout/create-intent creates a Stripe
// PaymentIntent (an external, billable API call) and is reachable by guests.
// Without this, the endpoint can be hammered to run up gateway cost / noise.
export const checkoutLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator,
    ...json429('Too many checkout attempts. Please wait a moment and try again.'),
});

// Applying a coupon is a yes/no oracle for whether a code exists, and it only
// sat behind the global 120-per-minute limit, so codes could be guessed at
// scale. A shopper needs a handful of attempts, not dozens. NOTE: until BFF
// client identity is enforced (final audit #5) every visitor shares one IP
// bucket, so this caps coupon attempts site-wide — kept generous for that.
export const couponLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator,
    ...json429('Too many coupon attempts. Please wait a few minutes and try again.'),
});

// Reviews are written by signed-in buyers, so the budget is per account (falling
// back to the IP only if no user is attached): a handful of reviews an hour is
// plenty, and one account cannot flood the moderation queue.
export const reviewLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req: Request) => (req.user ? `user:${req.user.userId}` : keyGenerator(req)),
    ...json429('You are submitting reviews too quickly. Please try again later.'),
});

// Anti-spam limiter for the public, unauthenticated contact form.
export const contactLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    limit: 5,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator,
    ...json429('Too many messages sent. Please try again later.'),
});
