import type { Metadata } from "next";
import { resolveMarket } from "@/lib/market";
import { RECIPES } from "@/lib/recipes-demo";
import { DEMO_MODE } from "@/lib/demo";
import { fetchRecipes } from "@/lib/api/recipes";
import { SiteChrome } from "@/components/SiteChrome";
import { RecipesClient } from "@/components/recipes/RecipesClient";

export const metadata: Metadata = {
  title: "Recipes",
  description: "Curries roasted dark, spice-warmed bakes and slow evening drinks — the dishes our Ceylon spices were grown for, written to actually cook from.",
  alternates: { canonical: "/recipes" },
};

export const revalidate = 3600; // Public data lifetime; cookies/nonces keep HTML dynamic.

export default async function RecipesPage() {
  const market = await resolveMarket();
  // Live data; the static recipes are a demo-mode fallback only (audit #50).
  const recipes = (await fetchRecipes()) ?? (DEMO_MODE ? RECIPES : []);
  return (
    <SiteChrome initialMarket={market}>
      <RecipesClient recipes={recipes} />
    </SiteChrome>
  );
}
