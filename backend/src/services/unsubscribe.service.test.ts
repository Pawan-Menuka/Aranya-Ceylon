import { describe, expect, it } from 'vitest';
import { isValidUnsubscribeToken, unsubscribeToken, unsubscribeUrl } from './unsubscribe.service.js';

// Pre-production audit #61: marketing mail carries a signed unsubscribe link.
describe('marketing unsubscribe tokens', () => {
    it('accepts the token issued for the same account', () => {
        expect(isValidUnsubscribeToken('user_1', unsubscribeToken('user_1'))).toBe(true);
    });

    it("rejects another account's token, a tampered token and empty input", () => {
        const token = unsubscribeToken('user_1');
        expect(isValidUnsubscribeToken('user_2', token)).toBe(false);
        expect(isValidUnsubscribeToken('user_1', token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))).toBe(false);
        expect(isValidUnsubscribeToken('user_1', token.slice(1))).toBe(false);
        expect(isValidUnsubscribeToken('', token)).toBe(false);
        expect(isValidUnsubscribeToken('user_1', '')).toBe(false);
    });

    it('builds a BFF link on the first configured storefront origin', () => {
        const before = process.env.FRONTEND_URL;
        process.env.FRONTEND_URL = ' https://shop.example , https://other.example';
        try {
            const url = new URL(unsubscribeUrl('user_1'));
            expect(url.origin + url.pathname).toBe('https://shop.example/api/auth/unsubscribe');
            expect(url.searchParams.get('u')).toBe('user_1');
            expect(isValidUnsubscribeToken('user_1', url.searchParams.get('t')!)).toBe(true);
        } finally {
            if (before === undefined) delete process.env.FRONTEND_URL; else process.env.FRONTEND_URL = before;
        }
    });
});
