import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { exchangeGoogleCode, resolvePublicOrigin } from "@/lib/auth/google-oauth";
import { cookieSecureFlag } from "@/lib/auth/guard";
import {
  OAUTH_STATE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  sanitizeReturnTo,
  signSessionToken,
  verifyOAuthState,
} from "@/lib/auth/session-token";
import { getContainer } from "@/lib/container";
import { assertAuthConfigReady, getEnv, parseAdminEmails } from "@/lib/env";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

function extractIp(req: NextRequest): string | null {
  const cf = req.headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  const xff = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return xff || null;
}

export async function GET(req: NextRequest) {
  const env = getEnv();
  const origin = resolvePublicOrigin(req, env);
  const requestId = randomUUID();

  if (env.AUTH_REQUIRED !== "true") {
    return NextResponse.redirect(new URL("/", origin));
  }

  try {
    assertAuthConfigReady(env);
  } catch {
    return NextResponse.redirect(new URL("/login?error=oauth_config", origin));
  }

  const clearStateCookie = (res: NextResponse) => {
    res.cookies.set({
      name: OAUTH_STATE_COOKIE_NAME,
      value: "",
      httpOnly: true,
      sameSite: "lax",
      secure: cookieSecureFlag(env, req),
      path: "/",
      maxAge: 0,
    });
    return res;
  };

  const oauthError = req.nextUrl.searchParams.get("error");
  if (oauthError) {
    return clearStateCookie(NextResponse.redirect(new URL("/login?error=oauth_denied", origin)));
  }

  const code = req.nextUrl.searchParams.get("code");
  const stateParam = req.nextUrl.searchParams.get("state");
  const rawStateCookie = req.cookies.get(OAUTH_STATE_COOKIE_NAME)?.value;
  const verifiedState = await verifyOAuthState(rawStateCookie, env.AUTH_SESSION_SECRET);

  if (!code || !stateParam || !verifiedState || verifiedState.state !== stateParam) {
    return clearStateCookie(NextResponse.redirect(new URL("/login?error=state_mismatch", origin)));
  }

  try {
    const redirectUri = `${origin}/api/auth/callback/google`;
    const profile = await exchangeGoogleCode({
      code,
      codeVerifier: verifiedState.code_verifier,
      clientId: env.GOOGLE_CLIENT_ID.trim(),
      clientSecret: env.GOOGLE_CLIENT_SECRET.trim(),
      redirectUri,
      expectedNonce: verifiedState.nonce,
    });

    const { authUsers, auditLogs } = getContainer();
    const user = await authUsers.upsertGoogleUser({
      googleSub: profile.sub,
      email: profile.email,
      name: profile.name,
      avatarUrl: profile.avatarUrl,
      adminEmails: parseAdminEmails(env.ADMIN_EMAILS),
    });

    const clientIp = extractIp(req);
    const userAgent = req.headers.get("user-agent");

    if (user.is_banned) {
      await auditLogs
        .record({
          request_id: requestId,
          actor_id: user.id,
          actor_email: user.email,
          actor_name: user.name,
          action: "auth.denied_banned",
          resource_type: "auth",
          resource_id: user.id,
          http_method: "GET",
          http_path: "/api/auth/callback/google",
          status_code: 403,
          client_ip: clientIp,
          user_agent: userAgent,
          after_json: { banned_reason: user.banned_reason },
        })
        .catch(() => undefined);
      return clearStateCookie(NextResponse.redirect(new URL("/login?error=banned", origin)));
    }

    const sessionToken = await signSessionToken(user.id, env.AUTH_SESSION_SECRET);
    await auditLogs
      .record({
        request_id: requestId,
        actor_id: user.id,
        actor_email: user.email,
        actor_name: user.name,
        action: "auth.login",
        resource_type: "auth",
        resource_id: user.id,
        http_method: "GET",
        http_path: "/api/auth/callback/google",
        status_code: 302,
        client_ip: clientIp,
        user_agent: userAgent,
        after_json: { role: user.role },
      })
      .catch(() => undefined);

    logger.info("api.request", {
      request_id: requestId,
      method: "GET",
      path: "/api/auth/callback/google",
      status: 302,
      actor_id: user.id,
      actor_email: user.email,
      client_ip: clientIp,
    });

    const dest = new URL(sanitizeReturnTo(verifiedState.return_to), origin);
    const res = clearStateCookie(NextResponse.redirect(dest));
    res.cookies.set({
      name: SESSION_COOKIE_NAME,
      value: sessionToken,
      httpOnly: true,
      sameSite: "lax",
      secure: cookieSecureFlag(env, req),
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    });
    return res;
  } catch (err) {
    logger.warn("Google OAuth callback failed", {
      request_id: requestId,
      error: err instanceof Error ? err.message : String(err),
    });
    return clearStateCookie(NextResponse.redirect(new URL("/login?error=oauth_failed", origin)));
  }
}
