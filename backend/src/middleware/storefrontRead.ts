import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { PUBLIC_READ } from './bffClientIdentity.js';

// The storefront server's own catalogue reads (pre-production audit #50).
//
// Every server-rendered page fetches the catalogue from one address, so those
// reads used to share a single 120-per-minute IP bucket with nothing else to
// tell them apart. Real traffic could exhaust it, and the pages then showed an
// error. The storefront now sends a token derived from the secret both services
// already share (BFF_CLIENT_IP_SECRET). A public GET carrying it is counted in
// the storefront's own, larger bucket instead.
//
// The token is constant on purpose: Next's data cache keys include request
// headers, so a per-request signature would make every cached read a miss.
// It travels only server to server and is worth no more than the secret.

export const STOREFRONT_READ_HEADER = 'x-aranya-storefront-read';
const LABEL = 'aranya-storefront-public-read:v1';

export function storefrontReadToken(secret: string): string {
    return createHmac('sha256', secret).update(LABEL).digest('base64url');
}

const verified = new WeakSet<Request>();

/** True only when this middleware verified the token on this request. */
export function isStorefrontRead(req: Request): boolean {
    return verified.has(req);
}

export function storefrontReadFromEnv(environment: NodeJS.ProcessEnv): RequestHandler | undefined {
    const secret = environment.BFF_CLIENT_IP_SECRET;
    if (!secret || secret.trim().length < 32) return undefined;
    const expected = Buffer.from(storefrontReadToken(secret));
    return (req, _res, next) => {
        const value = req.headers[STOREFRONT_READ_HEADER];
        if (typeof value === 'string' && (req.method === 'GET' || req.method === 'HEAD') && PUBLIC_READ.test(req.path)) {
            const provided = Buffer.from(value);
            if (provided.length === expected.length && timingSafeEqual(provided, expected)) verified.add(req);
        }
        next();
    };
}
