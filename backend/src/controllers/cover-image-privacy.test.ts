import { describe, expect, it, vi } from 'vitest';
import { requestDouble, responseDouble } from '../test/httpDoubles.js';

// Public journal and recipe reads carry the cover URL but never the Cloudinary
// public id, which only the console needs to replace a cover (audit #52).

const calls = vi.hoisted(() => ({ blog: [] as Array<Record<string, unknown>>, recipe: [] as Array<Record<string, unknown>> }));
vi.mock('../lib/prisma.js', () => ({
    prisma: {
        blog: {
            findMany: vi.fn(async (args: Record<string, unknown>) => { calls.blog.push(args); return []; }),
            findUnique: vi.fn(async (args: Record<string, unknown>) => { calls.blog.push(args); return null; }),
        },
        recipe: {
            findMany: vi.fn(async (args: Record<string, unknown>) => { calls.recipe.push(args); return []; }),
            findFirst: vi.fn(async (args: Record<string, unknown>) => { calls.recipe.push(args); return null; }),
        },
    },
}));

import { listPublishedBlogs, getBlogBySlug } from '../services/blog.service.js';
import { listRecipes, getRecipeBySlug } from './recipe.controller.js';

describe('cover image fields on public reads', () => {
    it('the journal list selects the cover URL and not its storage id', async () => {
        await listPublishedBlogs(10);
        const select = calls.blog[0]!.select as Record<string, boolean>;
        expect(select.imageUrl).toBe(true);
        expect(select.imagePublicId).toBeUndefined();
    });

    it('a journal post omits the storage id', async () => {
        await getBlogBySlug('true-cinnamon');
        expect(calls.blog[1]!.omit).toEqual({ imagePublicId: true });
    });

    it('recipe list and detail omit the storage id', async () => {
        await listRecipes(requestDouble({ query: {} }) as never, responseDouble() as never);
        await getRecipeBySlug(requestDouble({ params: { slug: 'kiri-bath' } }) as never, responseDouble() as never);
        expect(calls.recipe.map((args) => args.omit)).toEqual([{ imagePublicId: true }, { imagePublicId: true }]);
    });
});
