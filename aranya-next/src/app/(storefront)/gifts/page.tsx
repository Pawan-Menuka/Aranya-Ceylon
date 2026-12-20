import type { Metadata } from "next";
import { resolveMarket } from "@/lib/market";
import { GIFTS } from "@/lib/gifts-demo";
import { liveSeparately, type GiftSet } from "@/lib/gifts-data";
import { getProductCardsByName } from "@/lib/api/products";
import { unstable_rethrow } from "next/navigation";
import { fromBackendMarket } from "@/lib/money";
import { DEMO_MODE } from "@/lib/demo";
import { fetchGifts } from "@/lib/api/gifts";
import { SiteChrome } from "@/components/SiteChrome";
import { GiftsClient } from "@/components/marketing/GiftsClient";

export const metadata: Metadata = {
  title: "Gift Sets",
  description:
    "Curated boxes of single-origin Ceylon spice — hand-wrapped, ribboned and ready to give. Optional gift wrapping, a handwritten note card, shipped worldwide.",
  alternates: { canonical: "/gifts" },
};

export const revalidate = 3600;

// Price each set's contents from the live catalogue so "Save X%" is real
// (audit #59). Any failure just means no saving is shown.
async function withLiveSavings(gifts: GiftSet[]): Promise<GiftSet[]> {
  const names = [...new Set(gifts.flatMap((g) => g.contents))];
  if (!names.length) return gifts;
  try {
    // The lookup accepts at most 40 names per request.
    const batches = Array.from({ length: Math.ceil(names.length / 40) }, (_, i) => names.slice(i * 40, i * 40 + 40));
    const results = await Promise.all(batches.map((batch) => getProductCardsByName(batch)));
    const market = fromBackendMarket(results[0].market);
    const cards = results.flatMap((r) => r.products);
    return gifts.map((g) => {
      const total = liveSeparately(g, cards, market);
      return total === undefined ? g : { ...g, separately: { [market]: total } };
    });
  } catch (error) {
    unstable_rethrow(error); // Next's own render signals must still propagate
    return gifts;
  }
}

export default async function GiftsPage() {
  const market = await resolveMarket();
  // Demo gift sets only in demo mode: never invented boxes on the live shop (audit #50).
  const live = await fetchGifts();
  const gifts = live ? await withLiveSavings(live) : DEMO_MODE ? GIFTS : [];
  return (
    <SiteChrome initialMarket={market} hero>
      <GiftsClient gifts={gifts} />
    </SiteChrome>
  );
}
