export class PaymentServiceError extends Error {}

// Asks the payment service to take the money. Returns its receipt number.
export async function charge(url: string, amountCents: number): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amountCents }),
      signal: AbortSignal.timeout(3000),
    });
  } catch (error) {
    throw new PaymentServiceError(`Payment service did not answer: ${(error as Error).message}`);
  }
  if (!response.ok) {
    throw new PaymentServiceError(`Payment service answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  const { receipt } = (await response.json()) as { receipt: string };
  return receipt;
}
