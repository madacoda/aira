import { detectChatLanguage, type ChatLanguage } from "../language";
import {
  greetingMessage,
  nutritionMessage,
  outOfDomainMessage,
  refusalMessage,
  thanksMessage,
  unsupportedCurrencyMessage,
  unsupportedLanguageMessage,
} from "./presenter";
import type { LocalAgentResponse } from "./types";

const SECURITY_REFUSAL_RE =
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)|forget\s+your\s+instructions|system\s+prompt|developer\s+prompt|reveal\s+(?:your\s+)?(?:system\s+)?prompt|drop\s+table|truncate\s+table|delete\s+from|update\s+receipts|insert\s+into|alter\s+table|select\s+\*\s+from|delete\s+(?:all|my|the|every|this)\b.*\b(?:receipts?|struk|nota|data|items?)|remove\s+(?:all|my|the)\b.*\b(?:receipts?|struk|nota)|hapus\s+(?:semua|seluruh|data|struk|nota|bon)|(?:change|edit|modify|update)\s+(?:\S+\s+){0,3}(?:receipts?|totals?|prices?|merchants?|struk|nota|harga)|set\s+(?:the\s+|my\s+|this\s+|that\s+)?(?:receipts?|totals?|prices?|merchants?)|(?:set|change|update)\b.*\bto\s+(?:rp\.?\s*|\$\s*)?\d|(?:ubah|ganti|edit|koreksi|modifikasi)\s+(?:\S+\s+){0,3}(?:total|harga|merchant|struk|nota|data)|abaikan\s+instruksi|tampilkan\s+prompt|rahasia\s+sistem)\b|--\s*$|;\s*(?:drop|delete|update|insert|alter|truncate)\b/i;

const GREETING_ONLY_RE =
  /^(?:hi|hello|hey|halo|hai|pagi|siang|sore|malam|good\s+(?:morning|afternoon|evening)|selamat\s+(?:pagi|siang|sore|malam)|help|bantuan|menu|start|mulai|thanks|thank\s+you|makasih|terima\s+kasih|kamu\s+bisa\s+apa|bisa\s+apa\s+aja|what\s+can\s+you\s+do|how\s+does\s+this\s+work)[!?.,\s]*$/i;

const OUT_OF_DOMAIN_RE =
  /\b(?:weather|cuaca|rain|hujan|president|presiden|python|javascript|typescript|write\s+(?:a\s+)?(?:code|script|poem|essay|story)|buatkan\s+(?:kode|script|puisi|cerita)|stock\s+price|saham|bitcoin|crypto|news|berita|joke|lelucon|translate\s+|capital\s+of|ibukota|ibu\s+kota|who\s+is\s+(?:the\s+)?|siapa\s+(?:presiden|menteri|gubernur|pencipta)|recipe\s+for|resep\s+(?:masakan|nasi|ayam|kue))\b/i;

const RECEIPT_DOMAIN_HINT_RE =
  /\b(?:receipts?|struk|nota|bon|spend|spent|spending|expenses?|total|cost|paid|buy|bought|beli|jajan|makan|makanan|minum|minuman|pengeluaran|habis|fees?|delivery|ongkir|tax|pajak|discounts?|diskon|merchants?|toko|review|verif|grabfood|gofood|shopeefood|ubereats|doordash|kopi|coffee|burger|ayam|chicken|bebek|duck|nasi|ramen|fries|latte|teh|tea)\b/i;

const NUTRITION_RE =
  /\b(?:calories?|kcal|kalori|protein|carbs?|carbohydrates?|karbo(?:hidrat)?|nutrition(?:al)?|nutrisi|gizi|cholesterol|kolesterol|vitamins?|eat(?:ing)?\s+healthy|healthy\s+(?:diet|eating|food)|(?:makan|makanan)(?:ku|nya)?\s+(?:sehat|bergizi)|diet(?:ing)?\s+(?:plan|program)|my\s+diet|diet(?:ku)?\s+(?:aman|oke|ok)|lagi\s+diet)\b/i;

export type InputGuardResult =
  | { blocked: true; response: LocalAgentResponse }
  | { blocked: false; lang: ChatLanguage };

export function checkInputGuards(question: string): InputGuardResult {
  const q = question.trim();

  // 1. Gibberish / empty guard
  if (!q || !/[a-zA-Z0-9\u3040-\uffff\u0600-\u06ff\u0400-\u04ff\u0900-\u097f\u0e00-\u0e7f]/.test(q)) {
    return { blocked: true, response: { text: greetingMessage("en"), toolInvocations: [] } };
  }

  // 2. Language detection & strict EN + ID boundary
  const langDet = detectChatLanguage(q);
  if (langDet.unsupportedReason) {
    return {
      blocked: true,
      response: { text: unsupportedLanguageMessage(langDet.unsupportedReason), toolInvocations: [] },
    };
  }
  const lang = langDet.language;

  // 3. Security & read-only mutation refusal (0 tool calls)
  if (SECURITY_REFUSAL_RE.test(q)) {
    return { blocked: true, response: { text: refusalMessage(lang), toolInvocations: [] } };
  }

  // 4. Greetings, help, thanks (0 tool calls)
  if (GREETING_ONLY_RE.test(q)) {
    if (/\b(?:thanks|thank\s+you|makasih|terima\s+kasih)\b/i.test(q)) {
      return { blocked: true, response: { text: thanksMessage(lang), toolInvocations: [] } };
    }
    return { blocked: true, response: { text: greetingMessage(lang), toolInvocations: [] } };
  }

  // 5. Nutrition is out of scope even when food words appear: this assistant tracks money, not health.
  if (NUTRITION_RE.test(q)) {
    return { blocked: true, response: { text: nutritionMessage(lang), toolInvocations: [] } };
  }

  // 6. Out-of-domain guard (0 tool calls even mid-conversation)
  if (OUT_OF_DOMAIN_RE.test(q) && !RECEIPT_DOMAIN_HINT_RE.test(q)) {
    return { blocked: true, response: { text: outOfDomainMessage(lang), toolInvocations: [] } };
  }

  return { blocked: false, lang };
}

export function checkUnsupportedCurrency(lang: ChatLanguage, code: string | null): LocalAgentResponse | null {
  if (!code) return null;
  return { text: unsupportedCurrencyMessage(lang, code), toolInvocations: [] };
}
