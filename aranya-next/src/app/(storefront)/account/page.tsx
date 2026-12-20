import type { Metadata } from "next";
import { SiteChrome } from "@/components/SiteChrome";
import { AccountClient } from "@/components/account/AccountClient";

export const metadata: Metadata = {
  title: "My account",
  description: "Track orders, manage addresses, reorder your pantry and keep a wishlist of your favourite spices.",
  robots: { index: false },
};

// Account is gated client-side (auth session lives in memory + HttpOnly refresh
// cookie). The page renders the gate or the dashboard depending on session.
export default function AccountPage() {
  return (
    <SiteChrome>
      <AccountClient />
    </SiteChrome>
  );
}
