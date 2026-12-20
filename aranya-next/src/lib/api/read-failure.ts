import { DEMO_MODE } from "../demo";

// Outside demo mode every failed read except "not found" must reach the retry
// screen. A rate limit or other 4xx used to fall through to the demo catalogue,
// showing customers invented products and prices (audit #50).
export function rethrowReadFailure(error: unknown): void {
  const status = (error as { status?: number })?.status;
  if (!DEMO_MODE && status !== 404) throw error;
}
