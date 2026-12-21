import { NextRequest, NextResponse } from "next/server";
import {
  SESSION_COOKIE_NAME,
  sanitizeReturnTo,
  verifySessionToken,
} from "@/lib/auth/session-token";

export async function proxy(request: NextRequest) {
  if (process.env.AUTH_REQUIRED !== "true") {
    return NextResponse.next();
  }

  const secret = process.env.AUTH_SESSION_SECRET ?? "";
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  const session = await verifySessionToken(token, secret);
  if (session) {
    return NextResponse.next();
  }

  const { pathname, search } = request.nextUrl;
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Authentication required." }, { status: 401 });
  }

  const loginUrl = request.nextUrl.clone();
  loginUrl.pathname = "/login";
  loginUrl.search = "";
  const nextTarget = sanitizeReturnTo(`${pathname}${search}`);
  if (nextTarget !== "/") {
    loginUrl.searchParams.set("next", nextTarget);
  }
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon\\.ico|robots\\.txt|sitemap\\.xml|manifest\\.webmanifest|theme-init\\.js|opengraph-image|twitter-image|brand/|icons/|login|api/health|api/auth/|api/receipts/upload|api/tools/parser-insight).*)",
  ],
};
