/** Audit #65: when, and how, a misspelt search is retried. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { publicSearchSchema } from '@aranya/shared';
const db = vi.hoisted(() => ({ raw: vi.fn(), cards: vi.fn() }));
vi.mock('../lib/prisma.js', () => ({ prisma: { $queryRaw: db.raw, blog: { findMany: vi.fn(async () => []) } } }));
vi.mock('./catalog.service.js', () => ({ getProductCards: db.cards }));
import { correctSearchQuery, searchWords } from './search-correction.js';
import { searchPublic } from './search.service.js';
import { encodePageCursor } from './page-query.js';
import { searchIdentity } from './search-query.js';

const empty = () => db.raw.mockResolvedValueOnce([{ total: 0 }]).mockResolvedValueOnce([{ total: 0 }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
const found = () => db.raw.mockResolvedValueOnce([{ total: 1 }]).mockResolvedValueOnce([{ total: 0 }])
    .mockResolvedValueOnce([{ id: 'p1', keys: ['1', '0.1', '3', '0'] }]).mockResolvedValueOnce([]);
beforeEach(() => { vi.resetAllMocks(); db.cards.mockResolvedValue([{ id: 'p1', name: 'Ceylon Cinnamon Quills' }]); });

describe('correctSearchQuery', () => {
    it('swaps only unknown words that have a close catalogue word', async () => {
        db.raw.mockResolvedValueOnce([
            { term: 'black', known: true, closest: 'black' },
            { term: 'peper', known: false, closest: 'pepper' },
            { term: 'xyzzy', known: false, closest: null },
        ]);
        await expect(correctSearchQuery('Black  PEPER xyzzy', 'LOCAL')).resolves.toBe('black pepper xyzzy');
    });
    it('skips the database for short words, numbers and very long queries', async () => {
        await expect(correctSearchQuery('tea 100', 'LOCAL')).resolves.toBeNull();
        await expect(correctSearchQuery('a b c d e f g h i', 'LOCAL')).resolves.toBeNull();
        expect(db.raw).not.toHaveBeenCalled();
        expect(searchWords('Cinnamon, cinnamon!')).toEqual(['cinnamon']);
    });
    it('returns null when nothing changes', async () => {
        db.raw.mockResolvedValueOnce([{ term: 'cinn', known: true, closest: 'cinnamon' }]);
        await expect(correctSearchQuery('cinn', 'LOCAL')).resolves.toBeNull();
    });
});

describe('searchPublic fallback', () => {
    it('retries an empty first page with the corrected query and says what was typed', async () => {
        empty(); db.raw.mockResolvedValueOnce([{ term: 'cinamon', known: false, closest: 'cinnamon' }]); found();
        const result = await searchPublic(publicSearchSchema.parse({ q: 'cinamon' }), 'LOCAL');
        expect(result).toMatchObject({ q: 'cinnamon', correctedFrom: 'cinamon', products: { total: 1 } });
    });
    it('keeps the original empty answer when the correction finds nothing either', async () => {
        empty(); db.raw.mockResolvedValueOnce([{ term: 'cinamon', known: false, closest: 'cinnamon' }]); empty();
        const result = await searchPublic(publicSearchSchema.parse({ q: 'cinamon' }), 'LOCAL');
        expect(result).toMatchObject({ q: 'cinamon', products: { total: 0 } });
        expect(result).not.toHaveProperty('correctedFrom');
    });
    it('never corrects a search with results or a later page', async () => {
        found();
        await expect(searchPublic(publicSearchSchema.parse({ q: 'cinamon' }), 'LOCAL')).resolves.not.toHaveProperty('correctedFrom');
        expect(db.raw).toHaveBeenCalledTimes(4);
        const filters = publicSearchSchema.parse({ q: 'cinamon', resource: 'products' });
        const productCursor = encodePageCursor({ id: 'p0', keys: ['0', '0', '0', '0'] }, searchIdentity(filters, 'LOCAL', 'products'));
        db.raw.mockReset(); empty();
        await expect(searchPublic({ ...filters, productCursor }, 'LOCAL')).resolves.not.toHaveProperty('correctedFrom');
        expect(db.raw).toHaveBeenCalledTimes(3);
    });
});
