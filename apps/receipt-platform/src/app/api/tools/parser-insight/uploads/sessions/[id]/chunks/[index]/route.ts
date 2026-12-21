import { NextRequest, NextResponse } from "next/server";
import { safeRecordAudit } from "@/lib/audit/service";
import { getContainer } from "@/lib/container";
import { withApiAudit } from "@/lib/http/api-audit";
import {
  UUID_RE,
  canAccessUploadSession,
  expectedChunkByteLength,
  removeSessionStagingDir,
  writeVerifiedChunk,
} from "@/lib/parser/chunked-upload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ id: string; index: string }> },
) {
  return withApiAudit(
    req,
    { routeName: "/api/tools/parser-insight/uploads/sessions/[id]/chunks/[index]" },
    async (ctx) => {
      const { id, index: rawIndex } = await context.params;
      if (!UUID_RE.test(id)) {
        return NextResponse.json({ error: "Invalid upload session UUID." }, { status: 400 });
      }
      if (!/^\d+$/.test(rawIndex)) {
        return NextResponse.json({ error: "Invalid chunk index." }, { status: 400 });
      }
      const chunkIndex = Number(rawIndex);

      const { parserUploadSessions, storage, auditLogs } = getContainer();
      const session = await parserUploadSessions.getUploadSessionById(id);
      if (!session) {
        return NextResponse.json({ error: "Upload session not found." }, { status: 404 });
      }
      if (!canAccessUploadSession(ctx.actor, session)) {
        return NextResponse.json({ error: "Forbidden." }, { status: 403 });
      }
      if (session.status !== "uploading") {
        return NextResponse.json(
          { error: `Upload session is not accepting chunks (status: ${session.status}).` },
          { status: 409 },
        );
      }
      if (new Date(session.expires_at).getTime() <= Date.now()) {
        return NextResponse.json({ error: "Upload session has expired." }, { status: 410 });
      }
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= session.total_chunks) {
        return NextResponse.json(
          { error: `Chunk index ${chunkIndex} out of range (0..${session.total_chunks - 1}).` },
          { status: 400 },
        );
      }
      if (!req.body) {
        return NextResponse.json({ error: "Chunk body is empty." }, { status: 400 });
      }

      const expectedBytes = expectedChunkByteLength(
        session.file_size_bytes,
        session.chunk_size_bytes,
        chunkIndex,
      );
      const expectedSha256 = req.headers.get("x-chunk-sha256")?.trim() || null;

      const writeRes = await writeVerifiedChunk({
        storage,
        sessionId: session.id,
        chunkIndex,
        expectedBytes,
        fileExt: session.file_ext,
        expectedSha256,
        stream: req.body,
        signal: req.signal,
      });

      if (!writeRes.ok) {
        if (writeRes.status === 415) {
          await parserUploadSessions.abortUploadSession(session.id);
          await removeSessionStagingDir(storage, session.id);
          await safeRecordAudit(auditLogs, {
            request_id: ctx.requestId,
            actor_id: ctx.actor.id,
            actor_email: ctx.actor.email,
            actor_name: ctx.actor.name,
            action: "parser_upload.rejected_content",
            resource_type: "parser_upload",
            resource_id: session.id,
            http_method: "PUT",
            http_path: "/api/tools/parser-insight/uploads/sessions/[id]/chunks/[index]",
            status_code: 415,
            client_ip: ctx.clientIp,
            user_agent: ctx.userAgent,
            after_json: {
              original_filename: session.original_filename,
              chunk_index: chunkIndex,
              reason: writeRes.error,
            },
          });
        }
        return NextResponse.json({ error: writeRes.error }, { status: writeRes.status });
      }

      const updated = await parserUploadSessions.markSessionChunkReceived(session.id, chunkIndex);
      if (!updated) {
        return NextResponse.json(
          { error: "Upload session expired or changed state while committing chunk." },
          { status: 409 },
        );
      }

      return NextResponse.json({
        index: chunkIndex,
        bytesWritten: writeRes.bytesWritten,
        sha256: writeRes.sha256,
        receivedCount: updated.received_chunks.length,
        totalChunks: updated.total_chunks,
      });
    },
  );
}
