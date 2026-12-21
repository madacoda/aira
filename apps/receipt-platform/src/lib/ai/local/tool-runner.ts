import { resolveDateExpression, type ResolvedDateRange } from "../../dates/resolve";
import type { ChatLanguage } from "../language";
import type { buildReceiptTools, ReceiptToolDeps } from "../tools";
import { formatHumanRange, futureDateMessage, invalidDateMessage } from "./presenter";
import type { LocalAgentResponse, LocalToolInvocation, ResolvedTurn } from "./types";

export type Tools = ReturnType<typeof buildReceiptTools>;

export interface HandlerContext {
  question: string;
  lang: ChatLanguage;
  resolved: ResolvedTurn;
  tools: Tools;
  deps: ReceiptToolDeps;
  todayIso: string;
  yesterdayIso: string;
  invocations: LocalToolInvocation[];
}

export interface PendingReceiptRow {
  receipt_id: string;
  merchant_name: string;
  platform: string;
  purchase_local_date: string;
  currency: string;
  total_amount: number;
  arithmetic_verified?: boolean;
  extraction_notes?: string | null;
}

export async function execTool<TInput, TOutput>(
  t: {
    execute?: (
      input: TInput,
      options: { toolCallId: string; messages: []; context: never },
    ) => TOutput | PromiseLike<TOutput> | AsyncIterable<TOutput>;
  },
  input: TInput,
  toolCallId: string,
): Promise<TOutput> {
  if (!t.execute) throw new Error(`Tool ${toolCallId} has no execute handler.`);
  return (await t.execute(input, { toolCallId, messages: [], context: undefined as never })) as TOutput;
}

export function daysBetween(startIso: string, endIso: string): number {
  return Math.round((Date.parse(`${endIso}T00:00:00Z`) - Date.parse(`${startIso}T00:00:00Z`)) / 86_400_000);
}

export async function resolveOrReject(
  ctx: HandlerContext,
  expr: string,
  callId: string,
): Promise<{ ok: true; range: ResolvedDateRange } | { ok: false; response: LocalAgentResponse }> {
  try {
    const probe = resolveDateExpression(expr, ctx.deps.clock.now(), ctx.deps.defaultTimezone);
    if (probe.is_future) {
      const label = formatHumanRange(probe, ctx.todayIso, ctx.yesterdayIso, ctx.lang);
      return { ok: false, response: { text: futureDateMessage(ctx.lang, label), toolInvocations: [] } };
    }
    const range = await execTool(ctx.tools.resolve_date_range, { expression: expr }, callId);
    ctx.invocations.push({ toolName: "resolve_date_range", input: { expression: expr }, output: range });
    return { ok: true, range };
  } catch {
    return { ok: false, response: { text: invalidDateMessage(ctx.lang, expr), toolInvocations: [] } };
  }
}
