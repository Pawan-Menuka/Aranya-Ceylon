import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import * as recipesData from "../../aranya-next/src/lib/recipes-data";
import * as giftsData from "../../aranya-next/src/lib/gifts-data";

// Pre-production audit #53: /recipes and /gifts crashed on an empty list. Since
// #50 they no longer fall back to demo data in production, so empty is real.
// Renders the real client components with ReactDOM's server renderer; only
// unrelated primitives and browser-only contexts are stubbed.
const frontendRequire = createRequire(new URL("../../aranya-next/package.json", import.meta.url));
const React = frontendRequire("react") as typeof import("react");
const { renderToStaticMarkup } = frontendRequire("react-dom/server") as typeof import("react-dom/server");
const ts = frontendRequire("typescript") as typeof import("typescript");
type Node = import("react").ReactNode;
const passthrough = ({ children }: { children?: Node }) => React.createElement(React.Fragment, null, children);
const shared: Record<string, unknown> = {
  react: React,
  "next/link": { __esModule: true, default: ({ href, children }: { href: string; children?: Node }) => React.createElement("a", { href }, children) },
  "next/image": { __esModule: true, default: () => null },
  "../primitives/Reveal": { Reveal: passthrough },
  "../primitives/Motif": { Liyawel: () => null, Eyebrow: passthrough },
  "../primitives/Seal": { Seal: () => null },
  "../primitives/ImageSlot": { ImageSlot: () => null },
  "../MarketContext": { useMarket: () => ({ market: "intl", setMarket: () => {} }) },
  "../CartContext": { useCart: () => ({ add: () => {}, openCart: () => {} }) },
  "@/lib/recipes-data": recipesData,
  "@/lib/gifts-data": giftsData,
  "@/lib/image-assets": { giftImage: () => undefined },
};

function load<T>(file: string): T {
  const source = readFileSync(new URL(`../../aranya-next/src/components/${file}`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText;
  const mod = { exports: {} };
  runInNewContext(compiled, {
    module: mod, exports: mod.exports, setTimeout, clearTimeout,
    require: (name: string) => {
      if (!(name in shared)) throw new Error(`Unexpected import in ${file}: ${name}`);
      return shared[name];
    },
  });
  return mod.exports as T;
}

describe("empty collections (audit #53)", () => {
  it("renders the recipes page with no recipes", () => {
    const { RecipesClient } = load<{ RecipesClient: (p: { recipes: unknown[] }) => import("react").ReactElement }>("recipes/RecipesClient.tsx");
    const html = renderToStaticMarkup(React.createElement(RecipesClient, { recipes: [] }));
    expect(html).toContain("No recipes yet");
    expect(html).not.toContain('href="/recipes/');
  });

  it("renders the gifts page with no gift sets", () => {
    const { GiftsClient } = load<{ GiftsClient: (p: { gifts: unknown[] }) => import("react").ReactElement }>("marketing/GiftsClient.tsx");
    const html = renderToStaticMarkup(React.createElement(GiftsClient, { gifts: [] }));
    expect(html).toContain("All gift sets");
  });
});
