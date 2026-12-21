import { NextRequest, NextResponse } from "next/server";
import { safeRecordAudit } from "@/lib/audit/service";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";
import { wakeWorker } from "@/lib/jobs/worker";

export const dynamic = "force-dynamic";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withApiAudit(req, { routeName: "/api/receipts/[id]/retry" }, async (ctx) => {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid receipt UUID." }, { status: 400 });
    }
    const { jobs, auditLogs } = getContainer();
    const outcome = await jobs.retryReceipt(getEnv().DEFAULT_USER_ID, id);
    if (outcome === "not_found") {
      return NextResponse.json({ error: "Receipt not found." }, { status: 404 });
    }
    if (outcome === "conflict") {
      return NextResponse.json({ error: "Receipt is already queued, processing, verified, or was rejected as non-food (its image was deleted)." }, { status: 409 });
    }
    wakeWorker();
    await safeRecordAudit(auditLogs, {
      request_id: ctx.requestId,
      actor_id: ctx.actor.id,
      actor_email: ctx.actor.email,
      actor_name: ctx.actor.name,
      action: "receipt.retried",
      resource_type: "receipt",
      resource_id: id,
      http_method: "POST",
      http_path: `/api/receipts/${id}/retry`,
      status_code: 202,
      client_ip: ctx.clientIp,
      user_agent: ctx.userAgent,
      after_json: { job_id: outcome.job.id },
    });
    return NextResponse.json({ receipt_id: id, job_id: outcome.job.id, status: "queued" }, { status: 202 });
  });
}
