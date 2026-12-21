import { NextRequest, NextResponse } from "next/server";
import { safeRecordAudit } from "@/lib/audit/service";
import { canDeleteOwnedResource } from "@/lib/auth/guard";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";
import {
  UUID_RE,
  canAccessUploadSession,
  removeSessionStagingDir,
  verifyPresentChunksOnDisk,
} from "@/lib/parser/chunked-upload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  return withApiAudit(
    req,
    { routeName: "/api/tools/parser-insight/uploads/sessions/[id]" },
    async (ctx) => {
      const { id } = await context.params;
      if (!UUID_RE.test(id)) {
        return NextResponse.json({ error: "Invalid upload session UUID." }, { status: 400 });
      }

      const env = getEnv();
      const { parserUploadSessions, parserUploads, storage } = getContainer();
      const session = await parserUploadSessions.getUploadSessionById(id);
      if (!session) {
        return NextResponse.json({ error: "Upload session not found." }, { status: 404 });
      }

      if (!canAccessUploadSession(ctx.actor, session)) {
        return NextResponse.json({ error: "Forbidden." }, { status: 403 });
      }

      const isExpired =
        session.status === "uploading" && new Date(session.expires_at).getTime() <= Date.now();
      const status = isExpired ? "expired" : session.status;

      const receivedChunks =
        status === "uploading"
          ? await verifyPresentChunksOnDisk(
              storage,
              session.id,
              session.file_size_bytes,
              session.chunk_size_bytes,
              session.received_chunks,
            )
          : session.received_chunks;

      const upload =
        status === "completed" && session.result_upload_id
          ? await parserUploads.getUploadById(session.result_upload_id)
          : null;

      const quota = await parserUploads.getStorageSummary(env.MAX_PARSER_STORAGE_BYTES);

      return NextResponse.json({
        sessionId: session.id,
        fileName: session.original_filename,
        fileSize: session.file_size_bytes,
        chunkSize: session.chunk_size_bytes,
        totalChunks: session.total_chunks,
        receivedChunks,
        resumed: receivedChunks.length > 0,
        status,
        expiresAt: session.expires_at,
        upload: upload
          ? { ...upload, can_delete: canDeleteOwnedResource(ctx.actor, upload.uploaded_by_user_id) }
          : undefined,
        quota,
      });
    },
  );
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  return withApiAudit(
    req,
    { routeName: "/api/tools/parser-insight/uploads/sessions/[id]" },
    async (ctx) => {
      const { id } = await context.params;
      if (!UUID_RE.test(id)) {
        return NextResponse.json({ error: "Invalid upload session UUID." }, { status: 400 });
      }

      const env = getEnv();
      const { parserUploadSessions, parserUploads, storage, auditLogs } = getContainer();
      const session = await parserUploadSessions.getUploadSessionById(id);
      if (!session) {
        return NextResponse.json({ error: "Upload session not found." }, { status: 404 });
      }

      if (!canAccessUploadSession(ctx.actor, session, true)) {
        return NextResponse.json(
          { error: "Only the uploader or an admin can abort this upload session." },
          { status: 403 },
        );
      }

      await parserUploadSessions.abortUploadSession(id);
      await removeSessionStagingDir(storage, id);
      const quota = await parserUploads.getStorageSummary(env.MAX_PARSER_STORAGE_BYTES);

      await safeRecordAudit(auditLogs, {
        request_id: ctx.requestId,
        actor_id: ctx.actor.id,
        actor_email: ctx.actor.email,
        actor_name: ctx.actor.name,
        action: "parser_upload.session_aborted",
        resource_type: "parser_upload",
        resource_id: id,
        http_method: "DELETE",
        http_path: "/api/tools/parser-insight/uploads/sessions/[id]",
        status_code: 200,
        client_ip: ctx.clientIp,
        user_agent: ctx.userAgent,
        after_json: {
          original_filename: session.original_filename,
          previous_status: session.status,
        },
      });

      return NextResponse.json({ aborted: true, sessionId: id, quota });
    },
  );
}
