// Audit #65/#66 on real PostgreSQL: pg_trgm corrects misspelt searches, and
// the declared search indexes exist after migrations.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { publicSearchSchema } from '@aranya/shared';
import { searchPublic } from '../../services/search.service.js';
import { assertIntegrationDatabase, prisma, resetIntegrationDatabase } from './helpers.js';

const search = (q: string, market: 'LOCAL' | 'INTERNATIONAL' = 'INTERNATIONAL') =>
    searchPublic(publicSearchSchema.parse({ q }), market) as Promise<Awaited<ReturnType<typeof searchPublic>> & { correctedFrom?: string }>;

beforeEach(async () => {
    assertIntegrationDatabase(); await resetIntegrationDatabase();
    const category = await prisma.category.create({ data: { name: 'Whole Spices', slug: 'whole-spices' } });
    const product = (name: string, slug: string, market: 'BOTH' | 'LOCAL' = 'BOTH', status: 'ACTIVE' | 'DRAFT' = 'ACTIVE') =>
        prisma.product.create({ data: { name, slug, description: `${name} from Sri Lanka.`, categoryId: category.id, status, market } });
    await product('Ceylon Cinnamon Quills', 'cinnamon-quills');
    await product('Ground Turmeric', 'ground-turmeric', 'LOCAL');
    await product('Malabar Black Pepper', 'black-pepper');
    await product('Secret Saffron', 'secret-saffron', 'BOTH', 'DRAFT');
});
afterAll(async () => { await resetIntegrationDatabase(); await prisma.$disconnect(); });

describe('misspelt search correction (audit #65)', () => {
    it('answers a misspelling with the corrected results and names what was typed', async () => {
        const result = await search('cinamon');
        expect(result).toMatchObject({ q: 'cinnamon', correctedFrom: 'cinamon', products: { total: 1 } });
        expect(result.products.items.map(item => item.slug)).toEqual(['cinnamon-quills']);
        await expect(search('black peper')).resolves.toMatchObject({ q: 'black pepper', correctedFrom: 'black peper' });
    });
    it('only corrects towards products the market can buy', async () => {
        await expect(search('tumeric', 'LOCAL')).resolves.toMatchObject({ q: 'turmeric', correctedFrom: 'tumeric', products: { total: 1 } });
        await expect(search('tumeric', 'INTERNATIONAL')).resolves.toMatchObject({ q: 'tumeric', products: { total: 0 } });
        const draft = await search('safron');
        expect(draft.correctedFrom).toBeUndefined();
        expect(draft.products.total).toBe(0);
    });
    it('leaves real words, prefixes and nonsense alone', async () => {
        for (const q of ['cinnamon', 'cinn', 'xyzzy']) expect((await search(q)).correctedFrom).toBeUndefined();
        expect((await search('cinn')).products.total).toBe(1);
    });
});

describe('declared search indexes (audit #66)', () => {
    it('exist after migrate deploy', async () => {
        const rows = await prisma.$queryRaw<Array<{ indexname: string; indexdef: string }>>`
            SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'Product' AND indexname IN ('Product_searchVector_idx', 'Product_name_trgm_idx') ORDER BY indexname`;
        expect(rows.map(row => row.indexname)).toEqual(['Product_name_trgm_idx', 'Product_searchVector_idx']);
        expect(rows[0]!.indexdef).toMatch(/USING gin \(name gin_trgm_ops\)/);
        expect(rows[1]!.indexdef).toMatch(/USING gin \("searchVector"\)/);
    });
});
