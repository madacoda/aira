import { NextRequest, NextResponse } from "next/server";
import { safeRecordAudit } from "@/lib/audit/service";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";

export const dynamic = "force-dynamic";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "This is actually food" on a rejected upload. It cannot restore the receipt (the image is already deleted);
 * it flags the masked sample so the weekly review looks at it first. Idempotent; only the owner's own rejects.
 */
export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withApiAudit(req, { routeName: "/api/receipts/[id]/dispute" }, async (ctx) => {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid receipt UUID." }, { status: 400 });
    }
    const { repo, auditLogs } = getContainer();
    const flagged = await repo.disputeRejection(getEnv().DEFAULT_USER_ID, id);
    if (!flagged) {
      return NextResponse.json(
        { error: "Nothing to flag: this receipt was not rejected as non-food, or its review sample has expired." },
        { status: 404 },
      );
    }
    await safeRecordAudit(auditLogs, {
      request_id: ctx.requestId,
      actor_id: ctx.actor.id,
      actor_email: ctx.actor.email,
      actor_name: ctx.actor.name,
      action: "receipt.disputed",
      resource_type: "receipt",
      resource_id: id,
      http_method: "POST",
      http_path: `/api/receipts/${id}/dispute`,
      status_code: 200,
      client_ip: ctx.clientIp,
      user_agent: ctx.userAgent,
    });
    return NextResponse.json({
      receipt_id: id,
      flagged: true,
      message: "Thanks. We'll review it in the next rules update; please upload it again after that.",
    });
  });
}
