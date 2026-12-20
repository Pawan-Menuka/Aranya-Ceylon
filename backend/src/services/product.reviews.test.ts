/**
 * Pre-production audit #56: GET /products/:slug sent each approved review's
 * user id, order id and full name. It now sends only the public fields and the
 * same "Amara W." label the /reviews endpoint uses.
 * Audit #63: the relations are read side by side through the unique slug.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const findFirst = vi.fn();
const reviewFindMany = vi.fn();
const aggregate = vi.fn();
const variantFindMany = vi.fn();
const imageFindMany = vi.fn();
vi.mock('../lib/prisma.js', () => ({
    prisma: {
        product: { findFirst: (args: unknown) => findFirst(args) },
        variant: { findMany: (args: unknown) => variantFindMany(args) },
        productImage: { findMany: (args: unknown) => imageFindMany(args) },
        review: { findMany: (args: unknown) => reviewFindMany(args), aggregate: (args: unknown) => aggregate(args) },
    },
}));

import { getProductBySlug } from './product.service.js';

beforeEach(() => {
    vi.clearAllMocks();
    variantFindMany.mockResolvedValue([{ id: 'v1', weight: 100 }]);
    imageFindMany.mockResolvedValue([{ id: 'i1', position: 0 }]);
    reviewFindMany.mockResolvedValue([]);
    aggregate.mockResolvedValue({ _avg: { rating: null } });
});

describe('getProductBySlug review projection (audit #56)', () => {
    it('selects only public review fields and shortens the reviewer name', async () => {
        findFirst.mockResolvedValueOnce({ id: 'p1', slug: 'whole-cloves' });
        reviewFindMany.mockResolvedValueOnce([{ id: 'r1', rating: 5, title: 'Lovely', body: 'Fresh.', createdAt: new Date(0), user: { name: 'Amara Wijesinghe' } }]);
        const product = await getProductBySlug('whole-cloves', 'INTERNATIONAL');

        const select = reviewFindMany.mock.calls[0]![0].select;
        expect(Object.keys(select).sort()).toEqual(['body', 'createdAt', 'id', 'rating', 'title', 'user']);
        expect(select.user).toEqual({ select: { name: true } });
        expect(product!.reviews).toEqual([{ id: 'r1', rating: 5, title: 'Lovely', body: 'Fresh.', createdAt: new Date(0), user: { name: 'Amara W.' } }]);
        expect(JSON.stringify(product)).not.toMatch(/Wijesinghe|userId|orderId/);
    });

    it('returns null for an unknown product', async () => {
        findFirst.mockResolvedValueOnce(null);
        await expect(getProductBySlug('missing', 'LOCAL')).resolves.toBeNull();
    });
});

describe('getProductBySlug round trips (audit #63)', () => {
    it('reads every relation in parallel, scoped to the same active, in-market slug', async () => {
        let pending = 0, peak = 0;
        const slow = <T>(value: T) => async () => { pending++; peak = Math.max(peak, pending); await new Promise(r => setTimeout(r, 5)); pending--; return value; };
        findFirst.mockImplementationOnce(slow({ id: 'p1', slug: 'whole-cloves', category: { id: 'c1' }, _count: { reviews: 2, orderItems: 0 } }));
        variantFindMany.mockImplementationOnce(slow([{ id: 'v1' }]));
        imageFindMany.mockImplementationOnce(slow([{ id: 'i1' }]));
        reviewFindMany.mockImplementationOnce(slow([]));
        aggregate.mockImplementationOnce(slow({ _avg: { rating: 4.25 } }));

        const product = await getProductBySlug('whole-cloves', 'LOCAL');
        expect(peak).toBe(5);
        const where = { slug: 'whole-cloves', status: 'ACTIVE', market: { in: ['LOCAL', 'BOTH'] } };
        expect(findFirst.mock.calls[0]![0].where).toEqual(where);
        expect(variantFindMany.mock.calls[0]![0].where).toEqual({ market: { in: ['LOCAL', 'BOTH'] }, product: where });
        expect(imageFindMany.mock.calls[0]![0].where).toEqual({ product: where });
        expect(reviewFindMany.mock.calls[0]![0].where).toEqual({ moderationStatus: 'APPROVED', product: where });
        expect(aggregate.mock.calls[0]![0].where).toEqual({ moderationStatus: 'APPROVED', product: where });
        expect(product).toMatchObject({ id: 'p1', variants: [{ id: 'v1' }], images: [{ id: 'i1' }], reviews: [], ratingAvg: 4.3,
            category: { id: 'c1' }, _count: { reviews: 2, orderItems: 0 } });
    });

    it('reports a 0 rating when no review is approved', async () => {
        findFirst.mockResolvedValueOnce({ id: 'p1' });
        await expect(getProductBySlug('whole-cloves', 'LOCAL')).resolves.toMatchObject({ ratingAvg: 0 });
    });
});
