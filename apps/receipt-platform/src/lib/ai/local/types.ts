import type { ReceiptPlatform } from "../../ports";

export interface ChatHistoryMessage {
  role: "user" | "assistant";
  content: string;
}

export interface LocalToolInvocation {
  toolName: string;
  input: unknown;
  output: unknown;
}

export interface LocalAgentResponse {
  text: string;
  toolInvocations: LocalToolInvocation[];
}

export type ExplainTopic =
  | "pending_exclusion"
  | "food_gate"
  | "how_to_verify"
  | "missing_time"
  | "missing_merchant"
  | "total_vs_subtotal"
  | "currency_policy"
  | "capabilities";

export type ChatIntent =
  | "detail"
  | "pending"
  | "explain_system"
  | "include_unverified_total"
  | "compare_platforms"
  | "extremes_max"
  | "extremes_min"
  | "latest"
  | "latest_meal"
  | "fees"
  | "discounts"
  | "insights_category"
  | "insights_top_dishes"
  | "insights_meal"
  | "insights_anomaly"
  | "insights_general"
  | "dish_spend"
  | "expenses"
  | "purchases"
  | "last_bought"
  | "ever_bought"
  | "search"
  | "compare"
  | "top_day"
  | "amount_filter";

export interface ComparePair {
  kind: "period" | "merchant" | "food";
  a: string;
  b: string;
}

export interface DateScopeRange {
  start_date: string;
  end_date: string;
}

export interface TurnAnalysis {
  intent: ChatIntent | null;
  explainTopic: ExplainTopic | null;
  dateExpr: string | null;
  merchant: string | null;
  platforms: ReceiptPlatform[];
  foodQuery: string | null;
  currency: string | null;
  unsupportedCurrency: string | null;
  compare: ComparePair | null;
}

export interface DialogueState {
  lastIntent: ChatIntent | null;
  lastDateExpr: string | null;
  lastAssistantDate: string | null;
  lastAssistantDateRange: DateScopeRange | null;
  lastMerchant: string | null;
  lastPlatforms: ReceiptPlatform[];
  lastFoodQuery: string | null;
  lastCurrency: string | null;
  lastAssistantMentionedPending: boolean;
  lastAssistantMentionedMissingTime: boolean;
  lastAssistantMentionedMissingMerchant: boolean;
  lastAssistantMentionedSubtotal: boolean;
}

export interface ResolvedTurn extends TurnAnalysis {
  pendingScopeRange: DateScopeRange | null;
  useContextualFallback: boolean;
}
