import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { storefrontReadToken } from "../../aranya-next/src/lib/api/public-cache.server";

// Pre-production audit #50: the storefront's Web Crypto token must equal the
// API's node:crypto token, or every server read falls back to the visitor bucket.
describe("storefront read token (audit #50)", () => {
  it("matches the API's derivation", async () => {
    const secret = "test-bff-secret-at-least-thirty-two-characters";
    const expected = createHmac("sha256", secret).update("aranya-storefront-public-read:v1").digest("base64url");
    await expect(storefrontReadToken(secret)).resolves.toBe(expected);
  });

  it("sends nothing without a usable secret", async () => {
    await expect(storefrontReadToken(undefined)).resolves.toBeUndefined();
    await expect(storefrontReadToken("short")).resolves.toBeUndefined();
  });
});
