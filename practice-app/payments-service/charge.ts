export function charge(up: boolean): Response {
  if (!up) return Response.json({ error: "Service unavailable" }, { status: 503 });
  return Response.json({ receipt: `rcpt_${crypto.randomUUID().slice(0, 8)}` });
}
