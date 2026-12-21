import { NextRequest } from "next/server";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";
import { serveReceiptFile } from "@/lib/storage/serve-file";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withApiAudit(req, { routeName: "/api/receipts/[id]/file" }, async () => {
    const { id } = await context.params;
    const { queries, storage } = getContainer();
    return serveReceiptFile(req, id, { queries, storage, userId: getEnv().DEFAULT_USER_ID });
  });
}

export async function HEAD(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  return withApiAudit(req, { routeName: "/api/receipts/[id]/file" }, async () => {
    const { id } = await context.params;
    const { queries, storage } = getContainer();
    return serveReceiptFile(req, id, { queries, storage, userId: getEnv().DEFAULT_USER_ID, headOnly: true });
  });
}
