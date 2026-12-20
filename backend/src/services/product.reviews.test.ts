/**
 * Pre-production audit #56: GET /products/:slug sent each approved review's
 * user id, order id and full name. It now sends only the public fields and the
 * same "Amara W." label the /reviews endpoint uses.
 */
import { describe, it, expect, vi } from 'vitest';

const findFirst = vi.fn();
vi.mock('../lib/prisma.js', () => ({
    prisma: { product: { findFirst: (args: unknown) => findFirst(args) }, review: { groupBy: async () => [] } },
}));

import { getProductBySlug } from './product.service.js';

describe('getProductBySlug review projection (audit #56)', () => {
    it('selects only public review fields and shortens the reviewer name', async () => {
        findFirst.mockResolvedValueOnce({
            id: 'p1', slug: 'whole-cloves',
            reviews: [{ id: 'r1', rating: 5, title: 'Lovely', body: 'Fresh.', createdAt: new Date(0), user: { name: 'Amara Wijesinghe' } }],
        });
        const product = await getProductBySlug('whole-cloves', 'INTERNATIONAL');

        const select = findFirst.mock.calls[0]![0].include.reviews.select;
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
