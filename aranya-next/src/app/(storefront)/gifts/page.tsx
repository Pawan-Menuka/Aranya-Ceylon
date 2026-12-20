import type { Metadata } from "next";
import { resolveMarket } from "@/lib/market";
import { GIFTS } from "@/lib/gifts-demo";
import { DEMO_MODE } from "@/lib/demo";
import { fetchGifts } from "@/lib/api/gifts";
import { SiteChrome } from "@/components/SiteChrome";
import { GiftsClient } from "@/components/marketing/GiftsClient";

export const metadata: Metadata = {
  title: "Gift Sets",
  description:
    "Curated boxes of single-origin Ceylon spice — hand-wrapped, ribboned and ready to give. Complimentary gift wrap, a handwritten note card, shipped worldwide.",
  alternates: { canonical: "/gifts" },
};

export const revalidate = 3600;

export default async function GiftsPage() {
  const market = await resolveMarket();
  // Demo gift sets only in demo mode: never invented boxes on the live shop (audit #50).
  const gifts = (await fetchGifts()) ?? (DEMO_MODE ? GIFTS : []);
  return (
    <SiteChrome initialMarket={market} hero>
      <GiftsClient gifts={gifts} />
    </SiteChrome>
  );
}
