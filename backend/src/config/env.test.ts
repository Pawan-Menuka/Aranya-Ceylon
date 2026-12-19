/**
 * Boot-time environment validation (pre-production audit #29, #30).
 *
 * env.ts validates when it is imported and calls process.exit(1) on failure, so
 * each case re-imports it under a stubbed environment and turns the exit into
 * a thrown error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET = 'x'.repeat(40);

const PRODUCTION_LIVE: Record<string, string> = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://u:p@db.example.com:5432/app',
    JWT_ACCESS_SECRET: SECRET,
    COOKIE_SECRET: SECRET,
    PAYMENTS_MODE: 'live',
    STRIPE_SECRET_KEY: 'sk_live_abc',
    STRIPE_PUBLISHABLE_KEY: 'pk_live_abc',
    STRIPE_WEBHOOK_SECRET: 'whsec_abc',
    PAYHERE_MERCHANT_ID: '1234567',
    PAYHERE_MERCHANT_SECRET: 'payhere-secret',
    PAYHERE_MODE: 'live',
    API_URL: 'https://api.example.com',
};

const MANAGED_KEYS = [...Object.keys(PRODUCTION_LIVE), 'PAYMENTS_ALLOW_TEST_KEYS', 'ENABLE_DEV_ROUTES'];

let errors: string[] = [];

async function loadEnv(vars: Record<string, string | undefined>) {
    for (const key of MANAGED_KEYS) vi.stubEnv(key, undefined as unknown as string);
    for (const [key, value] of Object.entries(vars)) vi.stubEnv(key, value as string);
    vi.resetModules();
    return import('./env.js');
}

beforeEach(() => {
    errors = [];
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`exit ${code}`);
    }) as never);
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('NODE_ENV must be explicit (#29)', () => {
    it('refuses to boot when NODE_ENV is unset instead of defaulting to development', async () => {
        await expect(loadEnv({ PAYMENTS_MODE: 'stub' })).rejects.toThrow('exit 1');
        expect(errors.join('\n')).toContain('NODE_ENV');
    });

    it('refuses a misspelled NODE_ENV', async () => {
        await expect(loadEnv({ NODE_ENV: 'prod' })).rejects.toThrow('exit 1');
    });

    it('does not hand out the development secrets when NODE_ENV is unset', async () => {
        await expect(loadEnv({})).rejects.toThrow('exit 1');
        const report = errors.join('\n');
        expect(report).toContain('JWT_ACCESS_SECRET');
        expect(report).toContain('COOKIE_SECRET');
    });

    it('still boots a local development run with its fallbacks', async () => {
        const { env } = await loadEnv({ NODE_ENV: 'development' });
        expect(env.NODE_ENV).toBe('development');
        expect(env.PAYMENTS_MODE).toBe('stub');
    });

    it('boots a correctly configured production deploy', async () => {
        const { env } = await loadEnv(PRODUCTION_LIVE);
        expect(env.NODE_ENV).toBe('production');
    });
});

describe('live payments use live credentials (#30)', () => {
    it.each([
        ['STRIPE_SECRET_KEY', 'sk_test_abc'],
        ['STRIPE_PUBLISHABLE_KEY', 'pk_test_abc'],
        ['PAYHERE_MODE', 'sandbox'],
    ])('refuses production live mode with %s=%s', async (key, value) => {
        await expect(loadEnv({ ...PRODUCTION_LIVE, [key]: value })).rejects.toThrow('exit 1');
        expect(errors.join('\n')).toContain(key);
    });

    it('accepts a restricted live Stripe key', async () => {
        const { env } = await loadEnv({ ...PRODUCTION_LIVE, STRIPE_SECRET_KEY: 'rk_live_abc' });
        expect(env.STRIPE_SECRET_KEY).toBe('rk_live_abc');
    });

    it('allows test credentials in production only behind the explicit staging opt-in', async () => {
        const staging = {
            ...PRODUCTION_LIVE,
            STRIPE_SECRET_KEY: 'sk_test_abc',
            STRIPE_PUBLISHABLE_KEY: 'pk_test_abc',
            PAYHERE_MODE: 'sandbox',
            PAYMENTS_ALLOW_TEST_KEYS: 'true',
        };
        const { env } = await loadEnv(staging);
        expect(env.PAYMENTS_ALLOW_TEST_KEYS).toBe(true);
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('PAYMENTS_ALLOW_TEST_KEYS'));
    });

    it('refuses a Stripe key pair that mixes test and live, even on staging', async () => {
        await expect(loadEnv({
            ...PRODUCTION_LIVE,
            STRIPE_PUBLISHABLE_KEY: 'pk_test_abc',
            PAYMENTS_ALLOW_TEST_KEYS: 'true',
        })).rejects.toThrow('exit 1');
        expect(errors.join('\n')).toContain('STRIPE_PUBLISHABLE_KEY');
    });

    it('leaves local live-mode testing with test keys alone', async () => {
        const { env } = await loadEnv({
            ...PRODUCTION_LIVE,
            NODE_ENV: 'development',
            STRIPE_SECRET_KEY: 'sk_test_abc',
            STRIPE_PUBLISHABLE_KEY: 'pk_test_abc',
            PAYHERE_MODE: 'sandbox',
        });
        expect(env.PAYMENTS_MODE).toBe('live');
    });
});
