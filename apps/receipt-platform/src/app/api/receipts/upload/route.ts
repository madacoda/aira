import { NextRequest, NextResponse } from "next/server";
import { safeRecordAudit } from "@/lib/audit/service";
import { getContainer } from "@/lib/container";
import { MAX_UPLOAD_BYTES } from "@/lib/cv/magic-bytes";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";
import { PayloadTooLargeError, readBoundedBody } from "@/lib/http/bounded-body";

export const dynamic = "force-dynamic";

const MAX_UPLOAD_MULTIPART_BYTES = MAX_UPLOAD_BYTES + 1024 * 1024;

export async function POST(req: NextRequest) {
  return withApiAudit(req, { routeName: "/api/receipts/upload" }, async (ctx) => {
    let rawBody: Buffer;
    try {
      rawBody = await readBoundedBody(req, MAX_UPLOAD_MULTIPART_BYTES);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return NextResponse.json({ error: "Payload exceeds 10 MB upload limit." }, { status: 413 });
      }
      throw err;
    }

    const formData = await new Response(new Uint8Array(rawBody), {
      headers: { "content-type": req.headers.get("content-type") ?? "" },
    })
      .formData()
      .catch(() => null);
    const file = formData?.get("file");
    if (!formData || !(file instanceof File)) {
      return NextResponse.json({ error: "Missing multipart 'file' field." }, { status: 400 });
    }
    const timezone = typeof formData.get("timezone") === "string" ? String(formData.get("timezone")) : undefined;
    const buffer = Buffer.from(await file.arrayBuffer());

    const env = getEnv();
    const { service, auditLogs } = getContainer();
    const outcome = await service.intakeUpload(env.DEFAULT_USER_ID, buffer, timezone ?? env.DEFAULT_TIMEZONE, {
      actor: ctx.actor,
    });

    if (outcome.kind === "invalid" || outcome.kind === "quota_exceeded" || outcome.kind === "rate_limited") {
      return NextResponse.json({ error: outcome.error }, { status: outcome.status });
    }
    if (outcome.kind === "duplicate") {
      return NextResponse.json(
        { error: outcome.error, existing_receipt_id: outcome.existing_receipt_id },
        { status: 409 },
      );
    }

    await safeRecordAudit(auditLogs, {
      request_id: ctx.requestId,
      actor_id: ctx.actor.id,
      actor_email: ctx.actor.email,
      actor_name: ctx.actor.name,
      action: "receipt.created",
      resource_type: "receipt",
      resource_id: outcome.receipt!.id,
      http_method: "POST",
      http_path: "/api/receipts/upload",
      status_code: 202,
      client_ip: ctx.clientIp,
      user_agent: ctx.userAgent,
      after_json: {
        file_mime_type: outcome.receipt!.file_mime_type,
        file_size_bytes: outcome.receipt!.file_size_bytes,
        file_sha256: outcome.receipt!.file_sha256,
        receipt_timezone: outcome.receipt!.receipt_timezone,
      },
    });

    return NextResponse.json(
      {
        receipt_id: outcome.receipt!.id,
        job_id: outcome.job_id,
        status: outcome.receipt!.status,
      },
      { status: 202 },
    );
  });
}
