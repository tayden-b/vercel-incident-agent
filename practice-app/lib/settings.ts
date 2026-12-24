// Every setting the shop reads from its environment.
export function paymentsUrl(): string {
  const url = process.env.PAYMENTS_URL;
  if (!url) throw new Error("Missing setting PAYMENTS_URL");
  return url;
}
