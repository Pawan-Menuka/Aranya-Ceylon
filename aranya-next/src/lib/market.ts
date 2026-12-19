import { cookies, headers } from "next/headers";
import type { Market } from "./types";
import { fromBackendMarket } from "./money";
import { marketCookieSecret, verifiedCookieMarket } from "./market-cookie.server";
import { geoDefaultMarket } from "./market-geo";

// Spec §7.1/§7.2 — the active market lives in a signed HttpOnly `x-market`
// cookie set by the backend (POST /market/override). Because it's HttpOnly the
// browser JS can't read it, so Server Components resolve it here and pass the
// result down. This keeps currency + CTA colour correct on the first paint.
//
// The backend signs the cookie as a JWT with an { market: "local" | "international" }
// payload (see backend market.routes.ts), so the raw cookie string is NOT the bare
// market token. With MARKET_COOKIE_SECRET configured, verify it so the shell and
// shared public cache use the same market. Without that optional secret retain
// the legacy shell decoding; public reads remain uncached and the API verifies
// the original cookie. Every write path still resolves market on the backend.
// Default market is International (USD / amber CTA).
function marketFromCookieValue(value: string): Market {
  // JWTs are "header.payload.signature"; a bare legacy value has no dots.
  if (value.includes(".")) {
    const payload = decodeJwtPayload(value);
    if (payload && typeof payload.market === "string") {
      return fromBackendMarket(payload.market);
    }
  }
  return fromBackendMarket(value);
}

function decodeJwtPayload(jwt: string): { market?: unknown } | null {
  try {
    const part = jwt.split(".")[1];
    if (!part) return null;
    // base64url -> base64, then decode. Buffer exists in the Node/RSC runtime.
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const json = Buffer.from(b64, "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

// Async since Next 15: cookies() and headers() return promises.
export async function resolveMarket(): Promise<Market> {
  // A first-time visitor has no cookie: use the API's own default, so the
  // page and the cart agree on the market (pre-production audit #32).
  let fallback: Market = "intl";
  try {
    fallback = geoDefaultMarket((await headers()).get("cf-ipcountry"));
  } catch {
    // headers() throws outside a request scope (static prerender).
  }
  try {
    const c = (await cookies()).get("x-market");
    const secret = marketCookieSecret();
    if (secret) return verifiedCookieMarket(c?.value, secret, Date.now(), fallback);
    if (c?.value) return marketFromCookieValue(c.value);
  } catch {
    // cookies() throws outside a request scope — same fallback.
  }
  return fallback;
}
