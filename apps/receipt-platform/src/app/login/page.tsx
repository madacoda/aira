import { AlertTriangle, ShieldCheck } from "lucide-react";
import { AiraMark } from "@/components/brand/AiraMark";
import { sanitizeReturnTo } from "@/lib/auth/session-token";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export const dynamic = "force-dynamic";

const ERROR_COPY: Record<string, { title: string; detail: string }> = {
  banned: {
    title: "Account suspended",
    detail: "Your account has been restricted by an administrator. Contact the workspace owner if you believe this is an error.",
  },
  oauth_denied: {
    title: "Sign-in canceled",
    detail: "Google sign-in was canceled or denied. Click below to try again.",
  },
  state_mismatch: {
    title: "Session expired",
    detail: "Your sign-in request expired or cookies were blocked. Please try again.",
  },
  oauth_config: {
    title: "Authentication unavailable",
    detail: "Google OAuth credentials are not configured on this server yet.",
  },
  oauth_failed: {
    title: "Could not complete sign-in",
    detail: "Google sign-in verification failed. Please retry in a moment.",
  },
};

export default async function LoginPage(props: {
  searchParams: Promise<{ error?: string; next?: string }>;
}) {
  const sp = await props.searchParams;
  const errInfo = sp.error ? ERROR_COPY[sp.error] ?? ERROR_COPY.oauth_failed : null;
  const nextPath = sanitizeReturnTo(sp.next);
  const googleHref =
    nextPath !== "/" ? `/api/auth/google?next=${encodeURIComponent(nextPath)}` : "/api/auth/google";

  return (
    <div className="flex min-h-screen items-center justify-center bg-sidebar px-4 py-12">
      <Card className="w-full max-w-md border-border/90 shadow-sm">
        <CardHeader className="space-y-3 text-center">
          <div className="mx-auto flex size-12 items-center justify-center rounded-xl border border-border bg-background shadow-2xs">
            <AiraMark className="size-8 rounded-lg" />
          </div>
          <div className="space-y-1">
            <CardTitle className="text-xl font-semibold tracking-tight">Sign in to AIRA</CardTitle>
            <CardDescription className="text-xs">
              Shared food receipt ledger, AI spending assistant, and CSV parser tools.
            </CardDescription>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {errInfo && (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" aria-hidden="true" />
              <AlertTitle className="text-xs font-semibold">{errInfo.title}</AlertTitle>
              <AlertDescription className="text-xs">{errInfo.detail}</AlertDescription>
            </Alert>
          )}

          <a
            href={googleHref}
            className="inline-flex h-10 w-full items-center justify-center gap-2.5 rounded-lg border border-border bg-background px-4 text-sm font-medium text-foreground shadow-2xs transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <svg className="size-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="#4285F4"
                d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
              />
              <path
                fill="#34A853"
                d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
              />
              <path
                fill="#FBBC05"
                d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
              />
              <path
                fill="#EA4335"
                d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
              />
            </svg>
            <span>Continue with Google</span>
          </a>

          <div className="flex items-start gap-2 rounded-lg border border-border/70 bg-muted/40 p-3 text-[11px] text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
            <span>
              All signed-in reviewers share the workspace ledger and tools. Only the uploader or an
              admin can delete uploaded receipts and CSV datasets, and all edits are logged.
            </span>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
