export const SUPPORTED_CURRENCIES = ["IDR", "USD"] as const;
export type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

export const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

export interface CurrencyOption {
  value: SupportedCurrency;
  label: string;
}

export const CURRENCY_OPTIONS: readonly CurrencyOption[] = [
  { value: "IDR", label: "IDR - Indonesian Rupiah (Rp)" },
  { value: "USD", label: "USD - US Dollar ($)" },
];

export function isSupportedCurrency(code: string | null | undefined): code is SupportedCurrency {
  if (!code) return false;
  const upper = code.trim().toUpperCase();
  return upper === "IDR" || upper === "USD";
}

export function normalizeCurrencyFilter(value: string | null | undefined): "" | SupportedCurrency {
  if (!value) return "";
  const upper = value.trim().toUpperCase();
  return isSupportedCurrency(upper) ? upper : "";
}
