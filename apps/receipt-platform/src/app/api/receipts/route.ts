import { NextRequest, NextResponse } from "next/server";
import { canDeleteOwnedResource } from "@/lib/auth/guard";
import { getContainer } from "@/lib/container";
import { CURRENCY_CODE_RE } from "@/lib/currencies";
import { ReceiptPlatformSchema, SafeDateSchema } from "@/lib/cv/schema";
import { getEnv } from "@/lib/env";
import { withApiAudit } from "@/lib/http/api-audit";
import type { ReceiptSortDirection, ReceiptSortField, ReceiptStatus } from "@/lib/ports";

export const dynamic = "force-dynamic";

const VALID_SORTS = new Set<ReceiptSortField>([
  "created_at",
  "purchase_date",
  "merchant_name",
  "total_amount",
  "status",
  "total_desc",
  "total_asc",
]);
const VALID_SORT_DIRS = new Set<ReceiptSortDirection>(["asc", "desc"]);
const VALID_STATUSES = new Set<ReceiptStatus>([
  "pending",
  "processing",
  "needs_review",
  "verified",
  "failed",
]);

export async function GET(req: NextRequest) {
  return withApiAudit(req, { routeName: "/api/receipts" }, async (ctx) => {
    const sp = req.nextUrl.searchParams;
    const from = sp.get("from") ?? undefined;
    const to = sp.get("to") ?? undefined;
    if ((from && !SafeDateSchema.safeParse(from).success) || (to && !SafeDateSchema.safeParse(to).success)) {
      return NextResponse.json({ error: "Invalid date filter format (expected YYYY-MM-DD)." }, { status: 400 });
    }

    const sortParam = sp.get("sort") ?? undefined;
    if (sortParam && !VALID_SORTS.has(sortParam as ReceiptSortField)) {
      return NextResponse.json({ error: "Invalid sort parameter." }, { status: 400 });
    }

    const sortDirParam = sp.get("sort_dir") ?? undefined;
    if (sortDirParam && !VALID_SORT_DIRS.has(sortDirParam as ReceiptSortDirection)) {
      return NextResponse.json(
        { error: "Invalid sort_dir parameter (expected asc or desc)." },
        { status: 400 },
      );
    }

    const statusRaw = sp.get("status") ?? undefined;
    if (statusRaw && !VALID_STATUSES.has(statusRaw as ReceiptStatus)) {
      return NextResponse.json({ error: "Invalid status filter value." }, { status: 400 });
    }

    const page = Number(sp.get("page") ?? "1");
    const limit = Number(sp.get("limit") ?? "25");
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return NextResponse.json({ error: "Invalid pagination parameters." }, { status: 400 });
    }

    const platformRaw = sp.get("platform");
    let platform: ReturnType<typeof ReceiptPlatformSchema.parse> | undefined;
    if (platformRaw) {
      const parsedPlatform = ReceiptPlatformSchema.safeParse(platformRaw);
      if (!parsedPlatform.success) {
        return NextResponse.json({ error: "Invalid platform filter value." }, { status: 400 });
      }
      platform = parsedPlatform.data;
    }

    const currencyRaw = sp.get("currency")?.trim().toUpperCase() || undefined;
    if (currencyRaw && !CURRENCY_CODE_RE.test(currencyRaw)) {
      return NextResponse.json(
        { error: "Invalid currency filter (expected 3-letter ISO code)." },
        { status: 400 },
      );
    }

    const env = getEnv();
    const { queries } = getContainer();
    const result = await queries.listReceipts(env.DEFAULT_USER_ID, {
      from,
      to,
      merchant: sp.get("merchant") ?? undefined,
      platform,
      currency: currencyRaw,
      status: statusRaw as ReceiptStatus | undefined,
      sort: sortParam as ReceiptSortField | undefined,
      sort_dir: sortDirParam as ReceiptSortDirection | undefined,
      page,
      limit,
    });

    // Strip bulky raw_extraction_json on the list wire response while preserving review flags & delete ACL
    const items = result.items.map((r) => {
      const raw = r.raw_extraction_json as {
        _audit?: { review?: { grade?: unknown; canceled_banner?: unknown } };
      } | null;
      const auditReview = raw?._audit?.review;
      return {
        ...r,
        can_delete: canDeleteOwnedResource(ctx.actor, r.uploaded_by_user_id),
        raw_extraction_json: null,
        review_grade: typeof auditReview?.grade === "string" ? auditReview.grade : null,
        canceled_banner: typeof auditReview?.canceled_banner === "string" ? auditReview.canceled_banner : null,
      };
    });

    return NextResponse.json({ ...result, items });
  });
}
