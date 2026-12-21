import { rename, rm } from "node:fs/promises";
import { NextRequest, NextResponse } from "next/server";
import { safeRecordAudit } from "@/lib/audit/service";
import { canDeleteOwnedResource } from "@/lib/auth/guard";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";
import {
  UUID_RE,
  assembleVerifiedUpload,
  canAccessUploadSession,
  removeSessionStagingDir,
} from "@/lib/parser/chunked-upload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  return withApiAudit(
    req,
    { routeName: "/api/tools/parser-insight/uploads/sessions/[id]/complete" },
    async (ctx) => {
      const { id } = await context.params;
      if (!UUID_RE.test(id)) {
        return NextResponse.json({ error: "Invalid upload session UUID." }, { status: 400 });
      }

      const env = getEnv();
      const { parserUploadSessions, parserUploads, storage, auditLogs } = getContainer();
      const existing = await parserUploadSessions.getUploadSessionById(id);
      if (!existing) {
        return NextResponse.json({ error: "Upload session not found." }, { status: 404 });
      }
      if (!canAccessUploadSession(ctx.actor, existing)) {
        return NextResponse.json({ error: "Forbidden." }, { status: 403 });
      }

      const claimed = await parserUploadSessions.beginSessionCompletion(id);
      if (claimed === "already_completed") {
        const upload = existing.result_upload_id
          ? await parserUploads.getUploadById(existing.result_upload_id)
          : null;
        const quota = await parserUploads.getStorageSummary(env.MAX_PARSER_STORAGE_BYTES);
        if (!upload) {
          return NextResponse.json({ error: "Upload session already completed." }, { status: 409 });
        }
        return NextResponse.json({
          upload: {
            ...upload,
            can_delete: canDeleteOwnedResource(ctx.actor, upload.uploaded_by_user_id),
          },
          quota,
        });
      }
      if (claimed === "already_completing") {
        return NextResponse.json(
          { error: "Upload session is currently being assembled." },
          { status: 409 },
        );
      }
      if (claimed === "not_ready") {
        return NextResponse.json(
          { error: "Upload session is expired or aborted." },
          { status: 410 },
        );
      }

      let assembled;
      try {
        assembled = await assembleVerifiedUpload({
          storage,
          session: claimed,
          maxFileBytes: env.MAX_PARSER_FILE_BYTES,
        });
      } catch (err) {
        await parserUploadSessions.revertSessionCompletion(id, "uploading").catch(() => undefined);
        throw err;
      }

      if (!assembled.ok) {
        if (assembled.status === 409) {
          await parserUploadSessions.revertSessionCompletion(id, "uploading");
          return NextResponse.json(
            { error: assembled.error, missingChunks: assembled.missingChunks },
            { status: 409 },
          );
        }
        await parserUploadSessions.revertSessionCompletion(id, "aborted");
        await removeSessionStagingDir(storage, id);
        await safeRecordAudit(auditLogs, {
          request_id: ctx.requestId,
          actor_id: ctx.actor.id,
          actor_email: ctx.actor.email,
          actor_name: ctx.actor.name,
          action: "parser_upload.rejected_content",
          resource_type: "parser_upload",
          resource_id: id,
          http_method: "POST",
          http_path: "/api/tools/parser-insight/uploads/sessions/[id]/complete",
          status_code: assembled.status,
          client_ip: ctx.clientIp,
          user_agent: ctx.userAgent,
          after_json: {
            original_filename: claimed.original_filename,
            reason: assembled.error,
          },
        });
        return NextResponse.json({ error: assembled.error }, { status: assembled.status });
      }

      let finalized;
      try {
        finalized = await parserUploadSessions.finalizeSessionWithUpload(
          id,
          {
            id: assembled.uploadId,
            uploaded_by_user_id: ctx.actor.id,
            uploaded_by_email: ctx.actor.email,
            uploaded_by_name: ctx.actor.name,
            original_filename: claimed.original_filename,
            storage_object_key: assembled.storageKey,
            file_size_bytes: assembled.bytesWritten,
            file_sha256: assembled.sha256,
            compression: assembled.compression,
          },
          env.MAX_PARSER_STORAGE_BYTES,
        );
      } catch (dbErr) {
        if (assembled.reusedSingleChunk && assembled.sourcePartPath) {
          await rename(/*turbopackIgnore: true*/ assembled.finalPath, /*turbopackIgnore: true*/ assembled.sourcePartPath).catch(
            async () => {
              await rm(/*turbopackIgnore: true*/ assembled.finalPath, { force: true }).catch(() => undefined);
            },
          );
        } else {
          await rm(/*turbopackIgnore: true*/ assembled.finalPath, { force: true }).catch(() => undefined);
        }
        await parserUploadSessions.revertSessionCompletion(id, "uploading").catch(() => undefined);
        throw dbErr;
      }

      if (!finalized.ok) {
        if (assembled.reusedSingleChunk && assembled.sourcePartPath) {
          await rename(/*turbopackIgnore: true*/ assembled.finalPath, /*turbopackIgnore: true*/ assembled.sourcePartPath).catch(
            async () => {
              await rm(/*turbopackIgnore: true*/ assembled.finalPath, { force: true }).catch(() => undefined);
            },
          );
        } else {
          await rm(/*turbopackIgnore: true*/ assembled.finalPath, { force: true }).catch(() => undefined);
        }
        await parserUploadSessions.revertSessionCompletion(id, "uploading");
        const quotaGiB = (env.MAX_PARSER_STORAGE_BYTES / (1024 * 1024 * 1024)).toFixed(2);
        return NextResponse.json(
          {
            error: `Parser storage quota (${quotaGiB} GiB) exceeded while finalizing upload.`,
            quota: finalized.quota,
          },
          { status: 507 },
        );
      }

      await removeSessionStagingDir(storage, id);

      await safeRecordAudit(auditLogs, {
        request_id: ctx.requestId,
        actor_id: ctx.actor.id,
        actor_email: ctx.actor.email,
        actor_name: ctx.actor.name,
        action: "parser_upload.created",
        resource_type: "parser_upload",
        resource_id: finalized.upload.id,
        http_method: "POST",
        http_path: "/api/tools/parser-insight/uploads/sessions/[id]/complete",
        status_code: 201,
        client_ip: ctx.clientIp,
        user_agent: ctx.userAgent,
        after_json: {
          original_filename: finalized.upload.original_filename,
          file_size_bytes: finalized.upload.file_size_bytes,
          compression: finalized.upload.compression,
          file_sha256: finalized.upload.file_sha256,
          upload_session_id: id,
          total_chunks: claimed.total_chunks,
        },
      });

      return NextResponse.json(
        {
          upload: {
            ...finalized.upload,
            can_delete: canDeleteOwnedResource(ctx.actor, finalized.upload.uploaded_by_user_id),
          },
          quota: finalized.quota,
        },
        { status: 201 },
      );
    },
  );
}
