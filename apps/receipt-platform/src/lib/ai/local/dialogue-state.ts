// ponytail: Stateless DST derives dialogue state from recent user+assistant history (no extra DB state table).
// Upgrade path if multi-slot workflows need durable state: store structured DialogueState JSONB on chat_sessions.
import {
  classifyIntent,
  extractCurrency,
  extractDateExpression,
  extractFoodQuery,
  extractMerchant,
  extractPlatforms,
} from "./nlu";
import type { ChatHistoryMessage, DateScopeRange, DialogueState, ResolvedTurn, TurnAnalysis } from "./types";

const PENDING_MENTION_RE =
  /menunggu\s+dicek|belum\s+masuk\s+hitungan|waiting\s+for\s+(?:a\s+quick\s+)?review|aren['’]?t\s+(?:counted|included)|need\s+review/i;
const MISSING_TIME_MENTION_RE = /jam\s+belum\s+tertulis|time\s+not\s+listed/i;
const MISSING_MERCHANT_MENTION_RE = /Merchant\s+belum\s+diisi|Missing\s+merchant/i;
const SUBTOTAL_MENTION_RE = /\bSubtotal\b/i;

const RANGE_IN_TEXT_RE = /(\d{4}-\d{2}-\d{2})\s*[–-]\s*(\d{4}-\d{2}-\d{2})/;
const SINGLE_DATE_IN_TEXT_RE = /\b(\d{4}-\d{2}-\d{2})\b/;

const BARE_WHY_RE = /^(?:kenapa|knp|kok|kok\s+gitu|mengapa|why|why\s+not|maksudnya|what\s+do\s+you\s+mean)[?!.,\s]*$/i;
const WHICH_PENDING_RE =
  /^(?:yang\s+mana(?:\s+aja|\s+saja)?|mana\s+aja|struk\s+(?:yang\s+)?mana(?:\s+aja)?|which\s+ones?|which\s+ones?\s+(?:are\s+)?(?:waiting|pending)(?:\s+for\s+review)?|show\s+(?:me\s+)?the\s+pending\s+ones?)[?!.,\s]*$/i;
const BARE_INCLUDE_RE = /^(?:kalau|kalo)\s+dimasukin(?:\s+jadi\s+berapa)?[?!.,\s]*$/i;

function isFollowUpMessage(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return (
    /^(?:what\s+about|how\s+about|and\s+|kalau|kalo|gimana\s+(?:kalau|kalo|dengan)|terus)\b/i.test(lower) ||
    /^(?:how\s+much\s+was\s+(?:that|it)(?:\s+in\s+total)?|totalnya\s+berapa|berapa\s+totalnya|show\s+(?:me\s+)?the\s+receipts?|tampilkan\s+struknya|detailnya|itemnya)[?!.]*$/i.test(
      lower,
    )
  );
}

function assistantScopeRange(state: DialogueState): DateScopeRange | null {
  if (state.lastAssistantDateRange) return state.lastAssistantDateRange;
  if (state.lastAssistantDate) {
    return { start_date: state.lastAssistantDate, end_date: state.lastAssistantDate };
  }
  return null;
}

export function extractDialogueState(history: readonly ChatHistoryMessage[]): DialogueState {
  const state: DialogueState = {
    lastIntent: null,
    lastDateExpr: null,
    lastAssistantDate: null,
    lastAssistantDateRange: null,
    lastMerchant: null,
    lastPlatforms: [],
    lastFoodQuery: null,
    lastCurrency: null,
    lastAssistantMentionedPending: false,
    lastAssistantMentionedMissingTime: false,
    lastAssistantMentionedMissingMerchant: false,
    lastAssistantMentionedSubtotal: false,
  };

  let capturedLatestAssistantFlags = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i]!;
    if (msg.role === "user") {
      if (!state.lastIntent) state.lastIntent = classifyIntent(msg.content);
      if (!state.lastDateExpr) state.lastDateExpr = extractDateExpression(msg.content);
      if (!state.lastMerchant) state.lastMerchant = extractMerchant(msg.content);
      if (state.lastPlatforms.length === 0) state.lastPlatforms = extractPlatforms(msg.content);
      if (!state.lastFoodQuery) state.lastFoodQuery = extractFoodQuery(msg.content);
      if (!state.lastCurrency) state.lastCurrency = extractCurrency(msg.content).supported;
      continue;
    }

    if (!capturedLatestAssistantFlags) {
      state.lastAssistantMentionedPending = PENDING_MENTION_RE.test(msg.content);
      state.lastAssistantMentionedMissingTime = MISSING_TIME_MENTION_RE.test(msg.content);
      state.lastAssistantMentionedMissingMerchant = MISSING_MERCHANT_MENTION_RE.test(msg.content);
      state.lastAssistantMentionedSubtotal = SUBTOTAL_MENTION_RE.test(msg.content);
      capturedLatestAssistantFlags = true;
    }

    if (!state.lastAssistantDateRange && !state.lastAssistantDate) {
      const rangeHit = RANGE_IN_TEXT_RE.exec(msg.content);
      if (rangeHit) {
        state.lastAssistantDateRange = { start_date: rangeHit[1]!, end_date: rangeHit[2]! };
      } else {
        const singleHit = SINGLE_DATE_IN_TEXT_RE.exec(msg.content);
        if (singleHit) {
          state.lastAssistantDate = singleHit[1]!;
        }
      }
    }
  }

  return state;
}

export function resolveWithDialogueState(
  question: string,
  analysis: TurnAnalysis,
  state: DialogueState | null,
  hasHistory: boolean,
): ResolvedTurn {
  const lower = question.trim().toLowerCase();
  let { intent, explainTopic, dateExpr, merchant, platforms, foodQuery } = analysis;
  let pendingScopeRange: DateScopeRange | null = null;
  let useContextualFallback = false;

  if (state) {
    // Tier 1: Bare "kenapa?" / "why?" resolves to whatever caveat the assistant just mentioned.
    if (BARE_WHY_RE.test(question.trim())) {
      if (state.lastAssistantMentionedPending) {
        intent = "explain_system";
        explainTopic = "pending_exclusion";
        pendingScopeRange = assistantScopeRange(state);
      } else if (state.lastAssistantMentionedMissingTime) {
        intent = "explain_system";
        explainTopic = "missing_time";
      } else if (state.lastAssistantMentionedMissingMerchant) {
        intent = "explain_system";
        explainTopic = "missing_merchant";
      } else if (state.lastAssistantMentionedSubtotal) {
        intent = "explain_system";
        explainTopic = "total_vs_subtotal";
      }
    }

    // Tier 1: Explicit "pending_exclusion" inherits assistant's pending date/range so it shows the real receipts.
    if (intent === "explain_system" && explainTopic === "pending_exclusion" && state.lastAssistantMentionedPending) {
      pendingScopeRange = pendingScopeRange ?? assistantScopeRange(state);
    }

    // Tier 2: "yang mana aja?" / "which ones are waiting for review?" lists scoped pending receipts.
    if (
      WHICH_PENDING_RE.test(question.trim()) &&
      (state.lastAssistantMentionedPending || /waiting|pending/i.test(lower))
    ) {
      intent = "pending";
      pendingScopeRange = assistantScopeRange(state);
    }

    // Tier 2: "kalau dimasukin?" / "include_unverified_total" inherits date scope from prior turn.
    if (intent === "include_unverified_total" || (BARE_INCLUDE_RE.test(question.trim()) && state.lastAssistantMentionedPending)) {
      intent = "include_unverified_total";
      if (!dateExpr) {
        pendingScopeRange = assistantScopeRange(state);
        if (!pendingScopeRange) dateExpr = state.lastDateExpr;
      }
    }

    // Existing multi-turn follow-up rules (totals, receipts list, dish switch, date switch).
    if (isFollowUpMessage(question) && intent !== "explain_system" && intent !== "include_unverified_total" && intent !== "pending") {
      const isTotalSwitch = /\b(?:how\s+much\s+was\s+(?:that|it)|totalnya\s+berapa|berapa\s+totalnya)\b/i.test(lower);
      const isShowReceipts = /\b(?:show\s+(?:me\s+)?the\s+receipts?|tampilkan\s+struknya|detailnya|itemnya)\b/i.test(lower);
      const isDishSwitch =
        /^(?:kalau|kalo|what\s+about|how\s+about|and\s+|gimana\s+(?:kalau|kalo|dengan))\b/i.test(lower) &&
        Boolean(foodQuery) &&
        !merchant;

      if (isTotalSwitch) {
        intent = "expenses";
        dateExpr = dateExpr ?? state.lastDateExpr;
        merchant = merchant ?? state.lastMerchant;
        if (platforms.length === 0) platforms = state.lastPlatforms;
      } else if (isShowReceipts) {
        intent = "purchases";
        dateExpr = dateExpr ?? state.lastDateExpr;
        merchant = merchant ?? state.lastMerchant;
        if (platforms.length === 0) platforms = state.lastPlatforms;
      } else if (isDishSwitch) {
        if (intent !== "dish_spend" && intent !== "last_bought" && intent !== "ever_bought") {
          intent =
            state.lastIntent === "dish_spend" || state.lastIntent === "last_bought" || state.lastIntent === "ever_bought"
              ? state.lastIntent
              : "search";
        }
        dateExpr = dateExpr ?? state.lastDateExpr;
        if (platforms.length === 0) platforms = state.lastPlatforms;
      } else {
        const hasStrongIntent = intent !== null && intent !== "purchases" && intent !== "search";
        if (!hasStrongIntent) {
          intent = state.lastIntent ?? intent ?? "expenses";
        }
        if (!dateExpr) dateExpr = state.lastDateExpr;
        if (!merchant && platforms.length === 0 && !hasStrongIntent) {
          merchant = state.lastMerchant;
          platforms = state.lastPlatforms;
        }
        if (!foodQuery && (intent === "search" || intent === "dish_spend" || intent === "last_bought" || intent === "ever_bought")) {
          foodQuery = state.lastFoodQuery;
        }
      }
    }

    // Standalone date follow-up (e.g. "last month?")
    if (!intent && dateExpr && state.lastIntent) {
      intent = state.lastIntent;
      merchant = merchant ?? state.lastMerchant;
      if (platforms.length === 0) platforms = state.lastPlatforms;
      foodQuery = foodQuery ?? state.lastFoodQuery;
    }
  }

  if (!intent && hasHistory) {
    useContextualFallback = true;
  }

  return {
    ...analysis,
    intent,
    explainTopic,
    dateExpr,
    merchant,
    platforms,
    foodQuery,
    pendingScopeRange,
    useContextualFallback,
  };
}
