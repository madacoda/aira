import { NextRequest, NextResponse } from "next/server";
import { requireActor } from "@/lib/auth/guard";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const env = getEnv();
  const auth = await requireActor(req, { path: "/api/auth/me", method: "GET" });
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const { repo, parserUploads } = getContainer();
  const [receiptsCount, parserSummary] = await Promise.all([
    repo.countAllReceipts().catch(() => 0),
    parserUploads.getStorageSummary(env.MAX_PARSER_STORAGE_BYTES).catch(() => ({
      used_bytes: 0,
      quota_bytes: env.MAX_PARSER_STORAGE_BYTES,
      remaining_bytes: env.MAX_PARSER_STORAGE_BYTES,
      file_count: 0,
    })),
  ]);

  return NextResponse.json({
    auth_required: env.AUTH_REQUIRED === "true",
    user: auth.actor,
    quotas: {
      receipts_count: receiptsCount,
      receipts_limit: env.MAX_RECEIPTS_TOTAL,
      parser_used_bytes: parserSummary.used_bytes,
      parser_quota_bytes: parserSummary.quota_bytes,
      parser_file_count: parserSummary.file_count,
    },
  });
}
