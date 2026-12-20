import type { Request, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { auditPublicMutation } from '../../lib/audit-public-mutation.js';
import { publicMutation } from '../../lib/public-mutation.js';
import { uploadImage, deleteImage } from '../../services/cloudinary.service.js';

// Cover photos for journal posts and recipes (pre-production audit #52).
// One image per record: uploading replaces the cover, and the replaced file is
// removed from Cloudinary. The row is the source of truth, so a failed
// Cloudinary cleanup is logged and never fails the request.

type Kind = 'blog' | 'recipe';
type Cover = { slug: string; imagePublicId: string | null };

const KINDS = {
    blog: {
        folder: 'aranya-ceylon/journal',
        event: 'BLOG_UPDATE' as const,
        targetType: 'Blog',
        missing: 'Blog not found',
        paths: (slug: string) => ['/', '/journal', '/search', `/journal/${slug}`],
    },
    recipe: {
        folder: 'aranya-ceylon/recipes',
        event: 'RECIPE_UPDATE' as const,
        targetType: 'Recipe',
        missing: 'Recipe not found',
        paths: (slug: string) => ['/recipes', '/search', `/recipes/${slug}`],
    },
};

const coverSelect = { slug: true, imagePublicId: true } as const;

function findCover(kind: Kind, id: string): Promise<Cover | null> {
    return kind === 'blog'
        ? prisma.blog.findUnique({ where: { id }, select: coverSelect })
        : prisma.recipe.findUnique({ where: { id }, select: coverSelect });
}

// Swap the stored cover and return the publicId it replaced, read in the same
// write so the file deleted afterwards is the one this request displaced.
function setCover(kind: Kind, id: string, imageUrl: string | null, imagePublicId: string | null) {
    return publicMutation(async (tx) => {
        const before = kind === 'blog'
            ? await tx.blog.findUnique({ where: { id }, select: coverSelect })
            : await tx.recipe.findUnique({ where: { id }, select: coverSelect });
        if (!before) return null;
        const data = { imageUrl, imagePublicId };
        const after = kind === 'blog'
            ? await tx.blog.update({ where: { id }, data, select: { slug: true, imageUrl: true } })
            : await tx.recipe.update({ where: { id }, data, select: { slug: true, imageUrl: true } });
        return { replaced: before.imagePublicId, slug: after.slug, imageUrl: after.imageUrl };
    }, (result) => result ? KINDS[kind].paths(result.slug) : []);
}

// Also used when a post or recipe is deleted, so its cover does not linger in storage.
export async function removeFromStorage(publicId: string | null): Promise<boolean> {
    if (!publicId) return true;
    try { await deleteImage(publicId); return true; } catch {
        console.warn('[images] Could not remove a cover image from storage.');
        return false;
    }
}

function uploader(kind: Kind) {
    return async (req: Request, res: Response) => {
        const id = req.params.id!;
        const cfg = KINDS[kind];
        if (!req.file) { res.status(400).json({ error: 'No image provided' }); return; }
        // Check the record before spending a Cloudinary upload on it.
        if (!(await findCover(kind, id))) { res.status(404).json({ error: cfg.missing }); return; }

        let uploaded;
        try {
            uploaded = await uploadImage(req.file.buffer, cfg.folder, 2000);
        } catch (error) {
            // Storage refused it (bad credentials, outage). Say so rather than a bare 500;
            // log only the status code, since Cloudinary's message can echo the API key.
            console.error('[images] Image storage rejected a cover upload.', { httpCode: (error as { http_code?: number }).http_code });
            res.status(502).json({ error: 'The image service did not accept the upload. Try again, or check the Cloudinary settings.' });
            return;
        }
        let result;
        try {
            result = await setCover(kind, id, uploaded.url, uploaded.publicId);
        } catch (error) {
            await removeFromStorage(uploaded.publicId);
            throw error;
        }
        if (!result) {
            // Deleted while the upload was in flight.
            await removeFromStorage(uploaded.publicId);
            res.status(404).json({ error: cfg.missing });
            return;
        }
        const storageCleaned = await removeFromStorage(result.replaced);

        await auditPublicMutation({
            req, event: cfg.event, targetType: cfg.targetType, targetId: id,
            diff: { image: result.replaced ? 'replaced' : 'uploaded', storageCleaned },
        }, cfg.paths(result.slug));

        res.status(201).json({ imageUrl: result.imageUrl });
    };
}

function remover(kind: Kind) {
    return async (req: Request, res: Response) => {
        const id = req.params.id!;
        const cfg = KINDS[kind];
        const result = await setCover(kind, id, null, null);
        if (!result) { res.status(404).json({ error: cfg.missing }); return; }
        const storageCleaned = await removeFromStorage(result.replaced);

        await auditPublicMutation({
            req, event: cfg.event, targetType: cfg.targetType, targetId: id,
            diff: { image: 'removed', storageCleaned },
        }, cfg.paths(result.slug));

        res.json({ imageUrl: null, storageCleaned });
    };
}

export const uploadBlogImage = uploader('blog');
export const removeBlogImage = remover('blog');
export const uploadRecipeImage = uploader('recipe');
export const removeRecipeImage = remover('recipe');
