import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { safeRecordAudit } from "@/lib/audit/service";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";
import { PayloadTooLargeError, readBoundedBody } from "@/lib/http/bounded-body";
import {
  computeChunkPlan,
  sanitizeUploadFileName,
  verifyPresentChunksOnDisk,
} from "@/lib/parser/chunked-upload";
import { resolveRustInspectBinary } from "@/lib/parser/native-bridge";
import {
  MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER,
  UPLOAD_SESSION_TTL_HOURS,
} from "@/lib/parser/types";
import { validateParserExtension } from "@/lib/parser/upload-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const InitSessionSchema = z.object({
  fileName: z.string().trim().min(1).max(260),
  fileSize: z.number().int().positive(),
  chunkSize: z.number().int().positive().optional(),
  fingerprint: z.string().trim().min(1).max(256).optional(),
});

export async function POST(req: NextRequest) {
  return withApiAudit(
    req,
    { routeName: "/api/tools/parser-insight/uploads/sessions" },
    async (ctx) => {
      const env = getEnv();
      let raw: Buffer;
      try {
        raw = await readBoundedBody(req, 16 * 1024);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          return NextResponse.json({ error: "Request payload too large." }, { status: 413 });
        }
        throw err;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw.toString("utf8"));
      } catch {
        return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
      }

      const body = InitSessionSchema.safeParse(parsedJson);
      if (!body.success) {
        return NextResponse.json(
          { error: "Invalid upload session parameters.", details: body.error.flatten() },
          { status: 400 },
        );
      }

      const fileName = sanitizeUploadFileName(body.data.fileName);
      const fileSize = body.data.fileSize;
      if (fileSize > env.MAX_PARSER_FILE_BYTES) {
        return NextResponse.json(
          {
            error: `File exceeds maximum supported size (${Math.round(env.MAX_PARSER_FILE_BYTES / 1_048_576)} MB).`,
          },
          { status: 413 },
        );
      }

      const extCheck = validateParserExtension(fileName);
      if (!extCheck.ok) {
        return NextResponse.json({ error: extCheck.error }, { status: extCheck.status });
      }

      if (extCheck.ext === ".zip" && !resolveRustInspectBinary()) {
        return NextResponse.json(
          {
            error:
              "Native Rust engine 'aira-csv-inspect' is not built yet. ZIP archives require the native engine.",
          },
          { status: 503 },
        );
      }

      const { chunkSize, totalChunks } = computeChunkPlan(fileSize, body.data.chunkSize ?? 0);
      const { parserUploadSessions, storage, auditLogs } = getContainer();

      const result = await parserUploadSessions.createOrResumeSessionWithQuota(
        {
          uploaded_by_user_id: ctx.actor.id,
          uploaded_by_email: ctx.actor.email,
          uploaded_by_name: ctx.actor.name,
          original_filename: fileName,
          file_ext: extCheck.ext,
          file_size_bytes: fileSize,
          chunk_size_bytes: chunkSize,
          total_chunks: totalChunks,
          file_fingerprint: body.data.fingerprint ?? null,
          ttl_hours: UPLOAD_SESSION_TTL_HOURS,
        },
        env.MAX_PARSER_STORAGE_BYTES,
        MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER,
      );

      if (!result.ok) {
        if (result.reason === "too_many_sessions") {
          return NextResponse.json(
            {
              error: `Too many active upload sessions (${result.activeSessions}/${MAX_ACTIVE_UPLOAD_SESSIONS_PER_USER}). Finish or cancel an existing upload first.`,
            },
            { status: 429, headers: { "Retry-After": "60" } },
          );
        }
        const quotaGiB = (env.MAX_PARSER_STORAGE_BYTES / (1024 * 1024 * 1024)).toFixed(2);
        const usedMiB = ((result.quota?.used_bytes ?? 0) / (1024 * 1024)).toFixed(1);
        return NextResponse.json(
          {
            error: `Parser storage quota (${quotaGiB} GiB) exceeded (${usedMiB} MiB used including active uploads). Delete a saved dataset you own or cancel pending uploads.`,
            quota: result.quota,
          },
          { status: 507 },
        );
      }

      const { session, resumed, quota } = result;
      const receivedChunks = resumed
        ? await verifyPresentChunksOnDisk(
            storage,
            session.id,
            session.file_size_bytes,
            session.chunk_size_bytes,
            session.received_chunks,
          )
        : [];

      await safeRecordAudit(auditLogs, {
        request_id: ctx.requestId,
        actor_id: ctx.actor.id,
        actor_email: ctx.actor.email,
        actor_name: ctx.actor.name,
        action: resumed ? "parser_upload.session_resumed" : "parser_upload.session_started",
        resource_type: "parser_upload",
        resource_id: session.id,
        http_method: "POST",
        http_path: "/api/tools/parser-insight/uploads/sessions",
        status_code: resumed ? 200 : 201,
        client_ip: ctx.clientIp,
        user_agent: ctx.userAgent,
        after_json: {
          original_filename: session.original_filename,
          file_size_bytes: session.file_size_bytes,
          chunk_size_bytes: session.chunk_size_bytes,
          total_chunks: session.total_chunks,
          received_count: receivedChunks.length,
          resumed,
        },
      });

      return NextResponse.json(
        {
          sessionId: session.id,
          fileName: session.original_filename,
          fileSize: session.file_size_bytes,
          chunkSize: session.chunk_size_bytes,
          totalChunks: session.total_chunks,
          receivedChunks,
          resumed,
          status: session.status,
          expiresAt: session.expires_at,
          quota,
        },
        { status: resumed ? 200 : 201 },
      );
    },
  );
}
