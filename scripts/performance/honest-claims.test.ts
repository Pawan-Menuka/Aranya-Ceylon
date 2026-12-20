import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { giftSavePct, liveSeparately, type GiftSet } from "../../aranya-next/src/lib/gifts-data";
import type { ProductCard, Variant } from "../../aranya-next/src/lib/types";

// Pre-production audit Wave 5: the storefront promised things the business
// does not do. These pin the owner's decisions so the claims do not creep back.
const src = (file: string) => readFileSync(path.resolve("aranya-next/src", file), "utf8");

describe("storefront makes no unbacked promises (audit Wave 5)", () => {
  it("#5 offers no whole/ground choice the order cannot record", () => {
    const buyBox = src("components/product/BuyBox.tsx");
    expect(buyBox).not.toContain("Freshly ground");
    expect(buyBox).not.toContain("setGrind");
  });

  it("#6 does not show a newsletter signup that saves nothing", () => {
    expect(src("components/home/HomePage.tsx")).not.toMatch(/<Newsletter\b/);
  });

  it("#7 promises no Harvest Club points", () => {
    for (const file of ["components/account/SignedOutGate.tsx", "components/legal/legal-content.tsx", "app/(storefront)/account/page.tsx"]) {
      expect(src(file), file).not.toMatch(/Harvest Club/i);
    }
  });

  it("#8 does not call the paid gift wrap complimentary", () => {
    expect(src("components/marketing/GiftsClient.tsx")).not.toMatch(/complimentary gift wrap/i);
    expect(src("app/(storefront)/gifts/page.tsx")).not.toMatch(/complimentary gift wrap/i);
  });

  it("#10 makes no organic, GI-certified or insured-shipping claims in copy", () => {
    const files = [
      "components/Footer.tsx", "components/product/BuyBox.tsx", "components/marketing/AboutClient.tsx",
      "components/marketing/FaqClient.tsx", "components/marketing/ShippingClient.tsx",
      "components/marketing/WholesaleClient.tsx", "app/(storefront)/wholesale/page.tsx",
      "components/account/AccountTracking.tsx",
    ];
    for (const file of files) {
      const text = src(file);
      expect(text, file).not.toMatch(/EU ?(&|\/) ?USDA|insured|GI[- ]certified|GI Protected origin/i);
    }
  });

  it("#60 keeps the wholesale marketing box optional and claims no copy was emailed", () => {
    const form = src("components/marketing/WholesaleClient.tsx");
    expect(form).not.toMatch(/<input type="checkbox" required/);
    expect(form).not.toContain("emailed a copy");
    expect(form).toContain("marketingOptIn: f.consent");
  });

  it("#58 shows no invented phone, WhatsApp, street address or extra mailboxes", () => {
    const files = [
      "components/marketing/ContactClient.tsx", "components/marketing/SupportCommon.tsx",
      "components/marketing/ShippingClient.tsx", "components/marketing/WholesaleClient.tsx",
      "components/marketing/FaqClient.tsx", "components/legal/legal-content.tsx", "components/legal/LegalCommon.tsx",
    ];
    for (const file of files) {
      expect(src(file), file).not.toMatch(/249 ?0000|94812490000|Spice Garden|(trade|press|privacy|hello)@aranyaceylon/);
    }
    expect(src("components/marketing/ContactClient.tsx")).not.toMatch(/href="#"/);
    expect(src("components/Footer.tsx")).not.toMatch(/href="#"/);
  });

  it("#57 cookie policy promises no banner and lists no analytics or marketing cookies", () => {
    const legal = src("components/legal/legal-content.tsx");
    expect(legal).not.toMatch(/cookie banner/i);
    expect(legal).not.toMatch(/\["(Analytics|Marketing)", "Optional"/);
  });
});

// #59: "Save X%" comes from live prices at the set's jar size, never a guess.
const variant = (weight: number, currency: "USD" | "LKR", price: string): Variant =>
  ({ id: `${weight}${currency}`, weight, price, currency, market: currency === "USD" ? "INTERNATIONAL" : "LOCAL", sku: "", stock: 5 } as Variant);
const card = (name: string, variants: Variant[]) => ({ name, variants } as unknown as ProductCard);
const set = (extra: Partial<GiftSet> = {}) =>
  ({ id: "s", name: "Set", jar: "100g", usd: "$20.00", lkr: "Rs 6,000", contents: ["A", "B"], ...extra } as GiftSet);

describe("gift set savings use live prices (audit #59)", () => {
  const cards = [
    card("A", [variant(100, "USD", "12.50"), variant(50, "USD", "7.00"), variant(100, "LKR", "3200")]),
    card("B", [variant(100, "USD", "11.50"), variant(100, "LKR", "3000")]),
  ];

  it("adds each item's variant at the jar size in the market's currency", () => {
    expect(liveSeparately(set(), cards, "intl")).toBe(24);
    expect(liveSeparately(set(), cards, "local")).toBe(6200);
    expect(liveSeparately(set({ jar: "50g" }), cards, "intl")).toBeUndefined();
  });

  it("claims nothing when an item is missing or has no price", () => {
    expect(liveSeparately(set({ contents: ["A", "Missing"] }), cards, "intl")).toBeUndefined();
    expect(liveSeparately(set(), [cards[0]!, card("B", [variant(100, "USD", "0")])], "intl")).toBeUndefined();
    expect(liveSeparately(set({ contents: [] }), cards, "intl")).toBeUndefined();
  });

  it("shows a saving only for the market it was priced in, and only when real", () => {
    const priced = set({ separately: { intl: 24 } });
    expect(giftSavePct(priced, "intl")).toBe(17);
    expect(giftSavePct(priced, "local")).toBe(0);
    expect(giftSavePct(set({ separately: { intl: 19 } }), "intl")).toBe(0);
    expect(giftSavePct(set(), "intl")).toBe(0);
  });
});
