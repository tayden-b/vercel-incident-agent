import Link from "next/link";
import { featured, formatPrice } from "../lib/products.ts";

export default function Home() {
  return (
    <main>
      <h1>Practice Shop</h1>
      <p>A pretend shop. Nothing here is for sale.</p>
      <form action="/api/search">
        <input name="q" placeholder="Search" aria-label="Search" /> <button>Search</button>
      </form>
      <ul>
        {featured.map((product) => (
          <li key={product.id}>
            <Link href={`/products/${product.id}`}>{product.name}</Link> {formatPrice(product.priceCents)}
          </li>
        ))}
      </ul>
    </main>
  );
}
