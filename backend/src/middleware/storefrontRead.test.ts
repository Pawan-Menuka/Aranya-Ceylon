import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { STOREFRONT_READ_HEADER, isStorefrontRead, storefrontReadFromEnv, storefrontReadToken } from './storefrontRead.js';
import { globalLimiter, storefrontReadLimiter } from './rateLimit.js';

vi.mock('../config/env.js', () => ({ env: { TRUST_CLOUDFLARE: false } }));

// Pre-production audit #50: the storefront server's catalogue reads shared one
// 120/min IP bucket, so ordinary traffic turned pages into errors.
const secret = 'test-bff-secret-at-least-thirty-two-characters';
const token = storefrontReadToken(secret);
let server: Server;
let base: string;

beforeAll(async () => {
    const app = express();
    app.use(storefrontReadFromEnv({ BFF_CLIENT_IP_SECRET: secret })!);
    app.use(storefrontReadLimiter);
    app.use(globalLimiter);
    app.all(/.*/, (req, res) => { res.json({ storefront: isStorefrontRead(req) }); });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
});

async function read(path: string, init: RequestInit = {}) {
    const response = await fetch(base + path, init);
    return { status: response.status, body: response.status === 200 ? await response.json() as { storefront: boolean } : null };
}

describe('storefront server reads (audit #50)', () => {
    it('is off without a usable shared secret', () => {
        expect(storefrontReadFromEnv({})).toBeUndefined();
        expect(storefrontReadFromEnv({ BFF_CLIENT_IP_SECRET: 'too-short' })).toBeUndefined();
    });

    it('derives a stable token that does not reveal the secret', () => {
        expect(storefrontReadToken(secret)).toBe(token);
        expect(token).not.toContain(secret);
        expect(storefrontReadToken(secret + 'x')).not.toBe(token);
    });

    it('recognises the token on public catalogue reads only', async () => {
        const headers = { [STOREFRONT_READ_HEADER]: token };
        expect((await read('/products', { headers })).body).toEqual({ storefront: true });
        expect((await read('/recipes/ceylon-chai', { headers })).body).toEqual({ storefront: true });
        expect((await read('/products')).body).toEqual({ storefront: false });
        expect((await read('/products', { headers: { [STOREFRONT_READ_HEADER]: token.slice(0, -1) + 'A' } })).body).toEqual({ storefront: false });
        expect((await read('/products', { method: 'POST', headers })).body).toEqual({ storefront: false });
        expect((await read('/orders', { headers })).body).toEqual({ storefront: false });
        expect((await read('/wishlist', { headers })).body).toEqual({ storefront: false });
    });

    it('keeps verified reads out of the per-IP bucket while others are still limited', async () => {
        const headers = { [STOREFRONT_READ_HEADER]: token };
        const statuses: number[] = [];
        for (let i = 0; i < 140; i += 1) statuses.push((await read('/products', { headers })).status);
        expect(statuses.every(status => status === 200)).toBe(true);

        let plain = 200;
        for (let i = 0; i < 140 && plain === 200; i += 1) plain = (await read('/categories')).status;
        expect(plain).toBe(429);
        // The storefront still gets through after the visitor bucket is spent.
        expect((await read('/categories', { headers })).status).toBe(200);
    });
});
