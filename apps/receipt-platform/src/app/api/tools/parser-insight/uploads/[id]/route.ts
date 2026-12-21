import { NextRequest, NextResponse } from "next/server";
import { safeRecordAudit } from "@/lib/audit/service";
import { canDeleteOwnedResource } from "@/lib/auth/guard";
import { getContainer } from "@/lib/container";
import { withApiAudit } from "@/lib/http/api-audit";

export const dynamic = "force-dynamic";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function DELETE(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withApiAudit(req, { routeName: "/api/tools/parser-insight/uploads/[id]" }, async (ctx) => {
    const { id } = await context.params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: "Invalid parser upload UUID." }, { status: 400 });
    }

    const { parserUploads, storage, auditLogs } = getContainer();
    const existing = await parserUploads.getUploadById(id);
    if (!existing) {
      return NextResponse.json({ error: "Parser upload not found." }, { status: 404 });
    }

    if (!canDeleteOwnedResource(ctx.actor, existing.uploaded_by_user_id)) {
      await safeRecordAudit(auditLogs, {
        request_id: ctx.requestId,
        actor_id: ctx.actor.id,
        actor_email: ctx.actor.email,
        actor_name: ctx.actor.name,
        action: "parser_upload.delete_denied",
        resource_type: "parser_upload",
        resource_id: id,
        http_method: "DELETE",
        http_path: `/api/tools/parser-insight/uploads/${id}`,
        status_code: 403,
        client_ip: ctx.clientIp,
        user_agent: ctx.userAgent,
        after_json: {
          original_filename: existing.original_filename,
          owner_email: existing.uploaded_by_email,
        },
      });
      return NextResponse.json(
        { error: "Only the uploader or an admin can delete this dataset." },
        { status: 403 },
      );
    }

    const removed = await parserUploads.deleteUpload(id);
    if (!removed) {
      return NextResponse.json({ error: "Parser upload not found." }, { status: 404 });
    }
    await storage.delete(removed.storage_object_key).catch(() => undefined);

    await safeRecordAudit(auditLogs, {
      request_id: ctx.requestId,
      actor_id: ctx.actor.id,
      actor_email: ctx.actor.email,
      actor_name: ctx.actor.name,
      action: "parser_upload.deleted",
      resource_type: "parser_upload",
      resource_id: id,
      http_method: "DELETE",
      http_path: `/api/tools/parser-insight/uploads/${id}`,
      status_code: 200,
      client_ip: ctx.clientIp,
      user_agent: ctx.userAgent,
      before_json: {
        original_filename: removed.original_filename,
        file_size_bytes: removed.file_size_bytes,
        file_sha256: removed.file_sha256,
      },
    });

    return NextResponse.json({ deleted: true, id });
  });
}
