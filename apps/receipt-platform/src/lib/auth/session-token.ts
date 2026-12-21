export const SESSION_COOKIE_NAME = "aira_session";
export const OAUTH_STATE_COOKIE_NAME = "aira_oauth_state";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

export interface SessionPayload {
  uid: string;
  iat: number;
  exp: number;
}

export interface OAuthStatePayload {
  state: string;
  nonce: string;
  code_verifier: string;
  return_to: string;
  exp: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  try {
    const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signPayload(payload: object, secret: string): Promise<string> {
  const body = toBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(body));
  return `${body}.${toBase64Url(new Uint8Array(sig))}`;
}

async function verifyPayload<T extends { exp: number }>(
  token: string | undefined | null,
  secret: string,
  nowMs = Date.now(),
): Promise<T | null> {
  if (!token || !secret || secret.length < 32) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  const sigPart = token.slice(dot + 1);
  const sigBytes = fromBase64Url(sigPart);
  if (!sigBytes) return null;

  try {
    const key = await importHmacKey(secret);
    const sigCopy = new Uint8Array(sigBytes.length);
    sigCopy.set(sigBytes);
    const ok = await crypto.subtle.verify("HMAC", key, sigCopy, textEncoder.encode(body));
    if (!ok) return null;
    const rawBytes = fromBase64Url(body);
    if (!rawBytes) return null;
    const parsed = JSON.parse(textDecoder.decode(rawBytes)) as Partial<T>;
    if (typeof parsed.exp !== "number" || parsed.exp * 1000 <= nowMs) return null;
    return parsed as T;
  } catch {
    return null;
  }
}

export async function signSessionToken(
  userId: string,
  secret: string,
  nowMs = Date.now(),
  ttlSeconds = SESSION_TTL_SECONDS,
): Promise<string> {
  const iat = Math.floor(nowMs / 1000);
  const payload: SessionPayload = { uid: userId, iat, exp: iat + ttlSeconds };
  return signPayload(payload, secret);
}

export async function verifySessionToken(
  token: string | undefined | null,
  secret: string,
  nowMs = Date.now(),
): Promise<SessionPayload | null> {
  const parsed = await verifyPayload<SessionPayload>(token, secret, nowMs);
  if (!parsed || typeof parsed.uid !== "string" || !parsed.uid) return null;
  return parsed;
}

export async function signOAuthState(payload: OAuthStatePayload, secret: string): Promise<string> {
  return signPayload(payload, secret);
}

export async function verifyOAuthState(
  token: string | undefined | null,
  secret: string,
  nowMs = Date.now(),
): Promise<OAuthStatePayload | null> {
  const parsed = await verifyPayload<OAuthStatePayload>(token, secret, nowMs);
  if (
    !parsed ||
    typeof parsed.state !== "string" ||
    typeof parsed.nonce !== "string" ||
    typeof parsed.code_verifier !== "string"
  ) {
    return null;
  }
  return parsed;
}

export function sanitizeReturnTo(raw?: string | null): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) return "/";
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return "/";
  if (trimmed === "/login" || trimmed.startsWith("/login?") || trimmed.startsWith("/api/")) return "/";
  return trimmed;
}
