import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = { id: string; email: string; role: string; verified: boolean; suspendedAt: Date | null };
const state = vi.hoisted(() => ({ users: [] as Row[], revoked: [] as string[], audit: [] as Array<Record<string, unknown>> }));

vi.mock('../lib/prisma.js', () => ({
    prisma: {
        user: {
            findUnique: vi.fn(async ({ where }: { where: { email: string } }) => {
                const row = state.users.find(u => u.email === where.email);
                return row ? { ...row } : null;
            }),
            update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
                const row = state.users.find(u => u.id === where.id)!;
                Object.assign(row, data);
                return { ...row };
            }),
        },
    },
}));
vi.mock('../services/token.service.js', () => ({ revokeAllUserTokens: vi.fn(async (id: string) => { state.revoked.push(id); }) }));
vi.mock('../services/audit.service.js', () => ({ writeAuditLog: vi.fn(async (entry: Record<string, unknown>) => { state.audit.push(entry); }) }));

import { promoteToSuperadmin } from './promote-superadmin.js';

beforeEach(() => {
    state.users = [
        { id: 'u1', email: 'owner@example.com', role: 'CUSTOMER', verified: true, suspendedAt: null },
        { id: 'u2', email: 'new@example.com', role: 'CUSTOMER', verified: false, suspendedAt: null },
        { id: 'u3', email: 'gone@example.com', role: 'ADMIN', verified: true, suspendedAt: new Date() },
        { id: 'u4', email: 'boss@example.com', role: 'SUPERADMIN', verified: true, suspendedAt: null },
    ];
    state.revoked = []; state.audit = [];
});

describe('promote-superadmin (audit #42)', () => {
    it('promotes a verified account, matched case-insensitively, ends its sessions and audits it', async () => {
        expect(await promoteToSuperadmin('  Owner@Example.com ')).toEqual({ status: 'promoted', from: 'CUSTOMER' });
        expect(state.users[0]!.role).toBe('SUPERADMIN');
        expect(state.revoked).toEqual(['u1']);
        expect(state.audit).toEqual([expect.objectContaining({
            event: 'USER_ROLE_CHANGE', targetId: 'u1', diff: { from: 'CUSTOMER', to: 'SUPERADMIN', via: 'promote-superadmin script' },
        })]);
    });

    it('refuses unknown, unverified and suspended accounts without changing anything', async () => {
        for (const email of ['nobody@example.com', 'new@example.com', 'gone@example.com']) {
            expect((await promoteToSuperadmin(email)).status).toBe('refused');
        }
        expect(state.users.map(u => u.role)).toEqual(['CUSTOMER', 'CUSTOMER', 'ADMIN', 'SUPERADMIN']);
        expect(state.revoked).toEqual([]);
        expect(state.audit).toEqual([]);
    });

    it('is a no-op for an existing SUPERADMIN', async () => {
        expect(await promoteToSuperadmin('boss@example.com')).toEqual({ status: 'already' });
        expect(state.revoked).toEqual([]);
        expect(state.audit).toEqual([]);
    });
});
