import { charge, PaymentServiceError } from "./payments.ts";
import { findProduct } from "./products.ts";
import { paymentsUrl } from "./settings.ts";

export type CheckoutResult = { status: number; body: { receipt: string } | { error: string } };

export async function checkout(productId: string, quantity: number): Promise<CheckoutResult> {
  const product = findProduct(productId);
  if (!product) return { status: 404, body: { error: "No such product" } };
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
    return { status: 400, body: { error: "Quantity must be from 1 to 10" } };
  }

  try {
    const receipt = await charge(paymentsUrl(), product.priceCents * quantity);
    return { status: 200, body: { receipt } };
  } catch (error) {
    console.error(`Checkout failed: ${(error as Error).message}`);
    const theirs = error instanceof PaymentServiceError;
    return { status: theirs ? 502 : 500, body: { error: "We couldn't take your payment" } };
  }
}
