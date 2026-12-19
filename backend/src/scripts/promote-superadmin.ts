import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { prisma } from '../lib/prisma.js';
import { revokeAllUserTokens } from '../services/token.service.js';
import { writeAuditLog } from '../services/audit.service.js';

// Make an existing account SUPERADMIN (pre-production audit #42).
//
// User management and 2FA resets are SUPERADMIN-only, and nothing else can
// create the first one. This promotes an account that already exists and has
// verified its email: register on the site first, then run
//
//   locally:     pnpm --filter @aranya/backend promote-superadmin you@example.com
//   production:  node dist/scripts/promote-superadmin.js you@example.com
//
// No password ever passes through the command line or the environment. It asks
// you to type the email again before changing anything (`--yes` skips that for
// a scripted run), ends the account's sessions so the new role takes effect,
// and writes a USER_ROLE_CHANGE audit row. Promote two people, so one can
// always reset the other's two-factor.

export type PromoteOutcome =
    | { status: 'promoted'; from: string }
    | { status: 'already' }
    | { status: 'refused'; reason: string };

export async function promoteToSuperadmin(rawEmail: string): Promise<PromoteOutcome> {
    const email = rawEmail.trim().toLowerCase();
    const user = await prisma.user.findUnique({
        where: { email },
        select: { id: true, role: true, verified: true, suspendedAt: true },
    });
    if (!user) return { status: 'refused', reason: `No account uses ${email}. Register it on the site first.` };
    if (!user.verified) return { status: 'refused', reason: `${email} has not verified its email yet.` };
    if (user.suspendedAt) return { status: 'refused', reason: `${email} is suspended. Reinstate it first.` };
    if (user.role === 'SUPERADMIN') return { status: 'already' };

    await prisma.user.update({ where: { id: user.id }, data: { role: 'SUPERADMIN' } });
    // Existing sessions carry the old role in their access token.
    await revokeAllUserTokens(user.id);
    await writeAuditLog({
        event: 'USER_ROLE_CHANGE', targetType: 'User', targetId: user.id,
        diff: { from: user.role, to: 'SUPERADMIN', via: 'promote-superadmin script' },
    });
    return { status: 'promoted', from: user.role };
}

async function main(args: string[]): Promise<number> {
    const email = args.find(arg => !arg.startsWith('--'));
    if (!email) {
        console.error('Usage: promote-superadmin <email> [--yes]');
        return 1;
    }
    if (!args.includes('--yes')) {
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        const typed = await prompt.question(`Make ${email.trim().toLowerCase()} a SUPERADMIN? Type the email again to confirm: `);
        prompt.close();
        if (typed.trim().toLowerCase() !== email.trim().toLowerCase()) {
            console.error('The emails did not match. Nothing was changed.');
            return 1;
        }
    }
    const outcome = await promoteToSuperadmin(email);
    if (outcome.status === 'refused') { console.error(outcome.reason); return 1; }
    if (outcome.status === 'already') { console.log('That account is already a SUPERADMIN. Nothing was changed.'); return 0; }
    console.log(`Done: the account is now SUPERADMIN (was ${outcome.from}). Its sessions were ended, so it must sign in again.`);
    return 0;
}

if (typeof require !== 'undefined' && require.main === module) {
    void main(process.argv.slice(2))
        .then(code => { process.exitCode = code; })
        .catch(() => { console.error('[promote-superadmin] failed; nothing reported as changed.'); process.exitCode = 1; })
        .finally(() => prisma.$disconnect());
}
