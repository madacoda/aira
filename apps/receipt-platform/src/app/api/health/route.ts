import { NextResponse } from "next/server";
import { getContainer } from "@/lib/container";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const { queries, storage } = getContainer();
    const dbOk = await queries.ping();
    const storageRes = storage.healthCheck ? await storage.healthCheck() : { ok: true };
    const ok = dbOk && storageRes.ok;
    return NextResponse.json(
      {
        status: ok ? "ok" : "degraded",
        db: dbOk ? "up" : "down",
        storage: storageRes.ok ? "up" : "down",
        version: "1.0.0",
      },
      { status: ok ? 200 : 503 },
    );
  } catch (err) {
    return NextResponse.json(
      { status: "error", db: "down", storage: "unknown", error: err instanceof Error ? err.message : "Health check error" },
      { status: 503 },
    );
  }
}
