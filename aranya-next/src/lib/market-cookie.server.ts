import { createHmac, timingSafeEqual } from "node:crypto";
import type { Market } from "./types";

// Server configuration only. This must match the API's COOKIE_SECRET.
export function marketCookieSecret(): string | undefined {
  return process.env.MARKET_COOKIE_SECRET || undefined;
}

/**
 * Match the API's HS256 cookie verification. An absent or invalid cookie gives
 * `fallback`: the API then uses its cookie-less default (see market-geo.ts).
 */
export function verifiedCookieMarket(value: string | undefined, secret: string, now = Date.now(), fallback: Market = "intl"): Market {
  if (!value) return fallback;
  try {
    const parts = value.split(".");
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return fallback;
    const [header, payload, signature] = parts;
    const protectedHeader = JSON.parse(Buffer.from(header, "base64url").toString());
    if (protectedHeader.alg !== "HS256" || protectedHeader.crit !== undefined || protectedHeader.b64 === false) return fallback;
    const expected = createHmac("sha256", secret).update(`${header}.${payload}`).digest();
    const received = Buffer.from(signature, "base64url");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) return fallback;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return fallback;
    const seconds = Math.floor(now / 1000);
    if (claims.iat !== undefined && typeof claims.iat !== "number") return fallback;
    if (claims.exp !== undefined && (typeof claims.exp !== "number" || claims.exp <= seconds)) return fallback;
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > seconds)) return fallback;
    return claims.market === "local" ? "local" : "intl";
  } catch {
    return fallback;
  }
}
