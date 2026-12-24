// The catalogue is made up in code, so the shop needs no database.
export type Product = { id: string; name: string; description: string; priceCents: number };

const colours = ["amber", "slate", "moss", "coral", "ivory", "navy", "rust", "sage", "plum", "sand"];
const materials = ["oak", "linen", "steel", "wool", "clay", "cork", "glass", "brass", "canvas", "stone"];
const things = ["mug", "lamp", "tray", "stool", "blanket", "vase", "clock", "basket", "planter", "notebook"];

export const products: Product[] = things.flatMap((thing, t) =>
  colours.flatMap((colour, c) =>
    materials.map((material, m) => ({
      id: `${colour}-${material}-${thing}`,
      name: `${colour} ${material} ${thing}`,
      description: `A ${thing} made of ${material}, finished in ${colour}.`,
      priceCents: 900 + t * 250 + c * 40 + m * 15,
    })),
  ),
);

// One of each thing, for the front page.
export const featured = things.map((_, t) => products[t * 100 + t * 11]!);

export function findProduct(id: string): Product | undefined {
  return products.find((product) => product.id === id);
}

export function formatPrice(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
