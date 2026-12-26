// Plain JavaScript because Vercel compiles api/charge.ts but doesn't rewrite a .ts import in it.
/** @param {boolean} up */
export function charge(up) {
  if (!up) return Response.json({ error: "Service unavailable" }, { status: 503 });
  return Response.json({ receipt: `rcpt_${crypto.randomUUID().slice(0, 8)}` });
}
