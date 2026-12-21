import { isNonFoodItemName } from "../cv/food-evidence";
import { addDaysToIsoDate, getLocalParts, InvalidDateError, resolveDateExpression } from "../dates/resolve";
import { extractDialogueState, resolveWithDialogueState } from "./local/dialogue-state";
import { checkInputGuards, checkUnsupportedCurrency } from "./local/guards";
import {
  handleDishSpend,
  handleExtremes,
  handleFoodSearch,
  handleLatest,
  handleLatestMeal,
  handlePurchases,
} from "./local/handlers-meals";
import { handleAmountFilter, handleCompare, handleTopDay } from "./local/handlers-money";
import { handleDetail, handleExplainSystem, handlePending } from "./local/handlers-receipts";
import {
  handleComparePlatforms,
  handleExpenses,
  handleFeesOrDiscounts,
  handleIncludeUnverifiedTotal,
  handleInsights,
} from "./local/handlers-spending";
import { analyzeTurn, hasUnreadablePeriod } from "./local/nlu";
import {
  contextualFallbackMessage,
  formatHumanRange,
  futureDateMessage,
  invalidDateMessage,
  nonFoodItemMessage,
  outOfDomainMessage,
  unreadablePeriodMessage,
} from "./local/presenter";
import type { ChatHistoryMessage, LocalAgentResponse, LocalToolInvocation } from "./local/types";
import { buildReceiptTools, type ReceiptToolDeps } from "./tools";

export type { ChatHistoryMessage, LocalAgentResponse, LocalToolInvocation };

/**
 * Deterministic bilingual (EN + ID) multi-turn tool orchestrator.
 * Pipeline: guards -> NLU analysis -> assistant-aware DST -> contextual fallback / early date validation -> domain handlers.
 */
export async function runLocalToolOrchestrator(
  question: string,
  deps: ReceiptToolDeps,
  history: readonly ChatHistoryMessage[] = [],
): Promise<LocalAgentResponse> {
  const guard = checkInputGuards(question);
  if (guard.blocked) return guard.response;
  const lang = guard.lang;

  const analysis = analyzeTurn(question.trim());
  const unsup = checkUnsupportedCurrency(lang, analysis.unsupportedCurrency);
  if (unsup) return unsup;

  const hasHistory = history.length > 0;
  const state = hasHistory ? extractDialogueState(history) : null;
  const resolved = resolveWithDialogueState(question.trim(), analysis, state, hasHistory);

  if (resolved.useContextualFallback && state) {
    return { text: contextualFallbackMessage(lang, state), toolInvocations: [] };
  }
  if (!resolved.intent) {
    return { text: outOfDomainMessage(lang), toolInvocations: [] };
  }

  // "kapan beli radiator?": non-food products are never stored, so "not found" would be misleading.
  if (resolved.foodQuery && isNonFoodItemName(resolved.foodQuery)) {
    return { text: nonFoodItemMessage(lang, resolved.foodQuery), toolInvocations: [] };
  }

  if (
    resolved.intent !== "detail" &&
    resolved.intent !== "pending" &&
    resolved.intent !== "explain_system" &&
    hasUnreadablePeriod(question)
  ) {
    return { text: unreadablePeriodMessage(lang), toolInvocations: [] };
  }

  const todayIso = getLocalParts(deps.clock.now(), deps.defaultTimezone).date;
  const yesterdayIso = addDaysToIsoDate(todayIso, -1);

  if (
    resolved.dateExpr &&
    resolved.intent !== "detail" &&
    resolved.intent !== "pending" &&
    resolved.intent !== "explain_system"
  ) {
    try {
      const probe = resolveDateExpression(resolved.dateExpr, deps.clock.now(), deps.defaultTimezone);
      if (probe.is_future) {
        const label = formatHumanRange(probe, todayIso, yesterdayIso, lang);
        return { text: futureDateMessage(lang, label), toolInvocations: [] };
      }
    } catch (err) {
      if (err instanceof InvalidDateError) {
        return { text: invalidDateMessage(lang, resolved.dateExpr), toolInvocations: [] };
      }
      resolved.dateExpr = null;
    }
  }

  const ctx = {
    question: question.trim(),
    lang,
    resolved,
    tools: buildReceiptTools(deps),
    deps,
    todayIso,
    yesterdayIso,
    invocations: [] as LocalToolInvocation[],
  };

  switch (resolved.intent) {
    case "detail":
      return handleDetail(ctx);
    case "pending":
      return handlePending(ctx);
    case "explain_system":
      return handleExplainSystem(ctx);
    case "include_unverified_total":
      return handleIncludeUnverifiedTotal(ctx);
    case "compare_platforms":
      return handleComparePlatforms(ctx);
    case "compare":
      return ctx.resolved.compare ? handleCompare(ctx) : handleExpenses(ctx);
    case "top_day":
      return handleTopDay(ctx);
    case "amount_filter":
      return handleAmountFilter(ctx);
    case "extremes_max":
    case "extremes_min":
      return handleExtremes(ctx);
    case "latest_meal":
      return handleLatestMeal(ctx);
    case "latest":
      return handleLatest(ctx);
    case "fees":
    case "discounts":
      return handleFeesOrDiscounts(ctx);
    case "insights_category":
    case "insights_top_dishes":
    case "insights_meal":
    case "insights_anomaly":
    case "insights_general":
      return handleInsights(ctx);
    case "dish_spend":
      return resolved.foodQuery ? handleDishSpend(ctx) : handleFoodSearch(ctx);
    case "expenses":
      return handleExpenses(ctx);
    case "purchases":
      return handlePurchases(ctx);
    default:
      return handleFoodSearch(ctx);
  }
}
