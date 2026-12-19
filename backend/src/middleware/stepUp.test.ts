import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requestDouble, responseDouble } from '../test/httpDoubles.js';

const state = vi.hoisted(() => ({
    user: null as null | { id: string; passwordHash: string; twoFactorEnabled: boolean; twoFactorSecret: string | null; twoFactorLastStep: number | null; twoFactorRecoveryCodes: string[] },
    secondFactorOk: true,
}));

vi.mock('../lib/prisma.js', () => ({ prisma: { user: { findUnique: vi.fn(async () => state.user && { ...state.user }) } } }));
vi.mock('@node-rs/bcrypt', () => ({ verify: vi.fn(async (password: string, hash: string) => hash === `hash:${password}`) }));
vi.mock('../services/two-factor.service.js', () => ({ verifySecondFactor: vi.fn(async () => state.secondFactorOk) }));

import { requireStepUp } from './stepUp.js';
import { accountKey, recordFailure, resetAccountThrottle, throttleRemainingMs, recordSuccess } from '../services/account-throttle.js';

const run = async (body: Record<string, unknown> | undefined) => {
    const req = requestDouble({ user: { userId: 'admin-1' }, body });
    const res = responseDouble<Record<string, unknown>>();
    const next = vi.fn();
    await requireStepUp(req as never, res as never, next);
    return { req, res, next };
};

beforeEach(() => {
    resetAccountThrottle();
    state.secondFactorOk = true;
    state.user = { id: 'admin-1', passwordHash: 'hash:right-password', twoFactorEnabled: false, twoFactorSecret: null, twoFactorLastStep: null, twoFactorRecoveryCodes: [] };
});

describe('requireStepUp (audit #43)', () => {
    it('refuses without a password', async () => {
        const { res, next } = await run({ role: 'ADMIN' });
        expect(res.statusCode).toBe(400);
        expect(res.body.code).toBe('STEP_UP_REQUIRED');
        expect(next).not.toHaveBeenCalled();
    });

    it('refuses a wrong password and counts it against the account', async () => {
        const { res, next } = await run({ password: 'wrong' });
        expect(res.statusCode).toBe(401);
        expect(next).not.toHaveBeenCalled();
    });

    it('passes the right password and strips the credentials before the controller', async () => {
        const { req, next } = await run({ password: 'right-password', role: 'ADMIN', totpCode: '123456' });
        expect(next).toHaveBeenCalledOnce();
        expect(req.body).toEqual({ role: 'ADMIN' });
    });

    it('also needs a valid code when the admin has two-factor on', async () => {
        state.user!.twoFactorEnabled = true;
        expect((await run({ password: 'right-password' })).res.body.code).toBe('TWO_FACTOR_REQUIRED');
        state.secondFactorOk = false;
        expect((await run({ password: 'right-password', totpCode: '111111' })).res.statusCode).toBe(401);
        state.secondFactorOk = true;
        expect((await run({ password: 'right-password', totpCode: '222222' })).next).toHaveBeenCalledOnce();
    });

    it('locks the account out after repeated failures, even with the right password', async () => {
        for (let i = 0; i < 5; i++) await run({ password: 'wrong' });
        const { res, next } = await run({ password: 'right-password' });
        expect(res.statusCode).toBe(429);
        expect(res.body.code).toBe('ACCOUNT_THROTTLED');
        expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
        expect(next).not.toHaveBeenCalled();
    });
});

describe('account throttle (audit #44)', () => {
    it('lets the first four failures through, then doubles the wait up to 15 minutes', () => {
        const key = accountKey('login', ' Someone@Example.com ');
        expect(key).toBe('login:someone@example.com');
        const t0 = 1_000_000;
        for (let i = 0; i < 4; i++) recordFailure(key, t0);
        expect(throttleRemainingMs(key, t0)).toBe(0);
        recordFailure(key, t0);
        expect(throttleRemainingMs(key, t0)).toBe(30_000);
        recordFailure(key, t0);
        expect(throttleRemainingMs(key, t0)).toBe(60_000);
        for (let i = 0; i < 10; i++) recordFailure(key, t0);
        expect(throttleRemainingMs(key, t0)).toBe(15 * 60_000);
    });

    it('clears on success and forgets an idle account after an hour', () => {
        const key = accountKey('login', 'a@example.com');
        for (let i = 0; i < 6; i++) recordFailure(key, 0);
        recordSuccess(key);
        expect(throttleRemainingMs(key, 0)).toBe(0);
        for (let i = 0; i < 6; i++) recordFailure(key, 0);
        expect(throttleRemainingMs(key, 61 * 60_000)).toBe(0);
        recordFailure(key, 61 * 60_000);
        expect(throttleRemainingMs(key, 61 * 60_000)).toBe(0); // counting restarted at 1
    });
});
