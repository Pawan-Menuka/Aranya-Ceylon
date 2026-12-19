import { describe, expect, it } from "vitest";
import { makeError } from "../../aranya-next/src/lib/api/http";

// Pre-production audit #47: forms used to show only "Validation failed".
describe("API error messages", () => {
  it("shows each field message from a validation failure instead of the generic error", () => {
    const err = makeError(400, {
      error: "Validation failed",
      errors: [
        { field: "password", message: "Password must be at least 8 characters" },
        { field: "password", message: "Password must contain a number." },
        { field: "password", message: "Password must be at least 8 characters" },
      ],
    });
    expect(err.message).toBe("Password must be at least 8 characters. Password must contain a number.");
    expect(err.status).toBe(400);
  });

  it("keeps the plain error or message when there are no field errors", () => {
    expect(makeError(401, { error: "Invalid email or password" }).message).toBe("Invalid email or password");
    expect(makeError(403, { message: "Verify your email first", errors: [] }).message).toBe("Verify your email first");
    expect(makeError(500, { errors: [{ field: "x" }] }).message).toBe("Request failed (500)");
    expect(makeError(502, null).message).toBe("Request failed (502)");
  });
});
