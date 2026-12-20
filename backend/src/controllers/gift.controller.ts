import type { Request, Response } from 'express';
import type { GiftSet, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { BlogStatus } from '@prisma/client';

// Gift sets are backed by a DRAFT product whose slug is `gift-<giftSlug>` (see
// prisma/seed-gifts.ts). We attach that product's id + variants to each gift so
// the storefront can add it to the cart and check out through the normal
// product pipeline. Backing product missing (not yet seeded) → productId null,
// and the gift simply isn't purchasable yet (graceful).
type BackingProduct = Prisma.ProductGetPayload<{ include: { variants: true } }>;

// Every backing product has the `gift-` prefix, so they can be read alongside
// the gift sets instead of after them (audit #63: one fewer ~90 ms round trip).
function backingProducts() {
    return prisma.product.findMany({ where: { slug: { startsWith: 'gift-' } }, include: { variants: true } });
}

function attachBackingProducts<T extends GiftSet>(gifts: T[], products: BackingProduct[]) {
    if (gifts.length === 0) return [];
    const slugToGift = new Map(gifts.map((g) => [`gift-${g.slug}`, g.slug]));
    const byGiftSlug = new Map<string, (typeof products)[number]>();
    for (const p of products) {
        const giftSlug = slugToGift.get(p.slug);
        if (giftSlug) byGiftSlug.set(giftSlug, p);
    }
    return gifts.map((g) => {
        const p = byGiftSlug.get(g.slug);
        return { ...g, productId: p?.id ?? null, variants: p?.variants ?? [] };
    });
}

export async function listGifts(req: Request, res: Response) {
    const featured = req.query.featured === 'true' ? true : undefined;

    const [gifts, products] = await Promise.all([prisma.giftSet.findMany({
        where: {
            status: BlogStatus.PUBLISHED,
            ...(featured !== undefined && { featured }),
        },
        orderBy: [{ featured: 'desc' }, { createdAt: 'asc' }],
        take: 100,
    }), backingProducts()]);

    res.json({ gifts: attachBackingProducts(gifts, products) });
}
