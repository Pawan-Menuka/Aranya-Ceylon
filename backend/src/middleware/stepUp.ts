import type { NextFunction, Request, Response } from 'express';
import { verify } from '@node-rs/bcrypt';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { SecretBoxUnavailableError } from '../lib/secret-box.js';
import { verifySecondFactor } from '../services/two-factor.service.js';
import {
    accountKey, recordFailure, recordSuccess, throttleRemainingMs, throttledMessage,
} from '../services/account-throttle.js';

// Step-up for sensitive account actions (pre-production audit #43).
//
// An access token alone (15 minutes, and stealable) must not be enough to enrol
// an authenticator or to change another account's role, suspension or 2FA. The
// acting admin re-enters their password, plus a current code when they have
// two-factor on. The fields are removed from the body afterwards so nothing
// downstream can log or audit them. Mount after requireAuth, inside asyncHandler.

const stepUpSchema = z.object({
    password: z.string().min(1).max(1024),
    totpCode: z.string().trim().regex(/^\d{6}$/).optional(),
    recoveryCode: z.string().trim().min(8).max(40).optional(),
}).passthrough();

export async function requireStepUp(req: Request, res: Response, next: NextFunction) {
    const parsed = stepUpSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
        res.status(400).json({ error: 'Confirm this change with your password.', code: 'STEP_UP_REQUIRED' });
        return;
    }
    const { password, totpCode, recoveryCode } = parsed.data;

    const key = accountKey('step-up', req.user!.userId);
    const wait = throttleRemainingMs(key);
    if (wait > 0) {
        res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
        res.status(429).json({ error: throttledMessage(wait), code: 'ACCOUNT_THROTTLED' });
        return;
    }

    const user = await prisma.user.findUnique({
        where: { id: req.user!.userId },
        select: { id: true, passwordHash: true, twoFactorEnabled: true, twoFactorSecret: true, twoFactorLastStep: true, twoFactorRecoveryCodes: true },
    });
    if (!user) { res.status(401).json({ error: 'Your session has ended. Please sign in again.' }); return; }

    if (!(await verify(password, user.passwordHash))) {
        recordFailure(key);
        res.status(401).json({ error: 'That password is incorrect.', code: 'INVALID_CREDENTIALS' });
        return;
    }
    if (user.twoFactorEnabled) {
        if (!totpCode && !recoveryCode) {
            res.status(403).json({ error: 'Enter the 6-digit code from your authenticator app to confirm.', code: 'TWO_FACTOR_REQUIRED' });
            return;
        }
        let ok: boolean;
        try {
            ok = await verifySecondFactor(user, { totpCode, recoveryCode });
        } catch (err) {
            if (err instanceof SecretBoxUnavailableError) {
                res.status(503).json({ error: 'Two-factor checks are temporarily unavailable.', code: 'TWO_FACTOR_UNAVAILABLE' });
                return;
            }
            throw err;
        }
        if (!ok) {
            recordFailure(key);
            res.status(401).json({ error: 'That verification code is not valid.', code: 'INVALID_TWO_FACTOR_CODE' });
            return;
        }
    }

    recordSuccess(key);
    const body = req.body as Record<string, unknown>;
    delete body.password; delete body.totpCode; delete body.recoveryCode;
    next();
}
