// Per-account guessing brake (pre-production audit #44).
//
// The IP limiters cap one address, but a botnet can spread guesses for one
// account across many addresses. This counts failures per account instead:
// the first few are free, then each further failure blocks that account for a
// delay that doubles up to a cap. A success clears it; an idle hour forgets it.
//
// Unknown emails are counted exactly like real ones, so the response never
// reveals whether an account exists. Like the IP limiters (express-rate-limit's
// default store), state is in memory: correct for one API instance. Running
// several instances would need a shared store for this and for those.

const FREE_FAILURES = 5;
const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 15 * 60_000;
const FORGET_AFTER_MS = 60 * 60_000;
const MAX_ENTRIES = 50_000;

type Entry = { failures: number; blockedUntil: number; lastFailure: number };
const entries = new Map<string, Entry>();

export function accountKey(kind: 'login' | 'step-up', id: string): string {
    return `${kind}:${id.trim().toLowerCase()}`;
}

/** Milliseconds this account must still wait before another attempt (0 = go ahead). */
export function throttleRemainingMs(key: string, now = Date.now()): number {
    const entry = entries.get(key);
    if (!entry) return 0;
    if (now - entry.lastFailure > FORGET_AFTER_MS) { entries.delete(key); return 0; }
    return Math.max(0, entry.blockedUntil - now);
}

export function recordFailure(key: string, now = Date.now()): void {
    const previous = entries.get(key);
    const failures = !previous || now - previous.lastFailure > FORGET_AFTER_MS ? 1 : previous.failures + 1;
    const delay = failures < FREE_FAILURES ? 0 : Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (failures - FREE_FAILURES));
    // Re-insert so the Map's order stays oldest-activity-first for eviction.
    entries.delete(key);
    entries.set(key, { failures, blockedUntil: now + delay, lastFailure: now });
    if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
}

export function recordSuccess(key: string): void {
    entries.delete(key);
}

export function throttledMessage(remainingMs: number): string {
    const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
    return `Too many failed attempts for this account. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}

/** Tests only. */
export function resetAccountThrottle(): void {
    entries.clear();
}
