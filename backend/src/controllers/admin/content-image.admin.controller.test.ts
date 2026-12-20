import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requestDouble, responseDouble } from '../../test/httpDoubles.js';

// Cover photos for journal posts and recipes (pre-production audit #52).

type Row = { id: string; slug: string; imageUrl: string | null; imagePublicId: string | null };

const state = vi.hoisted(() => ({
    blogs: [] as Row[],
    recipes: [] as Row[],
    uploads: [] as Array<{ folder: string; maxSize: number }>,
    destroyed: [] as string[],
    destroyFails: false,
    updateFails: false,
    storageRejects: false,
    audit: [] as Array<Record<string, unknown>>,
    revalidated: [] as string[][],
}));

vi.mock('../../lib/prisma.js', () => {
    const delegate = (rows: () => Row[]) => ({
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
            const hit = rows().find((r) => r.id === where.id);
            return hit ? { slug: hit.slug, imagePublicId: hit.imagePublicId } : null;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
            if (state.updateFails) throw new Error('db down');
            const hit = rows().find((r) => r.id === where.id)!;
            Object.assign(hit, data);
            return { slug: hit.slug, imageUrl: hit.imageUrl };
        }),
    });
    return { prisma: { blog: delegate(() => state.blogs), recipe: delegate(() => state.recipes) } };
});
vi.mock('../../services/cloudinary.service.js', () => ({
    uploadImage: vi.fn(async (_buffer: Buffer, folder: string, maxSize: number) => {
        if (state.storageRejects) throw Object.assign(new Error('Unknown API key secret_key_value'), { http_code: 401 });
        state.uploads.push({ folder, maxSize });
        const n = state.uploads.length;
        return { url: `https://res.cloudinary.com/demo/new-${n}.webp`, publicId: `${folder}/new-${n}`, width: 1, height: 1, format: 'webp' };
    }),
    deleteImage: vi.fn(async (publicId: string) => { if (state.destroyFails) throw new Error('cloudinary down'); state.destroyed.push(publicId); }),
}));
vi.mock('../../services/audit.service.js', () => ({ writeAuditLog: vi.fn(async (e: Record<string, unknown>) => { state.audit.push(e); }) }));
vi.mock('../../lib/revalidate.js', () => ({ revalidateFrontend: vi.fn(async (paths: string[]) => { state.revalidated.push(paths); }) }));

import { uploadBlogImage, removeBlogImage, uploadRecipeImage, removeRecipeImage } from './content-image.admin.controller.js';

const file = { buffer: Buffer.from([0xff, 0xd8, 0xff]), originalname: 'cover.jpg' };
const run = async (fn: (req: never, res: never) => Promise<void>, req: object) => {
    const res = responseDouble<Record<string, any>>(); // eslint-disable-line @typescript-eslint/no-explicit-any
    await fn(requestDouble(req) as never, res as never);
    return res;
};

beforeEach(() => {
    state.blogs = [
        { id: 'b1', slug: 'true-cinnamon', imageUrl: null, imagePublicId: null },
        { id: 'b2', slug: 'pepper', imageUrl: 'https://res.cloudinary.com/demo/old.webp', imagePublicId: 'aranya-ceylon/journal/old' },
    ];
    state.recipes = [{ id: 'r1', slug: 'kiri-bath', imageUrl: 'https://res.cloudinary.com/demo/r-old.webp', imagePublicId: 'aranya-ceylon/recipes/old' }];
    state.uploads = []; state.destroyed = []; state.destroyFails = false; state.updateFails = false; state.storageRejects = false;
    state.audit = []; state.revalidated = [];
});

describe('uploading a cover photo', () => {
    it('stores the URL on the post, audits it and refreshes the journal pages', async () => {
        const res = await run(uploadBlogImage, { params: { id: 'b1' }, file });
        expect(res.statusCode).toBe(201);
        expect(res.body).toEqual({ imageUrl: 'https://res.cloudinary.com/demo/new-1.webp' });
        expect(state.blogs[0]).toMatchObject({ imageUrl: res.body.imageUrl, imagePublicId: 'aranya-ceylon/journal/new-1' });
        // Covers run full-width, so they keep more pixels than product shots.
        expect(state.uploads).toEqual([{ folder: 'aranya-ceylon/journal', maxSize: 2000 }]);
        expect(state.destroyed).toEqual([]);
        expect(state.audit[0]).toMatchObject({ event: 'BLOG_UPDATE', targetType: 'Blog', targetId: 'b1', diff: { image: 'uploaded' } });
        expect(state.revalidated[0]).toEqual(expect.arrayContaining(['/journal', '/journal/true-cinnamon']));
    });

    it('replacing a cover deletes the old file from storage', async () => {
        const res = await run(uploadBlogImage, { params: { id: 'b2' }, file });
        expect(res.statusCode).toBe(201);
        expect(state.destroyed).toEqual(['aranya-ceylon/journal/old']);
        expect(state.audit[0]).toMatchObject({ diff: { image: 'replaced', storageCleaned: true } });
    });

    it('works the same for recipes, in their own folder and pages', async () => {
        const res = await run(uploadRecipeImage, { params: { id: 'r1' }, file });
        expect(res.statusCode).toBe(201);
        expect(state.recipes[0]!.imagePublicId).toBe('aranya-ceylon/recipes/new-1');
        expect(state.destroyed).toEqual(['aranya-ceylon/recipes/old']);
        expect(state.audit[0]).toMatchObject({ event: 'RECIPE_UPDATE', targetType: 'Recipe' });
        expect(state.revalidated[0]).toEqual(expect.arrayContaining(['/recipes', '/recipes/kiri-bath']));
    });

    it('rejects a request with no file, and an unknown record before uploading anything', async () => {
        expect((await run(uploadBlogImage, { params: { id: 'b1' } })).statusCode).toBe(400);
        expect((await run(uploadRecipeImage, { params: { id: 'nope' }, file })).statusCode).toBe(404);
        expect(state.uploads).toHaveLength(0);
    });

    it('answers 502 with a plain message when image storage refuses the upload, and logs no key', async () => {
        state.storageRejects = true;
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = await run(uploadBlogImage, { params: { id: 'b2' }, file });
        expect(res.statusCode).toBe(502);
        expect(res.body.error).toMatch(/image service did not accept/);
        expect(state.blogs[1]!.imagePublicId).toBe('aranya-ceylon/journal/old');
        expect(state.audit).toHaveLength(0);
        expect(JSON.stringify(error.mock.calls)).not.toContain('secret_key_value');
        error.mockRestore();
    });

    it('removes the new file again when the database write fails', async () => {
        state.updateFails = true;
        await expect(run(uploadBlogImage, { params: { id: 'b2' }, file })).rejects.toThrow('db down');
        expect(state.destroyed).toEqual(['aranya-ceylon/journal/new-1']); // the old cover is untouched
        expect(state.blogs[1]!.imagePublicId).toBe('aranya-ceylon/journal/old');
        expect(state.audit).toHaveLength(0);
    });

    it('still succeeds when the old file cannot be cleaned up, and says so without naming it', async () => {
        state.destroyFails = true;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const res = await run(uploadBlogImage, { params: { id: 'b2' }, file });
        expect(res.statusCode).toBe(201);
        expect(state.audit[0]).toMatchObject({ diff: { storageCleaned: false } });
        expect(warn.mock.calls.flat().join(' ')).not.toContain('journal/old');
        warn.mockRestore();
    });
});

describe('removing a cover photo', () => {
    it('clears the cover, deletes the file and audits it', async () => {
        const res = await run(removeBlogImage, { params: { id: 'b2' } });
        expect(res.body).toEqual({ imageUrl: null, storageCleaned: true });
        expect(state.blogs[1]).toMatchObject({ imageUrl: null, imagePublicId: null });
        expect(state.destroyed).toEqual(['aranya-ceylon/journal/old']);
        expect(state.audit[0]).toMatchObject({ event: 'BLOG_UPDATE', diff: { image: 'removed' } });
    });

    it('is a no-op for storage when there was no cover, and 404s for an unknown recipe', async () => {
        expect((await run(removeBlogImage, { params: { id: 'b1' } })).body).toEqual({ imageUrl: null, storageCleaned: true });
        expect(state.destroyed).toEqual([]);
        expect((await run(removeRecipeImage, { params: { id: 'nope' } })).statusCode).toBe(404);
    });
});
