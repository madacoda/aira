import { NextRequest, NextResponse } from "next/server";
import { canDeleteOwnedResource } from "@/lib/auth/guard";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  return withApiAudit(req, { routeName: "/api/tools/parser-insight/uploads" }, async (ctx) => {
    const env = getEnv();
    const { parserUploads } = getContainer();
    const [uploads, quota] = await Promise.all([
      parserUploads.listUploads(200),
      parserUploads.getStorageSummary(env.MAX_PARSER_STORAGE_BYTES),
    ]);

    return NextResponse.json({
      uploads: uploads.map((u) => ({
        ...u,
        can_delete: canDeleteOwnedResource(ctx.actor, u.uploaded_by_user_id),
      })),
      quota,
    });
  });
}
