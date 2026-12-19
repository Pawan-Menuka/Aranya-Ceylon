/**
 * Centralised, validated environment configuration.
 *
 * Importing this module *is* the validation: the schema is parsed at load time,
 * so a misconfigured deploy fails fast at boot instead of silently running with
 * broken security. The catastrophic case this prevents: an unset
 * JWT_ACCESS_SECRET previously fell through `process.env.JWT_ACCESS_SECRET!` and
 * signed every access token with the literal bytes of the string "undefined" —
 * a forgeable key, with no error anywhere.
 *
 * Strictness is scoped by NODE_ENV, which must be set explicitly — an unset or
 * misspelled value refuses to boot rather than defaulting to development
 * (pre-production audit #29):
 *   - production: required secrets MUST be present (and JWT secret >= 32 chars);
 *     payment-gateway keys MUST be present when PAYMENTS_MODE=live. On failure we
 *     print every problem and exit(1) — the process must not come up half-secure.
 *   - development / test: missing secrets fall back to clearly-marked insecure
 *     defaults so local runs and the (fully-mocked) test suite never break. The
 *     dangerous scenario is a misconfigured *production* deploy, not localhost.
 */
import { z } from 'zod';

const isProduction = process.env.NODE_ENV === 'production';
// Only an explicit local environment gets the insecure fallbacks below.
const isLocal = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';

// Stripe key prefixes. Restricted keys (rk_) are valid secret keys.
type KeyMode = 'live' | 'test' | 'unknown';
function stripeKeyMode(key: string | undefined, prefixes: readonly string[]): KeyMode {
    if (!key) return 'unknown';
    if (prefixes.some((p) => key.startsWith(`${p}_live_`))) return 'live';
    if (prefixes.some((p) => key.startsWith(`${p}_test_`))) return 'test';
    return 'unknown';
}

// Dev/test fallbacks — NEVER used in production (the schema requires real values
// there). Marked obviously so they can't be mistaken for a real secret in a log.
const DEV_JWT_SECRET = 'dev-only-insecure-jwt-secret-change-me';
const DEV_DATABASE_URL = 'postgresql://dev:dev@localhost:5432/dev';
const DEV_COOKIE_SECRET = 'dev-only-insecure-cookie-secret-change-me';

const envSchema = z
    .object({
        // No default: a deploy that forgets NODE_ENV must not boot with the
        // development secrets and the stub payment path (audit #29).
        NODE_ENV: z.enum(['development', 'production', 'test'], {
            errorMap: () => ({
                message: 'NODE_ENV must be set explicitly to "production", "development" or "test" (it no longer defaults to development).',
            }),
        }),
        PORT: z.coerce.number().int().positive().default(4000),

        // Always required (with a dev/test fallback applied below).
        DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
        // Neon is the production/default path. Standard PostgreSQL is used by
        // local and CI integration tests.
        DATABASE_ADAPTER: z.enum(['neon', 'pg']).default('neon'),
        JWT_ACCESS_SECRET: z
            .string()
            .min(isProduction ? 32 : 1, 'JWT_ACCESS_SECRET must be at least 32 characters in production'),
        // HMAC key for the signed market cookie (jose). Forgeable if short/unset —
        // a guessed value lets an international customer forge LKR/PayHere pricing.
        COOKIE_SECRET: z
            .string()
            .min(isProduction ? 32 : 1, 'COOKIE_SECRET must be at least 32 characters in production'),

        // Sensible defaults.
        JWT_ACCESS_EXPIRY: z.string().default('15m'),
        FRONTEND_URL: z.string().min(1).default('http://localhost:3000'),
        PAYMENTS_MODE: z.enum(['stub', 'live']).default('stub'),
        ENABLE_DEV_ROUTES: z.string().optional(),
        // Public origin of this API — used to build the PayHere notify_url. An unset
        // value would post live payment notifications to localhost (see superRefine).
        API_URL: z.string().optional(),

        // Proxy / client-IP resolution. TRUST_PROXY is the number of proxy hops
        // in front of the app (Railway alone = 1; with Cloudflare added = 2).
        // TRUST_CLOUDFLARE=true makes rate limiting + audit logs key on the
        // CF-Connecting-IP header (the real client) instead of an edge IP.
        TRUST_PROXY: z.coerce.number().int().min(0).default(1),
        TRUST_CLOUDFLARE: z.string().optional().transform((v) => v === 'true'),

        // Payment gateways — required only when PAYMENTS_MODE=live (see superRefine).
        STRIPE_SECRET_KEY: z.string().optional(),
        // Handed to the browser with each PaymentIntent so Stripe Elements can
        // mount. Unset, the card form never loads and the Pay button stays
        // disabled — after the order and its stock reservation already exist.
        STRIPE_PUBLISHABLE_KEY: z.string().optional(),
        STRIPE_WEBHOOK_SECRET: z.string().optional(),
        PAYHERE_MERCHANT_ID: z.string().optional(),
        PAYHERE_MERCHANT_SECRET: z.string().optional(),
        // Which PayHere host local-market shoppers are sent to. Must be stated
        // explicitly in live mode (see superRefine): the service used to fall
        // back to the sandbox, so a deploy that forgot it took real customers
        // to a test gateway — and, with sandbox credentials, marked their
        // orders PAID for no money.
        PAYHERE_MODE: z.enum(['sandbox', 'live']).optional(),
        // Staging only: lets a NODE_ENV=production deploy run PAYMENTS_MODE=live
        // with Stripe test keys and the PayHere sandbox. Off by default, so a
        // production deploy with test credentials refuses to boot (audit #30).
        PAYMENTS_ALLOW_TEST_KEYS: z.string().optional().transform((v) => v === 'true'),
    })
    // Unknown keys (Cloudinary, Resend, etc.) pass through untouched — this
    // validator owns only the security-critical surface, not every var.
    .passthrough()
    .superRefine((env, ctx) => {
        // A production deploy must never run the stub payment path: POST
        // /checkout/stub/complete would let anyone mark any order PAID for free.
        // Fail the boot instead of coming up fail-open (SEC-01).
        if (isProduction && env.PAYMENTS_MODE !== 'live') {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['PAYMENTS_MODE'],
                message: 'PAYMENTS_MODE must be "live" in production (stub mode allows free orders).',
            });
        }

        // Dev-only routes include an unauthenticated DB-seeding endpoint — never
        // let them be enabled in production (SEC-06).
        if (isProduction && env.ENABLE_DEV_ROUTES === 'true') {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['ENABLE_DEV_ROUTES'],
                message: 'ENABLE_DEV_ROUTES must not be "true" in production (exposes unauthenticated dev endpoints).',
            });
        }

        if (env.PAYMENTS_MODE === 'live') {
            const liveKeys = [
                'STRIPE_SECRET_KEY',
                'STRIPE_PUBLISHABLE_KEY',
                'STRIPE_WEBHOOK_SECRET',
                'PAYHERE_MERCHANT_ID',
                'PAYHERE_MERCHANT_SECRET',
            ] as const;
            for (const key of liveKeys) {
                if (!env[key]) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: [key],
                        message: `${key} is required when PAYMENTS_MODE=live`,
                    });
                }
            }

            // No default: 'sandbox' (staging with test merchants) and 'live' are
            // both legitimate with PAYMENTS_MODE=live, so the deploy has to say.
            if (!env.PAYHERE_MODE) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['PAYHERE_MODE'],
                    message: 'PAYHERE_MODE must be set to "live" or "sandbox" when PAYMENTS_MODE=live (it no longer defaults to sandbox).',
                });
            }

            // A test key paired with a live key can never take a payment.
            const secretMode = stripeKeyMode(env.STRIPE_SECRET_KEY, ['sk', 'rk']);
            const publishableMode = stripeKeyMode(env.STRIPE_PUBLISHABLE_KEY, ['pk']);
            if (secretMode !== 'unknown' && publishableMode !== 'unknown' && secretMode !== publishableMode) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['STRIPE_PUBLISHABLE_KEY'],
                    message: `STRIPE_PUBLISHABLE_KEY is a ${publishableMode} key but STRIPE_SECRET_KEY is a ${secretMode} key — use a matching pair.`,
                });
            }

            // Production takes real money: test credentials would mark real
            // orders PAID against test cards and the PayHere sandbox (audit #30).
            if (isProduction && !env.PAYMENTS_ALLOW_TEST_KEYS) {
                const testOnly = 'Set PAYMENTS_ALLOW_TEST_KEYS=true only on a staging deploy that must use test credentials.';
                if (env.STRIPE_SECRET_KEY && secretMode !== 'live') {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ['STRIPE_SECRET_KEY'],
                        message: `STRIPE_SECRET_KEY must be a live key (sk_live_ or rk_live_) in production. ${testOnly}`,
                    });
                }
                if (env.STRIPE_PUBLISHABLE_KEY && publishableMode !== 'live') {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ['STRIPE_PUBLISHABLE_KEY'],
                        message: `STRIPE_PUBLISHABLE_KEY must be a live key (pk_live_) in production. ${testOnly}`,
                    });
                }
                if (env.PAYHERE_MODE && env.PAYHERE_MODE !== 'live') {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ['PAYHERE_MODE'],
                        message: `PAYHERE_MODE must be "live" in production. ${testOnly}`,
                    });
                }
            }

            // The PayHere notify_url is built from API_URL; unset would send live
            // payment webhooks to localhost and they'd never arrive (SEC-07).
            if (!env.API_URL) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['API_URL'],
                    message: 'API_URL is required when PAYMENTS_MODE=live (used for the PayHere notify_url).',
                });
            }
        }
    });

// Apply dev/test fallbacks before validation so localhost and the test suite
// don't need real secrets, while production stays strict.
const rawEnv: NodeJS.ProcessEnv = { ...process.env };
if (isLocal) {
    rawEnv.JWT_ACCESS_SECRET ??= DEV_JWT_SECRET;
    rawEnv.DATABASE_URL ??= DEV_DATABASE_URL;
    rawEnv.COOKIE_SECRET ??= DEV_COOKIE_SECRET;
}

const parsed = envSchema.safeParse(rawEnv);

if (!parsed.success) {
    console.error('\n❌ Invalid environment configuration — refusing to start:\n');
    for (const issue of parsed.error.issues) {
        console.error(`   • ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    }
    console.error('\nSet the missing/invalid variables (see backend/.env.example) and restart.\n');
    process.exit(1);
}

export const env = parsed.data;

if (env.NODE_ENV === 'production' && env.PAYMENTS_MODE === 'live' && env.PAYMENTS_ALLOW_TEST_KEYS) {
    console.warn('⚠️  PAYMENTS_ALLOW_TEST_KEYS=true — live payments are running on test credentials. This must never be set on the real production deploy.');
}
