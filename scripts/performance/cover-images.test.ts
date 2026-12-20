import { describe, expect, it, vi } from "vitest";
import { toPost } from "../../aranya-next/src/lib/journal-data";
import type { Blog } from "../../aranya-next/src/lib/types";

// Pre-production audit #52: journal posts and recipes created in the console
// had no image field, so they could never show a photo. An uploaded cover now
// reaches every card and hero; without one the curated slot photo still shows.

const api = vi.hoisted(() => ({ recipe: {} as Record<string, unknown> }));
vi.mock("../../aranya-next/src/lib/api/public", () => ({
  publicApiFetch: vi.fn(async (path: string) => path.startsWith("/recipes/")
    ? { recipe: api.recipe }
    : { recipes: [api.recipe] }),
}));
import { fetchRecipeBySlug, fetchRecipes } from "../../aranya-next/src/lib/api/recipes";

const blog = (extra: Partial<Blog>): Blog => ({
  id: "b1", title: "True cinnamon", slug: "true-cinnamon", content: "Quills rolled by hand.",
  tags: ["Sourcing"], status: "PUBLISHED", viewCount: 0, ...extra,
});
const recipe = (extra: Record<string, unknown>) => ({
  id: "r1", slug: "kiri-bath", title: "Kiri bath", dek: "Milk rice", course: "Sides & Basics", accent: "#333",
  slot: "recipe-kiri-bath", featured: false, prepMins: 5, cookMins: 20, serves: 4, difficulty: "Easy",
  intro: "", spices: [], ingredients: [], method: [], tips: [], status: "PUBLISHED", createdAt: "", updatedAt: "", ...extra,
});

describe("cover images (audit #52)", () => {
  it("an uploaded journal cover becomes the post image, beside its curated slot", () => {
    const post = toPost(blog({ imageUrl: "https://res.cloudinary.com/demo/cover.webp" }));
    expect(post.image).toBe("https://res.cloudinary.com/demo/cover.webp");
    expect(post.slot).toBe("post-cinnamon");
  });

  it("a post without an upload keeps no image, so its curated slot photo shows", () => {
    expect(toPost(blog({ imageUrl: null })).image).toBeUndefined();
    expect("image" in toPost(blog({}))).toBe(false);
  });

  it("recipes carry the uploaded cover on the list and the detail page", async () => {
    api.recipe = recipe({ imageUrl: "https://res.cloudinary.com/demo/kiri.webp" });
    expect((await fetchRecipes())?.[0]?.image).toBe("https://res.cloudinary.com/demo/kiri.webp");
    expect((await fetchRecipeBySlug("kiri-bath"))?.image).toBe("https://res.cloudinary.com/demo/kiri.webp");
    api.recipe = recipe({ imageUrl: null });
    expect((await fetchRecipeBySlug("kiri-bath"))?.image).toBeUndefined();
  });

  it("every journal and recipe photo slot is handed the uploaded cover", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = (f: string) => readFile(`aranya-next/src/components/${f}`, "utf8");
    const slots = [
      ...(await src("journal/JournalClient.tsx")).match(/<ImageSlot [^>]*>/g)!,
      ...(await src("journal/ArticleClient.tsx")).match(/<ImageSlot id=\{(?:p|post)\.slot\}[^>]*>/g)!,
      ...(await src("recipes/RecipesClient.tsx")).match(/<ImageSlot [^>]*>/g)!,
      ...(await src("recipes/RecipeDetailClient.tsx")).match(/<ImageSlot [^>]*>/g)!,
      ...(await src("search/SearchClient.tsx")).match(/<ImageSlot [^>]*>/g)!,
    ];
    expect(slots).toHaveLength(7);
    for (const tag of slots) expect(tag).toMatch(/src=\{(?:post|p|recipe|r)\.image\}/);
  });
});
