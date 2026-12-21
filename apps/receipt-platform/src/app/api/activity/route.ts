import { NextRequest, NextResponse } from "next/server";
import { getContainer } from "@/lib/container";
import { SafeDateSchema } from "@/lib/cv/schema";
import { withApiAudit } from "@/lib/http/api-audit";
import type { AuditResourceType } from "@/lib/ports";

export const dynamic = "force-dynamic";

const VALID_RESOURCE_TYPES = new Set<AuditResourceType>([
  "auth",
  "receipt",
  "parser_upload",
  "chat_session",
  "user",
]);

export async function GET(req: NextRequest) {
  return withApiAudit(req, { routeName: "/api/activity" }, async () => {
    const sp = req.nextUrl.searchParams;
    const action = sp.get("action")?.trim() || undefined;
    const actorEmail = sp.get("actor_email")?.trim() || undefined;
    const resourceRaw = sp.get("resource_type")?.trim() || undefined;
    if (resourceRaw && !VALID_RESOURCE_TYPES.has(resourceRaw as AuditResourceType)) {
      return NextResponse.json({ error: "Invalid resource_type filter." }, { status: 400 });
    }
    const from = sp.get("from")?.trim() || undefined;
    const to = sp.get("to")?.trim() || undefined;
    if ((from && !SafeDateSchema.safeParse(from).success) || (to && !SafeDateSchema.safeParse(to).success)) {
      return NextResponse.json({ error: "Invalid date filter format (expected YYYY-MM-DD)." }, { status: 400 });
    }

    const page = Number(sp.get("page") ?? "1");
    const limit = Number(sp.get("limit") ?? "25");
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return NextResponse.json({ error: "Invalid pagination parameters." }, { status: 400 });
    }

    const { auditLogs } = getContainer();
    const result = await auditLogs.listActivity({
      action,
      resource_type: resourceRaw as AuditResourceType | undefined,
      actor_email: actorEmail,
      from,
      to,
      page,
      limit,
    });
    return NextResponse.json(result);
  });
}
