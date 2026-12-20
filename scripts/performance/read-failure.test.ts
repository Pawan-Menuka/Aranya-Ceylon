import { describe, expect, it } from "vitest";
import { rethrowReadFailure } from "../../aranya-next/src/lib/api/read-failure";

// Pre-production audit #50: outside demo mode, a rate-limited or rejected read
// must reach the page's retry screen, never fall back to the demo catalogue.
describe("public read failures (audit #50)", () => {
  it("rethrows rate limits, client errors, server errors and network failures", () => {
    for (const error of [{ status: 429 }, { status: 400 }, { status: 403 }, { status: 503 }, new TypeError("fetch failed")]) {
      expect(() => rethrowReadFailure(error)).toThrow();
    }
  });

  it("lets a genuine not-found fall through to the page's own 404", () => {
    expect(() => rethrowReadFailure({ status: 404 })).not.toThrow();
  });
});
