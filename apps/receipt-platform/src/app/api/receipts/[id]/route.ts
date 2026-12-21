import { NextRequest, NextResponse } from "next/server";
import { buildReceiptAuditSnapshot, computeReceiptDiff, safeRecordAudit } from "@/lib/audit/service";
import { canDeleteOwnedResource } from "@/lib/auth/guard";
import { getContainer } from "@/lib/container";
import { reviewStoredReceipt } from "@/lib/cv/reviewer";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";

export const dynamic = "force-dynamic";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withApiAudit(req, { routeName: "/api/receipts/[id]" }, async (ctx) => {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid receipt UUID." }, { status: 400 });
    }
    const { queries } = getContainer();
    const detail = await queries.getReceiptDetail(getEnv().DEFAULT_USER_ID, id);
    if (!detail) {
      return NextResponse.json({ error: "Receipt not found." }, { status: 404 });
    }
    const canDelete = canDeleteOwnedResource(ctx.actor, detail.uploaded_by_user_id);
    return NextResponse.json({
      receipt: { ...detail, can_delete: canDelete },
      items: detail.items,
      insight: detail.insight,
      job: detail.job,
      review: reviewStoredReceipt(detail),
      file_url: `/api/receipts/${detail.id}/file`,
      thumb_url: detail.thumbnail_key ? `/api/receipts/${detail.id}/file?variant=thumb` : null,
    });
  });
}

export async function PATCH(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withApiAudit(req, { routeName: "/api/receipts/[id]" }, async (ctx) => {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid receipt UUID." }, { status: 400 });
    }
    const body = await req.json().catch(() => null);
    // PostgreSQL text columns cannot store NUL characters
    if (!body || JSON.stringify(body).includes("\\u0000")) {
      return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
    }
    const { service, auditLogs } = getContainer();
    const res = await service.verifyAndEditReceipt(getEnv().DEFAULT_USER_ID, id, body, ctx.actor);
    if (!res.ok) {
      return NextResponse.json({ error: res.error }, { status: res.status });
    }

    const beforeSnap = buildReceiptAuditSnapshot(res.before);
    const afterSnap = buildReceiptAuditSnapshot(res.data);
    const diff = computeReceiptDiff(beforeSnap, afterSnap);
    const action =
      res.before.status !== "verified" && res.data.status === "verified"
        ? "receipt.verified"
        : "receipt.updated";

    await safeRecordAudit(auditLogs, {
      request_id: ctx.requestId,
      actor_id: ctx.actor.id,
      actor_email: ctx.actor.email,
      actor_name: ctx.actor.name,
      action,
      resource_type: "receipt",
      resource_id: id,
      http_method: "PATCH",
      http_path: `/api/receipts/${id}`,
      status_code: 200,
      client_ip: ctx.clientIp,
      user_agent: ctx.userAgent,
      before_json: beforeSnap,
      after_json: afterSnap,
      diff_summary: diff,
    });

    const canDelete = canDeleteOwnedResource(ctx.actor, res.data.uploaded_by_user_id);
    return NextResponse.json({
      receipt: { ...res.data, can_delete: canDelete },
      insight: res.data.insight,
      review: reviewStoredReceipt(res.data),
      status: res.data.status,
    });
  });
}

export async function DELETE(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withApiAudit(req, { routeName: "/api/receipts/[id]" }, async (ctx) => {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid receipt UUID." }, { status: 400 });
    }
    const { service, auditLogs } = getContainer();
    const outcome = await service.deleteReceiptWithOwnerCheck(getEnv().DEFAULT_USER_ID, id, ctx.actor);
    if (outcome.kind === "not_found") {
      return NextResponse.json({ error: "Receipt not found." }, { status: 404 });
    }
    if (outcome.kind === "forbidden") {
      await safeRecordAudit(auditLogs, {
        request_id: ctx.requestId,
        actor_id: ctx.actor.id,
        actor_email: ctx.actor.email,
        actor_name: ctx.actor.name,
        action: "receipt.delete_denied",
        resource_type: "receipt",
        resource_id: id,
        http_method: "DELETE",
        http_path: `/api/receipts/${id}`,
        status_code: 403,
        client_ip: ctx.clientIp,
        user_agent: ctx.userAgent,
        after_json: {
          owner_user_id: outcome.receipt.uploaded_by_user_id ?? null,
          owner_email: outcome.receipt.uploaded_by_email ?? null,
        },
      });
      return NextResponse.json(
        { error: "Only the uploader or an admin can delete this receipt." },
        { status: 403 },
      );
    }

    await safeRecordAudit(auditLogs, {
      request_id: ctx.requestId,
      actor_id: ctx.actor.id,
      actor_email: ctx.actor.email,
      actor_name: ctx.actor.name,
      action: "receipt.deleted",
      resource_type: "receipt",
      resource_id: id,
      http_method: "DELETE",
      http_path: `/api/receipts/${id}`,
      status_code: 200,
      client_ip: ctx.clientIp,
      user_agent: ctx.userAgent,
      before_json: buildReceiptAuditSnapshot(outcome.receipt),
    });

    return NextResponse.json({ deleted: true });
  });
}
