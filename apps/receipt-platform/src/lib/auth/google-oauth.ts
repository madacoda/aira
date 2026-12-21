import { createHash, randomBytes } from "node:crypto";
import type { NextRequest } from "next/server";
import type { AppEnv } from "../env";

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_ENDPOINT = "https://openidconnect.googleapis.com/v1/userinfo";
const VALID_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

export interface GoogleProfile {
  sub: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

export function randomToken(byteLength = 32): string {
  return randomBytes(byteLength).toString("base64url");
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  return { codeVerifier, codeChallenge };
}

export function resolvePublicOrigin(req: NextRequest, env: AppEnv): string {
  const configured = env.NEXT_PUBLIC_SITE_URL.trim();
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      // Fall back to request headers if NEXT_PUBLIC_SITE_URL is malformed
    }
  }
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const host = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || req.headers.get("host")?.trim();
  if (proto && host) {
    return `${proto}://${host}`;
  }
  return req.nextUrl.origin;
}

export function buildGoogleAuthorizationUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}): string {
  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

export function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed Google ID token.");
  }
  const jsonText = Buffer.from(parts[1]!, "base64url").toString("utf8");
  return JSON.parse(jsonText) as Record<string, unknown>;
}

export async function exchangeGoogleCode(params: {
  code: string;
  codeVerifier: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  expectedNonce: string;
  fetchImpl?: typeof fetch;
  nowSec?: number;
}): Promise<GoogleProfile> {
  const doFetch = params.fetchImpl ?? fetch;
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);

  const tokenRes = await doFetch(GOOGLE_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: params.code,
      client_id: params.clientId,
      client_secret: params.clientSecret,
      redirect_uri: params.redirectUri,
      grant_type: "authorization_code",
      code_verifier: params.codeVerifier,
    }).toString(),
  });

  if (!tokenRes.ok) {
    throw new Error(`Google token exchange failed (HTTP ${tokenRes.status}).`);
  }

  const tokenJson = (await tokenRes.json()) as {
    access_token?: string;
    id_token?: string;
    error?: string;
  };
  if (!tokenJson.access_token || !tokenJson.id_token) {
    throw new Error(tokenJson.error ?? "Google token response missing access_token or id_token.");
  }

  const idClaims = decodeJwtPayload(tokenJson.id_token);
  if (typeof idClaims.iss !== "string" || !VALID_ISSUERS.has(idClaims.iss)) {
    throw new Error("Google ID token issuer mismatch.");
  }
  if (idClaims.aud !== params.clientId) {
    throw new Error("Google ID token audience mismatch.");
  }
  if (typeof idClaims.exp !== "number" || idClaims.exp <= nowSec - 60) {
    throw new Error("Google ID token expired.");
  }
  if (idClaims.nonce !== params.expectedNonce) {
    throw new Error("Google ID token nonce mismatch.");
  }
  if (typeof idClaims.sub !== "string" || !idClaims.sub) {
    throw new Error("Google ID token missing subject.");
  }
  if (idClaims.email_verified === false) {
    throw new Error("Google email is not verified.");
  }

  const userRes = await doFetch(GOOGLE_USERINFO_ENDPOINT, {
    headers: { authorization: `Bearer ${tokenJson.access_token}` },
  });
  if (!userRes.ok) {
    throw new Error(`Google userinfo fetch failed (HTTP ${userRes.status}).`);
  }

  const userInfo = (await userRes.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
  };

  if (userInfo.sub !== idClaims.sub) {
    throw new Error("Google userinfo subject does not match ID token.");
  }
  if (userInfo.email_verified !== true || typeof userInfo.email !== "string" || !userInfo.email.trim()) {
    throw new Error("Google account email must be verified.");
  }

  const email = userInfo.email.trim().toLowerCase();
  const name = typeof userInfo.name === "string" && userInfo.name.trim() ? userInfo.name.trim() : email;
  const avatarUrl = typeof userInfo.picture === "string" && userInfo.picture.trim() ? userInfo.picture.trim() : null;

  return {
    sub: userInfo.sub,
    email,
    name,
    avatarUrl,
  };
}
