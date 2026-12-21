import { NextRequest, NextResponse } from "next/server";
import { getContainer } from "@/lib/container";
import { withApiAudit } from "@/lib/http/api-audit";

export const dynamic = "force-dynamic";

/** Food gate health per classifier version for the last N days (default 30). Counts only, never receipt content. */
export async function GET(req: NextRequest) {
  return withApiAudit(req, { routeName: "/api/insights/food-gate" }, async () => {
    const days = Number(req.nextUrl.searchParams.get("days") ?? "30");
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      return NextResponse.json({ error: "days must be an integer from 1 to 365." }, { status: 400 });
    }
    const rows = await getContainer().repo.getFoodGateStats(days);
    return NextResponse.json({ days, rows });
  });
}
