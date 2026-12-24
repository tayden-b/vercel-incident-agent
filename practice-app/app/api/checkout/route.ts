import { checkout } from "../../../lib/checkout.ts";

// Takes JSON, or the form on a product page.
async function readOrder(request: Request) {
  if (request.headers.get("content-type")?.includes("application/json")) {
    return (await request.json()) as { productId?: unknown; quantity?: unknown };
  }
  return Object.fromEntries(await request.formData()) as { productId?: unknown; quantity?: unknown };
}

export async function POST(request: Request) {
  let order;
  try {
    order = await readOrder(request);
  } catch {
    return Response.json({ error: "Couldn't read the order" }, { status: 400 });
  }
  const { status, body } = await checkout(String(order?.productId ?? ""), Number(order?.quantity ?? 1));
  return Response.json(body, { status });
}
