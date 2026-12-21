import { NextRequest, NextResponse } from "next/server";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";

export const dynamic = "force-dynamic";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withApiAudit(req, { routeName: "/api/receipts/[id]/history" }, async () => {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid receipt UUID." }, { status: 400 });
    }
    const { queries, auditLogs } = getContainer();
    const detail = await queries.getReceiptDetail(getEnv().DEFAULT_USER_ID, id);
    if (!detail) {
      return NextResponse.json({ error: "Receipt not found." }, { status: 404 });
    }
    const events = await auditLogs.listForResource("receipt", id);
    return NextResponse.json({ receipt_id: id, events });
  });
}
