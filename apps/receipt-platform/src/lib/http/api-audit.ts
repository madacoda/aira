import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { NextRequest, NextResponse } from "next/server";
import { LOCAL_DEV_ACTOR, requireActor } from "@/lib/auth/guard";
import { logger } from "@/lib/logger";
import type { ActorContext } from "@/lib/ports";

export interface ApiRequestContext {
  requestId: string;
  actor: ActorContext;
  clientIp: string | null;
  userAgent: string | null;
}

export function extractClientIp(req?: NextRequest): string | null {
  if (!req) return null;
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp && isIP(cfIp)) return cfIp;

  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first && isIP(first)) return first;
  }
  return null;
}

export async function withApiAudit(
  req: NextRequest | undefined,
  opts: { auth?: boolean; routeName?: string },
  handler: (ctx: ApiRequestContext) => Promise<Response>,
): Promise<Response> {
  const startedAt = Date.now();
  const requestId = randomUUID();
  const clientIp = extractClientIp(req);
  const userAgent = req?.headers.get("user-agent")?.slice(0, 512) ?? null;
  const method = req?.method ?? "GET";
  const path = opts.routeName ?? req?.nextUrl?.pathname ?? "/";

  let actor = LOCAL_DEV_ACTOR;
  if (opts.auth !== false) {
    const auth = await requireActor(req, { requestId, clientIp, userAgent, path, method });
    if (!auth.ok) {
      logger.warn("api.request", {
        request_id: requestId,
        method,
        path,
        status: auth.status,
        latency_ms: Date.now() - startedAt,
        client_ip: clientIp,
        outcome: "auth_rejected",
      });
      const denied = NextResponse.json({ error: auth.error }, { status: auth.status });
      denied.headers.set("X-Request-Id", requestId);
      return denied;
    }
    actor = auth.actor;
  }

  try {
    const res = await handler({ requestId, actor, clientIp, userAgent });
    res.headers.set("X-Request-Id", requestId);
    logger.info("api.request", {
      request_id: requestId,
      method,
      path,
      status: res.status,
      latency_ms: Date.now() - startedAt,
      actor_id: actor.id,
      actor_email: actor.email,
      client_ip: clientIp,
    });
    return res;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Internal server error.";
    logger.error("api.request", {
      request_id: requestId,
      method,
      path,
      status: 500,
      latency_ms: Date.now() - startedAt,
      actor_id: actor.id,
      actor_email: actor.email,
      client_ip: clientIp,
      error: message,
    });
    const fail = NextResponse.json({ error: message }, { status: 500 });
    fail.headers.set("X-Request-Id", requestId);
    return fail;
  }
}
