import type { Market } from "./types";

// The market for a visitor with no valid market cookie. It must give the same
// answer as the API's default (backend/src/middleware/market.ts): a Sri Lankan
// visitor is local only when Cloudflare's country header is trusted. When the
// two disagreed, the page priced in one currency while the cart API used the
// other, and every add-to-cart was rejected (pre-production audit #32).
// TRUST_CLOUDFLARE must therefore be set identically here and on the API.
// No imports beyond types: this module is reached from isomorphic code.
export function geoDefaultMarket(country: string | null | undefined): Market {
  return process.env.TRUST_CLOUDFLARE === "true" && country === "LK" ? "local" : "intl";
}
