// Pre-production audit #61: the unsubscribe link in marketing mail works
// without signing in, only for a correctly signed account id, and always
// redirects the same way so it reveals nothing about which accounts exist.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requestDouble } from '../test/httpDoubles.js';

const updateMany = vi.hoisted(() => vi.fn(async (_args: unknown) => ({ count: 1 })));
vi.mock('../lib/prisma.js', () => ({ prisma: { user: { updateMany } } }));
vi.mock('../services/audit.service.js', () => ({ writeAuditLog: vi.fn(async () => {}) }));
vi.mock('../services/email.service.js', () => ({ sendVerificationEmail: vi.fn(), sendPasswordResetEmail: vi.fn() }));

import { unsubscribeMarketing } from './auth.controller.js';
import { unsubscribeToken } from '../services/unsubscribe.service.js';

function redirectDouble() {
    const res = { location: '', redirect(url: string) { this.location = url; return this; } };
    return res as unknown as import('express').Response & typeof res;
}

beforeEach(() => {
    updateMany.mockClear();
    process.env.FRONTEND_URL = 'https://shop.example';
});

describe('GET /auth/unsubscribe', () => {
    it('opts the signed account out of marketing and says so', async () => {
        const res = redirectDouble();
        await unsubscribeMarketing(requestDouble({ query: { u: 'user_1', t: unsubscribeToken('user_1') } }), res);
        expect(updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: 'user_1' }, data: { newsletterOptIn: false } });
        expect(res.location).toBe('https://shop.example/account?unsubscribed=1');
    });

    it.each([
        ['a token signed for another account', { u: 'user_2', t: unsubscribeToken('user_1') }],
        ['a missing token', { u: 'user_1' }],
        ['array-valued parameters', { u: ['user_1'], t: [unsubscribeToken('user_1')] }],
    ])('changes nothing for %s', async (_label, query) => {
        const res = redirectDouble();
        await unsubscribeMarketing(requestDouble({ query }), res);
        expect(updateMany).not.toHaveBeenCalled();
        expect(res.location).toBe('https://shop.example/account?unsubscribed=0');
    });

    it('redirects the same way for a validly signed but unknown account', async () => {
        updateMany.mockResolvedValueOnce({ count: 0 });
        const res = redirectDouble();
        await unsubscribeMarketing(requestDouble({ query: { u: 'gone', t: unsubscribeToken('gone') } }), res);
        expect(res.location).toBe('https://shop.example/account?unsubscribed=1');
    });
});
