// Whole or ground, read from the product's name and category. Kept apart from
// catalog-data so the product page can use it without the demo catalogue.
export function spiceForm(name: string, category?: string | null): "Whole" | "Ground" {
  return /ground|powder|masala|blend/i.test(`${name} ${category ?? ""}`) ? "Ground" : "Whole";
}
