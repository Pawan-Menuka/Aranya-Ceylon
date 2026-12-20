import type { Request, Response } from 'express';
import { accountKey, recordFailure, recordSuccess, throttleRemainingMs, throttledMessage } from '../services/account-throttle.js';
import { outboxEnabled } from '../lib/outbox.js';
import { enqueueAuthEmail } from '../services/token.service.js';
import { hash, verify } from '@node-rs/bcrypt';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { issueTokenPair, rotateRefreshToken, revokeTokenFamily, revokeAllUserTokens, issueEmailVerificationToken, verifyEmailToken, issuePasswordResetToken, resetPasswordWithToken } from '../services/token.service.js';
import { sendVerificationEmail, sendPasswordResetEmail } from '../services/email.service.js';
import { writeAuditLog } from '../services/audit.service.js';
import { isValidUnsubscribeToken } from '../services/unsubscribe.service.js';
import { verifySecondFactor } from '../services/two-factor.service.js';
import { SecretBoxUnavailableError } from '../lib/secret-box.js';
import { emailSchema, type RegisterInput, type LoginInput, type ForgotPasswordInput, type ResetPasswordInput } from '@aranya/shared';

const BCRYPT_ROUNDS = 12;

// Hash of a random secret nobody knows, compared against when a sign-in names
// an unknown email (see login). Created once, on first use, at the same cost
// as real password hashes; a failed attempt is simply retried next time.
let unknownEmailHashPromise: Promise<string> | undefined;
function unknownEmailHash(): Promise<string> {
    unknownEmailHashPromise ??= hash(randomBytes(32).toString('hex'), BCRYPT_ROUNDS)
        .catch((err: unknown) => { unknownEmailHashPromise = undefined; throw err; });
    return unknownEmailHashPromise;
}
const REFRESH_COOKIE_NAME = 'refreshToken';
// Scope the refresh cookie to /auth (not /auth/refresh) so the browser also
// sends it to POST /auth/logout — otherwise logout never receives the cookie
// and can't revoke the token family server-side (BUG-03 / SEC-10). Both
// endpoints live under /auth, and 'lax' still blocks cross-site POSTs.
const REFRESH_COOKIE_PATH = '/auth';

// Identical response for both new and existing emails — see register().
const NEUTRAL_REGISTER_MESSAGE = 'If this email is new, a verification link has been sent.';

// Cookie options — HttpOnly prevents JS access, Secure enforces HTTPS.
// sameSite: 'lax' (not 'strict') so the cookie survives the cross-site
// top-level redirect back from PayHere/Stripe (#14). The refresh endpoint is
// POST-only, and 'lax' still blocks cross-site POSTs, so CSRF protection is
// preserved. NOTE: if the frontend and API end up on DIFFERENT registrable
// domains, this must become `sameSite: 'none'` + `secure: true` for the
// cookie to be sent on cross-site fetches at all.
const refreshCookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days in ms
    path: REFRESH_COOKIE_PATH, // sent to /auth/* (refresh + logout)
};

// Readable companion to the HttpOnly refresh cookie. It carries no secret and
// grants nothing — it only tells the storefront "this browser may have a
// session", so an anonymous visitor's page load can skip POST /auth/refresh
// entirely instead of spending a rate-limited request to learn it has none.
// Same lifetime as the refresh cookie; set and cleared alongside it.
const SESSION_HINT_COOKIE_NAME = 'aranya_session';
const sessionHintCookieOptions = {
    httpOnly: false,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    maxAge: refreshCookieOptions.maxAge,
    path: '/',
};

function setSessionCookies(res: Response, refreshTokenPlaintext: string) {
    res.cookie(REFRESH_COOKIE_NAME, refreshTokenPlaintext, refreshCookieOptions);
    res.cookie(SESSION_HINT_COOKIE_NAME, '1', sessionHintCookieOptions);
}

function clearSessionCookies(res: Response) {
    res.clearCookie(REFRESH_COOKIE_NAME, { path: REFRESH_COOKIE_PATH });
    res.clearCookie(SESSION_HINT_COOKIE_NAME, { path: sessionHintCookieOptions.path });
}

// --- Register ---
// Returns the SAME neutral response whether or not the email already exists,
// so an attacker can't enumerate registered accounts (#9). No token is issued
// here — the user signs in via /login afterwards (and, once email verification
// ships, after clicking the verification link). The unique-constraint catch
// also closes the TOCTOU race two concurrent signups would otherwise hit (#18).
export async function register(req: Request, res: Response) {
    const { name, email, password } = req.body as RegisterInput;

    // Hash unconditionally so response time doesn't reveal whether the email
    // already existed (timing-based enumeration). Both branches also perform a
    // DB write attempt, keeping the timing profiles close.
    const passwordHash = await hash(password, BCRYPT_ROUNDS);

    try {
        const createUser = (tx: Prisma.TransactionClient) => tx.user.create({
            data: {
                name,
                email,
                passwordHash,
                // Auto-verify in development so local testing can log in immediately
                verified: process.env.NODE_ENV === 'development',
            },
        });

        const durable = outboxEnabled();
        const user = durable ? await prisma.$transaction(async tx => {
            const created = await createUser(tx);
            if (!created.verified) await enqueueAuthEmail(tx, created, 'EMAIL_VERIFY');
            return created;
        }) : await createUser(prisma);

        // Send the verification email for accounts that aren't auto-verified.
        // Fire-and-forget: keeping it OUT of the awaited path preserves both the
        // response latency and the neutral, timing-flat anti-enumeration profile
        // (a slow mail send must not make "new email" distinguishable). Failures
        // are logged, never surfaced — registration still succeeds.
        if (!durable && user && !user.verified) {
            void (async () => {
                try {
                    const token = await issueEmailVerificationToken(user.id);
                    await sendVerificationEmail({ to: user.email, token });
                } catch (mailErr) {
                    console.error('[register] verification email failed:', mailErr);
                }
            })();
        }
    } catch (err) {
        // P2002 = unique violation on email → already registered. Swallow it and
        // return the identical neutral response. Re-throw anything else.
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) {
            throw err;
        }
    }

    return res.status(201).json({ message: NEUTRAL_REGISTER_MESSAGE });
}

// --- Marketing unsubscribe ---
// GET /auth/unsubscribe?u=<userId>&t=<hmac> — the link in marketing mail
// (audit #61). No sign-in needed. Always redirects, and the same way for an
// unknown account, so the link reveals nothing about which ids exist.
export async function unsubscribeMarketing(req: Request, res: Response) {
    const userId = typeof req.query.u === 'string' ? req.query.u : '';
    const token = typeof req.query.t === 'string' ? req.query.t : '';
    const frontend = (process.env.FRONTEND_URL ?? 'http://localhost:3000').split(',')[0]!.trim();
    if (!isValidUnsubscribeToken(userId, token)) return res.redirect(`${frontend}/account?unsubscribed=0`);
    await prisma.user.updateMany({ where: { id: userId }, data: { newsletterOptIn: false } });
    return res.redirect(`${frontend}/account?unsubscribed=1`);
}

// --- Verify email ---
// GET /auth/verify?token=… — clicked from the verification email. Marks the
// account verified, then redirects to the storefront with a result flag.
// Always redirects (never leaks token validity in the body); a bad/expired
// token just lands on ?verified=0. Target is /account (which exists and reads
// the flag) — NOT /login, which has no route and 404'd the whole funnel (FLOW-01).
export async function verifyEmail(req: Request, res: Response) {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const frontend = (process.env.FRONTEND_URL ?? 'http://localhost:3000').split(',')[0]!.trim();

    try {
        await verifyEmailToken(token);
        return res.redirect(`${frontend}/account?verified=1`);
    } catch {
        return res.redirect(`${frontend}/account?verified=0`);
    }
}

// --- Resend verification email ---
// Neutral response (anti-enumeration): always 200 with the same message whether
// or not the email exists or is already verified. A new link is only actually
// issued + sent for a real, still-unverified account. Rate-limited at the route.
const resendVerificationSchema = z.object({ email: emailSchema });
const NEUTRAL_RESEND_MESSAGE = 'If that account exists and still needs verifying, a new link has been sent.';
export async function resendVerification(req: Request, res: Response) {
    const { email } = resendVerificationSchema.parse(req.body); // ZodError → 400

    if (outboxEnabled()) {
        await prisma.$transaction(async tx => {
            const user = await tx.user.findUnique({ where: { email } });
            if (user && !user.verified) await enqueueAuthEmail(tx, user, 'EMAIL_VERIFY');
        });
        return res.status(200).json({ message: NEUTRAL_RESEND_MESSAGE });
    }
    const user = await prisma.user.findUnique({ where: { email } });
    if (user && !user.verified) {
        // Fire-and-forget, mirroring register(): keep the response fast + timing-flat.
        void (async () => {
            try {
                const token = await issueEmailVerificationToken(user.id);
                await sendVerificationEmail({ to: user.email, token });
            } catch (err) {
                console.error('[resend-verification] failed:', err);
            }
        })();
    }

    return res.status(200).json({ message: NEUTRAL_RESEND_MESSAGE });
}

// --- Forgot password ---
// Neutral response (anti-enumeration), same shape as resendVerification:
// always 200 with an identical message whether or not the email is
// registered. A reset token is only actually issued + emailed for a real
// account, and fire-and-forget for the same reason register()'s send is —
// a slow mail send must not make "account exists" distinguishable by timing.
const NEUTRAL_FORGOT_PASSWORD_MESSAGE = 'If that email is registered, a password reset link has been sent.';
export async function forgotPassword(req: Request, res: Response) {
    const { email } = req.body as ForgotPasswordInput;

    if (outboxEnabled()) {
        await prisma.$transaction(async tx => {
            const user = await tx.user.findUnique({ where: { email } });
            if (user) await enqueueAuthEmail(tx, user, 'PASSWORD_RESET');
        });
        return res.status(200).json({ message: NEUTRAL_FORGOT_PASSWORD_MESSAGE });
    }
    const user = await prisma.user.findUnique({ where: { email } });
    if (user) {
        void (async () => {
            try {
                const token = await issuePasswordResetToken(user.id);
                await sendPasswordResetEmail({ to: user.email, token });
            } catch (err) {
                console.error('[forgot-password] failed:', err);
            }
        })();
    }

    return res.status(200).json({ message: NEUTRAL_FORGOT_PASSWORD_MESSAGE });
}

// --- Reset password ---
// Consumes the single-use token, sets the new password, and revokes every
// existing session (see token.service.resetPasswordWithToken). Errors are
// collapsed to one generic message — never reveal whether a token was
// invalid, expired, or already used.
export async function resetPassword(req: Request, res: Response) {
    const { token, password } = req.body as ResetPasswordInput;

    try {
        const passwordHash = await hash(password, BCRYPT_ROUNDS);
        await resetPasswordWithToken(token, passwordHash);
        return res.status(200).json({ message: 'Your password has been reset. Please sign in.' });
    } catch {
        return res.status(400).json({ error: 'That reset link is invalid or has expired. Please request a new one.' });
    }
}

// --- Login ---
export async function login(req: Request, res: Response) {
    const { email, password, totpCode, recoveryCode } = req.body as LoginInput;

    // Per-account brake on top of the per-IP limiter (audit #44). Checked before
    // the lookup, and unknown emails count the same, so it reveals nothing.
    const throttleKey = accountKey('login', email);
    const wait = throttleRemainingMs(throttleKey);
    if (wait > 0) {
        res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
        return res.status(429).json({ error: throttledMessage(wait), code: 'ACCOUNT_THROTTLED' });
    }

    const user = await prisma.user.findUnique({ where: { email } });

    // Always run a full bcrypt comparison, even when the email is unknown, so
    // response time doesn't reveal which emails are registered. The stand-in
    // must be a REAL hash at the same cost: the old literal placeholder was not
    // valid bcrypt and was rejected in ~0 ms versus ~200 ms for a real account.
    const passwordHash = user?.passwordHash ?? await unknownEmailHash();
    const isValid = await verify(password, passwordHash);

    if (!user || !isValid) {
        recordFailure(throttleKey);
        return res.status(401).json({ error: 'Invalid email or password' });
    }

    // Enforce email verification (SEC-04). Until now login issued tokens
    // regardless of `verified`, so the whole verification flow was decorative.
    // Dev auto-verifies on register, so local logins are unaffected.
    if (!user.verified) {
        return res.status(403).json({
            error: 'Please verify your email address before signing in — check your inbox for the verification link.',
            code: 'EMAIL_NOT_VERIFIED',
        });
    }

    // Checked after the password so an attacker learns nothing about an account
    // they cannot sign in to.
    if (user.suspendedAt) {
        return res.status(403).json({ error: 'This account has been suspended. Please contact support.', code: 'ACCOUNT_SUSPENDED' });
    }

    // Second factor, for admin accounts that turned it on. Checked only after the
    // password (so it reveals nothing to someone without credentials) and before
    // any token exists.
    if (user.twoFactorEnabled && (user.role === 'ADMIN' || user.role === 'SUPERADMIN')) {
        if (!totpCode && !recoveryCode) {
            return res.status(403).json({ error: 'A two-factor code is required to sign in.', code: 'TWO_FACTOR_REQUIRED' });
        }
        let ok: boolean;
        try {
            ok = await verifySecondFactor(user, { totpCode, recoveryCode });
        } catch (err) {
            // Fail closed: without the key the code cannot be checked, so nobody gets in on a guess.
            if (err instanceof SecretBoxUnavailableError) {
                return res.status(503).json({ error: 'Two-factor sign-in is temporarily unavailable.', code: 'TWO_FACTOR_UNAVAILABLE' });
            }
            throw err;
        }
        if (!ok) {
            recordFailure(throttleKey);
            return res.status(401).json({ error: 'That verification code is not valid.', code: 'INVALID_TWO_FACTOR_CODE' });
        }
    }

    recordSuccess(throttleKey);
    const { accessToken, refreshTokenPlaintext } = await issueTokenPair(user);

    if (user.role === 'ADMIN' || user.role === 'SUPERADMIN') {
        await writeAuditLog({
            req,
            actorId: user.id,
            event: 'ADMIN_LOGIN',
            targetType: 'User',
            targetId: user.id,
            diff: { role: user.role },
        });
    }

    setSessionCookies(res, refreshTokenPlaintext);

    return res.json({
        accessToken,
        user: { id: user.id, name: user.name, email: user.email, role: user.role, phone: user.phone, newsletterOptIn: user.newsletterOptIn },
    });
}

// --- Refresh token ---
export async function refresh(req: Request, res: Response) {
    const token = req.cookies?.[REFRESH_COOKIE_NAME];

    if (!token) {
        // Drop a stale hint so the storefront stops asking on every page load.
        clearSessionCookies(res);
        return res.status(401).json({ error: 'No refresh token' });
    }

    try {
        const { accessToken, refreshTokenPlaintext, user } = await rotateRefreshToken(token);

        setSessionCookies(res, refreshTokenPlaintext);

        return res.json({
            accessToken,
            user: { id: user.id, name: user.name, email: user.email, role: user.role, phone: user.phone, newsletterOptIn: user.newsletterOptIn },
        });
    } catch (err: unknown) {
        // Clear cookie on any token error
        clearSessionCookies(res);

        const message = err instanceof Error ? err.message : '';
        if (message === 'TOKEN_REUSE_DETECTED') {
            return res.status(401).json({ error: 'Security event detected. Please log in again.' });
        }
        return res.status(401).json({ error: 'Session expired. Please log in again.' });
    }
}

// --- Logout (this device only) ---
// No auth required: possession of the refresh cookie is the proof, and an
// expired access token must never prevent logging out.
export async function logout(req: Request, res: Response) {
    const token = req.cookies?.[REFRESH_COOKIE_NAME];

    if (token) {
        await revokeTokenFamily(token);
    }

    clearSessionCookies(res);
    return res.json({ message: 'Logged out successfully' });
}

// --- Logout everywhere (all devices) ---
export async function logoutAll(req: Request, res: Response) {
    await revokeAllUserTokens(req.user!.userId);
    clearSessionCookies(res);
    return res.json({ message: 'Logged out on all devices' });
}

// --- Get current user (me) ---
export async function getMe(req: Request, res: Response) {
    const user = await prisma.user.findUnique({
        where: { id: req.user!.userId },
        select: {
            id: true, name: true, email: true,
            role: true, verified: true,
            twoFactorEnabled: true, createdAt: true,
            phone: true, newsletterOptIn: true,
        },
    });

    if (!user) return res.status(404).json({ error: 'User not found' });
    return res.json({ user });
}

export async function patchMe(req: Request, res: Response) {
    const { name, phone, newsletterOptIn } = req.body as { name?: string; phone?: string; newsletterOptIn?: boolean };
    const user = await prisma.user.update({
        where: { id: req.user!.userId },
        data: {
            ...(name !== undefined && { name: name.trim() }),
            ...(phone !== undefined && { phone: phone.trim() }),
            ...(newsletterOptIn !== undefined && { newsletterOptIn }),
        },
        select: { id: true, name: true, email: true, role: true, verified: true, createdAt: true, phone: true, newsletterOptIn: true },
    });
    return res.json({ user });
}

// --- Addresses ---

export async function listAddresses(req: Request, res: Response) {
    const addresses = await prisma.address.findMany({
        where: { userId: req.user!.userId },
        orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
    });
    return res.json({ addresses });
}

export async function createAddress(req: Request, res: Response) {
    const { label, line1, line2, city, country, postalCode, isDefault } =
        req.body as { label?: string; line1: string; line2?: string; city: string; country: string; postalCode?: string; isDefault?: boolean };

    const userId = req.user!.userId;

    const address = await prisma.$transaction(async (tx) => {
        if (isDefault) {
            await tx.address.updateMany({ where: { userId }, data: { isDefault: false } });
        }
        return tx.address.create({
            data: { userId, label, line1, line2, city, country, postalCode: postalCode ?? '', isDefault: !!isDefault },
        });
    });

    return res.status(201).json({ address });
}

export async function updateAddress(req: Request, res: Response) {
    const { id } = req.params;
    const userId = req.user!.userId;

    const existing = await prisma.address.findFirst({ where: { id, userId } });
    if (!existing) return res.status(404).json({ error: 'Address not found.' });

    const { label, line1, line2, city, country, postalCode, isDefault } =
        req.body as { label?: string; line1?: string; line2?: string; city?: string; country?: string; postalCode?: string; isDefault?: boolean };
    const address = await prisma.$transaction(async (tx) => {
        if (isDefault) {
            await tx.address.updateMany({ where: { userId }, data: { isDefault: false } });
        }
        return tx.address.update({
            where: { id },
            data: { label, line1, line2, city, country, postalCode, isDefault },
        });
    });

    return res.json({ address });
}

export async function deleteAddress(req: Request, res: Response) {
    const { id } = req.params;
    const userId = req.user!.userId;

    const existing = await prisma.address.findFirst({ where: { id, userId } });
    if (!existing) return res.status(404).json({ error: 'Address not found.' });

    await prisma.address.delete({ where: { id } });
    return res.json({ ok: true });
}
