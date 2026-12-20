import type { Metadata } from "next";
import { SiteChrome } from "@/components/SiteChrome";
import { WholesaleClient } from "@/components/marketing/WholesaleClient";

export const metadata: Metadata = {
  title: "Wholesale & Trade",
  description:
    "Single-origin Ceylon spice by the kilo — supplied to kitchens, roasters and shelves. Low MOQs, private label, and global logistics.",
  alternates: { canonical: "/wholesale" },
};

export default function WholesalePage() {
  return (
    <SiteChrome hero>
      <WholesaleClient />
    </SiteChrome>
  );
}
