import { describe, expect, it } from "vitest";
import { pdContent } from "../../aranya-next/src/lib/pd-content";
import type { Spice } from "../../aranya-next/src/lib/types";

// Pre-production audit #51: the product page ignored the product's own
// description and invented flavour scores and grading claims.
const spice = (extra: Partial<Spice>): Spice => ({
  slug: "kandyan-garam-masala", name: "Kandyan Garam Masala", latin: "", origin: "Kandy",
  color: "#000", base: "#000", deep: "#000", surface: "#fff", rating: 0, reviews: 0, badge: "",
  usd: "$5.00", lkr: "Rs 900", weights: ["100g"], ...extra,
} as Spice);

describe("product detail content (audit #51)", () => {
  it("tells the product's own story and uses it for the meta description", () => {
    const c = pdContent(spice({ description: "Solid, fragrant nutmeg from forest gardens.\n\nGrate it fresh <b>over</b> rice pudding." }));
    expect(c.story).toEqual(["Solid, fragrant nutmeg from forest gardens.", "Grate it fresh &lt;b&gt;over&lt;/b&gt; rice pudding."]);
    expect(c.tagline).toBe("Solid, fragrant nutmeg from forest gardens.");
  });

  it("shortens a long first paragraph at a word boundary for the tagline", () => {
    const c = pdContent(spice({ description: "word ".repeat(60).trim() }));
    expect(c.tagline.length).toBeLessThanOrEqual(158);
    expect(c.tagline.endsWith("word…")).toBe(true);
  });

  it("invents no flavour scores or grading claims for a product without curated copy", () => {
    const c = pdContent(spice({}));
    expect(c.flavour).toEqual([]);
    expect(c.specs.map(([k]) => k)).toEqual(["Origin", "Certification"]);
    expect(JSON.stringify(c.specs)).not.toMatch(/Export select|Organic|GI Protected|24 months/);
  });

  it("keeps a curated product's hand-written story even when it has a shorter description", () => {
    // The smoke fixture (captured from the live catalogue) gives Ceylon Cinnamon Quills a
    // one-sentence blurb; it must not replace the two-paragraph curated story.
    const c = pdContent(spice({ name: "Ceylon Cinnamon Quills", description: "Hand-rolled true cinnamon quills from the Matale Hills." }));
    expect(c.story).toHaveLength(2);
    expect(c.story[0]).toContain("<em>Cinnamomum verum</em>");
    expect(c.flavour.length).toBeGreaterThan(0);
  });
});
