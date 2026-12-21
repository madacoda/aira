import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { cookieSecureFlag, requireActor } from "@/lib/auth/guard";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-token";
import { getContainer } from "@/lib/container";
import { getEnv } from "@/lib/env";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const env = getEnv();
  const requestId = randomUUID();
  const auth = await requireActor(req, { requestId, path: "/api/auth/logout", method: "POST" });

  if (auth.ok && auth.actor.id) {
    const { auditLogs } = getContainer();
    await auditLogs
      .record({
        request_id: requestId,
        actor_id: auth.actor.id,
        actor_email: auth.actor.email,
        actor_name: auth.actor.name,
        action: "auth.logout",
        resource_type: "auth",
        resource_id: auth.actor.id,
        http_method: "POST",
        http_path: "/api/auth/logout",
        status_code: 200,
        client_ip: req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0] ?? null,
        user_agent: req.headers.get("user-agent"),
      })
      .catch(() => undefined);
  }

  const res = NextResponse.json({ ok: true });
  res.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: "",
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecureFlag(env, req),
    path: "/",
    maxAge: 0,
  });
  return res;
}
