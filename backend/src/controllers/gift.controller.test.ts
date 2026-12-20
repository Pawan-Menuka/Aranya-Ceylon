/** Audit #63: gift sets and their backing products are read side by side. */
import { describe, it, expect, vi } from 'vitest';
import type { Request, Response } from 'express';

const giftFindMany = vi.fn();
const productFindMany = vi.fn();
vi.mock('../lib/prisma.js', () => ({
    prisma: { giftSet: { findMany: (a: unknown) => giftFindMany(a) }, product: { findMany: (a: unknown) => productFindMany(a) } },
}));

import { listGifts } from './gift.controller.js';

describe('listGifts', () => {
    it('starts both reads together and attaches each gift to its own backing product', async () => {
        let resolveGifts!: (v: unknown) => void;
        giftFindMany.mockReturnValueOnce(new Promise(r => { resolveGifts = r; }));
        productFindMany.mockResolvedValueOnce([
            { id: 'p-classic', slug: 'gift-classic', variants: [{ id: 'v1' }] },
            { id: 'p-other', slug: 'gift-unpublished', variants: [{ id: 'v2' }] },
        ]);
        const json = vi.fn();
        const done = listGifts({ query: {} } as unknown as Request, { json } as unknown as Response);
        await Promise.resolve();
        expect(productFindMany).toHaveBeenCalledWith({ where: { slug: { startsWith: 'gift-' } }, include: { variants: true } });
        resolveGifts([{ slug: 'classic', name: 'Classic' }, { slug: 'curry', name: 'Curry' }]);
        await done;
        expect(json).toHaveBeenCalledWith({ gifts: [
            { slug: 'classic', name: 'Classic', productId: 'p-classic', variants: [{ id: 'v1' }] },
            { slug: 'curry', name: 'Curry', productId: null, variants: [] },
        ] });
    });
});
