import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { getContainer } from "../container";
import { getEnv, type AppEnv } from "../env";
import type { ActorContext } from "../ports";
import { SESSION_COOKIE_NAME, verifySessionToken } from "./session-token";

export const LOCAL_DEV_ACTOR: ActorContext = {
  id: null,
  email: "local-dev@aira.local",
  name: "Local Dev",
  avatar_url: null,
  role: "admin",
  is_banned: false,
  is_local_dev: true,
};

export type ActorAuthOutcome =
  | { ok: true; actor: ActorContext }
  | { ok: false; status: 401 | 403; error: string; reason?: string | null };

export function canDeleteOwnedResource(
  actor: Pick<ActorContext, "id" | "role">,
  uploadedByUserId: string | null | undefined,
): boolean {
  if (actor.role === "admin") return true;
  if (!actor.id || !uploadedByUserId) return false;
  return actor.id === uploadedByUserId;
}

export function cookieSecureFlag(env: AppEnv, req?: NextRequest): boolean {
  if (env.NEXT_PUBLIC_SITE_URL.trim().startsWith("https://")) return true;
  if (env.NEXT_PUBLIC_SITE_URL.trim().startsWith("http://")) return false;
  const forwardedProto = req?.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (forwardedProto) return forwardedProto === "https";
  return req?.nextUrl.protocol === "https:";
}

export async function requireActor(
  req?: NextRequest,
  auditMeta?: {
    requestId?: string;
    clientIp?: string | null;
    userAgent?: string | null;
    path?: string;
    method?: string;
  },
): Promise<ActorAuthOutcome> {
  const env = getEnv();
  if (env.AUTH_REQUIRED !== "true") {
    return { ok: true, actor: LOCAL_DEV_ACTOR };
  }

  const token = req?.cookies.get(SESSION_COOKIE_NAME)?.value;
  const payload = await verifySessionToken(token, env.AUTH_SESSION_SECRET);
  if (!payload) {
    return { ok: false, status: 401, error: "Authentication required." };
  }

  const { authUsers, auditLogs } = getContainer();
  const user = await authUsers.findUserById(payload.uid);
  if (!user) {
    return { ok: false, status: 401, error: "Session is no longer valid." };
  }

  if (user.is_banned) {
    await auditLogs
      .record({
        request_id: auditMeta?.requestId ?? randomUUID(),
        actor_id: user.id,
        actor_email: user.email,
        actor_name: user.name,
        action: "auth.denied_banned",
        resource_type: "auth",
        resource_id: user.id,
        http_method: auditMeta?.method ?? req?.method ?? null,
        http_path: auditMeta?.path ?? req?.nextUrl.pathname ?? null,
        status_code: 403,
        client_ip: auditMeta?.clientIp ?? null,
        user_agent: auditMeta?.userAgent ?? req?.headers.get("user-agent") ?? null,
        after_json: { banned_reason: user.banned_reason },
      })
      .catch(() => undefined);

    return {
      ok: false,
      status: 403,
      error: user.banned_reason
        ? `Account suspended: ${user.banned_reason}`
        : "Account suspended.",
      reason: user.banned_reason,
    };
  }

  void authUsers.touchLastSeen(user.id).catch(() => undefined);

  return {
    ok: true,
    actor: {
      id: user.id,
      email: user.email,
      name: user.name,
      avatar_url: user.avatar_url,
      role: user.role,
      is_banned: user.is_banned,
    },
  };
}
