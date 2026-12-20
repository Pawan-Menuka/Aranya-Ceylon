import { Prisma, type Market } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

// Audit #65: "cinamon", "tumeric" or "peper" found nothing. When a search has
// no results at all, each misspelt word is swapped for the closest word in the
// live catalogue's own vocabulary (product names, categories, flavours), using
// pg_trgm similarity. Typos measured 0.44–0.70; unrelated words ≤ 0.33.
export const CORRECTION_SIMILARITY = 0.4;
const MIN_LENGTH = 4;
const MAX_WORDS = 8;

export function searchWords(q: string): string[] {
    return [...new Set(q.toLocaleLowerCase('en').match(/[\p{L}\p{N}]+/gu) ?? [])];
}

export function buildCorrectionQuery(terms: string[], market: Market) {
    return Prisma.sql`WITH vocab AS (
        SELECT DISTINCT w FROM "Product" p JOIN "Category" c ON c.id = p."categoryId",
            regexp_split_to_table(lower(concat_ws(' ', p.name, c.name, array_to_string(p.flavour, ' '))), '[^[:alnum:]]+') AS w
        WHERE p.status = 'ACTIVE' AND p.market IN (${market}::"Market", 'BOTH'::"Market") AND length(w) >= 3
    )
    SELECT t.term,
        EXISTS (SELECT 1 FROM vocab WHERE starts_with(vocab.w, t.term)) AS "known",
        (SELECT vocab.w FROM vocab WHERE similarity(vocab.w, t.term) >= ${CORRECTION_SIMILARITY}
            ORDER BY similarity(vocab.w, t.term) DESC, vocab.w LIMIT 1) AS "closest"
    FROM (VALUES ${Prisma.join(terms.map(term => Prisma.sql`(${term})`))}) AS t(term)`;
}

/** The corrected query, or null when no word needs (or has) a correction. */
export async function correctSearchQuery(q: string, market: Market): Promise<string | null> {
    const words = searchWords(q);
    if (words.length === 0 || words.length > MAX_WORDS) return null;
    const terms = words.filter(word => word.length >= MIN_LENGTH && !/^\p{N}+$/u.test(word));
    if (terms.length === 0) return null;
    const rows = await prisma.$queryRaw<Array<{ term: string; known: boolean; closest: string | null }>>(buildCorrectionQuery(terms, market));
    const swap = new Map(rows.filter(row => !row.known && row.closest && row.closest !== row.term).map(row => [row.term, row.closest!]));
    return swap.size ? words.map(word => swap.get(word) ?? word).join(' ') : null;
}
