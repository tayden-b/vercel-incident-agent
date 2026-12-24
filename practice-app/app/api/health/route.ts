export const dynamic = "force-dynamic";

// Says the shop itself is running. It doesn't call other services.
export function GET() {
  return Response.json({ ok: true });
}
