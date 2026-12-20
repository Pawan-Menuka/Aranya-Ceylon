import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';

// Signed one-click unsubscribe links for marketing mail (pre-production audit
// #61). The token is an HMAC of the user id, so a link works without signing
// in and cannot be forged for another account. It does not expire: an
// unsubscribe link should keep working. The purpose prefix keeps these MACs
// from ever matching anything else signed with the same secret.
const PURPOSE = 'aranya:marketing-unsubscribe:v1:';

export function unsubscribeToken(userId: string): string {
    return createHmac('sha256', env.JWT_ACCESS_SECRET).update(PURPOSE + userId).digest('base64url');
}

export function isValidUnsubscribeToken(userId: string, token: string): boolean {
    if (!userId || !token) return false;
    const expected = Buffer.from(unsubscribeToken(userId));
    const given = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
}

// Goes through the storefront's BFF (/api/*), like the verification link.
export function unsubscribeUrl(userId: string): string {
    const frontend = (process.env.FRONTEND_URL ?? 'http://localhost:3000').split(',')[0]!.trim();
    const qs = new URLSearchParams({ u: userId, t: unsubscribeToken(userId) });
    return `${frontend}/api/auth/unsubscribe?${qs.toString()}`;
}
