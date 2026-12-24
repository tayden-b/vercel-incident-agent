import { products, type Product } from "./products.ts";

type Entry = { product: Product; text: string };

// Built once, when the server starts.
const index: Entry[] = products.map((product) => ({
  product,
  text: `${product.name} ${product.description}`,
}));

// Ignore capitals and accents.
function normalise(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

export function search(query: string, limit = 20): Product[] {
  const wanted = normalise(query.trim());
  if (!wanted) return [];
  const hits = new Set<Product>();
  for (const entry of index) {
    if (normalise(entry.text).includes(wanted)) hits.add(entry.product);
  }
  return [...hits].slice(0, limit);
}
