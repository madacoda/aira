import { formatPlatformLabel } from "../../platforms";
import { UUID_RE } from "./nlu";
import {
  fmtMoney,
  formatHumanRange,
  merchantLabel,
  renderSystemExplanation,
  summarizeReviewReasons,
} from "./presenter";
import { execTool, type HandlerContext, type PendingReceiptRow } from "./tool-runner";
import type { LocalAgentResponse } from "./types";

export async function handleDetail(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const id = UUID_RE.exec(ctx.question)![1]!;
  const detail = (await execTool(ctx.tools.get_receipt_detail, { receipt_id: id }, "call-detail-1")) as {
    error?: string;
    receipt_id?: string;
    merchant_name?: string;
    platform?: string;
    purchase_local_date?: string;
    currency?: string;
    total_amount?: number;
    non_food_amount?: number;
    food_evidence?: string | null;
    status?: string;
    items?: Array<{ raw_name: string; quantity: number; line_total: number; category?: string }>;
  };
  ctx.invocations.push({ toolName: "get_receipt_detail", input: { receipt_id: id }, output: detail });
  if (detail.error || !detail.receipt_id) {
    return {
      text: ctx.lang === "id" ? `Struk \`${id.slice(0, 8)}\` tidak ditemukan.` : `Receipt \`${id.slice(0, 8)}\` was not found.`,
      toolInvocations: ctx.invocations,
    };
  }
  const currency = detail.currency ?? "IDR";
  const grossTotal = detail.total_amount ?? 0;
  const nonFoodAmount = detail.non_food_amount ?? 0;
  const foodSpend = Math.max(0, Math.round((grossTotal - nonFoodAmount) * 100) / 100);
  const nonFoodTag = ctx.lang === "id" ? " _(bukan makanan, tidak dihitung)_" : " _(non-food, excluded)_";
  const itemsList = (detail.items ?? [])
    .map(
      (i) =>
        `- ${i.quantity}x ${i.raw_name} (${fmtMoney(currency, i.line_total)})${i.category === "non_food" ? nonFoodTag : ""}`,
    )
    .join("\n");
  const totalBlock =
    nonFoodAmount > 0
      ? ctx.lang === "id"
        ? `Total struk: ${fmtMoney(currency, grossTotal)}\nBarang bukan makanan: -${fmtMoney(currency, nonFoodAmount)}\nPengeluaran makanan: **${fmtMoney(currency, foodSpend)}**`
        : `Receipt total: ${fmtMoney(currency, grossTotal)}\nNon-food excluded: -${fmtMoney(currency, nonFoodAmount)}\nFood spend: **${fmtMoney(currency, foodSpend)}**`
      : `Total: **${fmtMoney(currency, grossTotal)}**`;
  return {
    text: `**${merchantLabel(detail.merchant_name, ctx.lang, detail.status !== "verified")}** (${detail.purchase_local_date}, ${formatPlatformLabel(detail.platform ?? "other")}, status: ${detail.status})\n\n${itemsList}\n\n${totalBlock}`,
    toolInvocations: ctx.invocations,
  };
}

export async function handlePending(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const scope = ctx.resolved.pendingScopeRange;
  const input = {
    status: "needs_review" as const,
    ...(scope ? { from: scope.start_date, to: scope.end_date } : {}),
    sort: "created_at" as const,
    limit: 20,
  };
  const res = (await execTool(ctx.tools.list_receipts, input, "call-pending-1")) as {
    total: number;
    items: PendingReceiptRow[];
  };
  ctx.invocations.push({ toolName: "list_receipts", input, output: res });

  if (res.total === 0) {
    return {
      text:
        ctx.lang === "id"
          ? "Semua struk kamu sudah dicek semua, beres!"
          : "You're all caught up, no receipts need review right now.",
      toolInvocations: ctx.invocations,
    };
  }

  const rows = res.items.map((r) => {
    const reason = scope ? `\n   ${summarizeReviewReasons(r, ctx.lang)}` : "";
    return `- **${merchantLabel(r.merchant_name, ctx.lang, true)}** (${r.purchase_local_date}, ${formatPlatformLabel(r.platform)}, ${fmtMoney(r.currency, r.total_amount)})${reason}`;
  });
  const scopeLabel = scope ? ` (${formatHumanRange(scope, ctx.todayIso, ctx.yesterdayIso, ctx.lang)})` : "";
  return {
    text:
      ctx.lang === "id"
        ? `Masih ada **${res.total} struk**${scopeLabel} yang menunggu dicek dulu nih:\n\n${rows.join("\n")}\n\nKamu bisa cek dan konfirmasi di halaman **Receipts** ya.`
        : `You have **${res.total} receipt${res.total === 1 ? "" : "s"}**${scopeLabel} waiting for a quick review:\n\n${rows.join("\n")}\n\nHead to **Receipts** whenever you're ready to verify them.`,
    toolInvocations: ctx.invocations,
  };
}

export async function handleExplainSystem(ctx: HandlerContext): Promise<LocalAgentResponse> {
  const topic = ctx.resolved.explainTopic ?? "capabilities";
  const intro = renderSystemExplanation(topic, ctx.lang);
  if (topic !== "pending_exclusion") {
    return { text: intro, toolInvocations: ctx.invocations };
  }

  const scope = ctx.resolved.pendingScopeRange;
  const input = {
    status: "needs_review" as const,
    ...(scope ? { from: scope.start_date, to: scope.end_date } : {}),
    sort: "created_at" as const,
    limit: 10,
  };
  const res = (await execTool(ctx.tools.list_receipts, input, "call-explain-pending")) as {
    total: number;
    items: PendingReceiptRow[];
  };
  ctx.invocations.push({ toolName: "list_receipts", input, output: res });

  if (res.total === 0) {
    return {
      text:
        ctx.lang === "id"
          ? `${intro}\n\nSekarang semua struk kamu sudah dicek semua kok, nggak ada yang tertahan.`
          : `${intro}\n\nRight now everything is already verified, nothing is held back.`,
      toolInvocations: ctx.invocations,
    };
  }

  const MAX_SHOWN = 8;
  const bullets = res.items.slice(0, MAX_SHOWN).map((r) => {
    const reason = summarizeReviewReasons(r, ctx.lang);
    return `- **${merchantLabel(r.merchant_name, ctx.lang, true)}** (${fmtMoney(r.currency, r.total_amount)})\n   ${reason}`;
  });
  if (res.total > MAX_SHOWN) {
    const rem = res.total - MAX_SHOWN;
    bullets.push(
      ctx.lang === "id" ? `- _…dan ${rem} struk lainnya_` : `- _…and ${rem} more receipt${rem === 1 ? "" : "s"}_`,
    );
  }
  const scopeLabel = scope ? formatHumanRange(scope, ctx.todayIso, ctx.yesterdayIso, ctx.lang) : null;
  const listHeader =
    ctx.lang === "id"
      ? scopeLabel
        ? `Yang masih menunggu dicek untuk **${scopeLabel}** (${res.total} struk):`
        : `Yang masih menunggu dicek sekarang (${res.total} struk):`
      : scopeLabel
        ? `Still waiting for review for **${scopeLabel}** (${res.total} receipt${res.total === 1 ? "" : "s"}):`
        : `Currently waiting for review (${res.total} receipt${res.total === 1 ? "" : "s"}):`;
  const closing =
    ctx.lang === "id"
      ? "Kalau mau masuk ke hitungan, cukup buka halaman **Receipts** (atau klik struk di bawah), periksa sebentar, lalu klik **Save & verify** ya."
      : "To count them, open **Receipts** (or click any receipt below), do a quick check, and hit **Save & verify**.";
  return {
    text: `${intro}\n\n${listHeader}\n${bullets.join("\n")}\n\n${closing}`,
    toolInvocations: ctx.invocations,
  };
}
