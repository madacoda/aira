import { NextRequest, NextResponse } from "next/server";
import {
  buildGoogleAuthorizationUrl,
  createPkcePair,
  randomToken,
  resolvePublicOrigin,
} from "@/lib/auth/google-oauth";
import { cookieSecureFlag } from "@/lib/auth/guard";
import {
  OAUTH_STATE_COOKIE_NAME,
  OAUTH_STATE_TTL_SECONDS,
  sanitizeReturnTo,
  signOAuthState,
} from "@/lib/auth/session-token";
import { assertAuthConfigReady, getEnv } from "@/lib/env";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const env = getEnv();
  const origin = resolvePublicOrigin(req, env);
  if (env.AUTH_REQUIRED !== "true") {
    return NextResponse.redirect(new URL("/", origin));
  }

  try {
    assertAuthConfigReady(env);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "OAuth configuration error." },
      { status: 503 },
    );
  }

  const returnTo = sanitizeReturnTo(req.nextUrl.searchParams.get("next"));
  const state = randomToken(24);
  const nonce = randomToken(24);
  const { codeVerifier, codeChallenge } = createPkcePair();
  const exp = Math.floor(Date.now() / 1000) + OAUTH_STATE_TTL_SECONDS;

  const signedState = await signOAuthState(
    { state, nonce, code_verifier: codeVerifier, return_to: returnTo, exp },
    env.AUTH_SESSION_SECRET,
  );

  const redirectUri = `${origin}/api/auth/callback/google`;
  const googleUrl = buildGoogleAuthorizationUrl({
    clientId: env.GOOGLE_CLIENT_ID.trim(),
    redirectUri,
    state,
    nonce,
    codeChallenge,
  });

  const res = NextResponse.redirect(googleUrl);
  res.cookies.set({
    name: OAUTH_STATE_COOKIE_NAME,
    value: signedState,
    httpOnly: true,
    sameSite: "lax",
    secure: cookieSecureFlag(env, req),
    path: "/",
    maxAge: OAUTH_STATE_TTL_SECONDS,
  });
  return res;
}
