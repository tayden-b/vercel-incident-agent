import { notFound } from "next/navigation";
import { findProduct, formatPrice } from "../../../lib/products.ts";

export default async function ProductPage({ params }: { params: Promise<{ id: string }> }) {
  const product = findProduct((await params).id);
  if (!product) notFound();

  return (
    <main>
      <h1>{product.name}</h1>
      <p>{product.description}</p>
      <p>{formatPrice(product.priceCents)}</p>
      <form action="/api/checkout" method="post">
        <input type="hidden" name="productId" value={product.id} />
        <input type="number" name="quantity" defaultValue={1} min={1} max={10} aria-label="Quantity" />{" "}
        <button>Buy</button>
      </form>
    </main>
  );
}
