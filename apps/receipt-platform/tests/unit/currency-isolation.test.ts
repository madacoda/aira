import { describe, expect, test } from "bun:test";
import { CURRENCY_CODE_RE, normalizeCurrencyFilter } from "../../src/lib/currencies";
import { formatReceiptTotal } from "../../src/lib/format";

describe("Currency Isolation Helpers", () => {
  test("normalizeCurrencyFilter accepts supported IDR/USD case-insensitively and clears everything else", () => {
    expect(normalizeCurrencyFilter("idr")).toBe("IDR");
    expect(normalizeCurrencyFilter(" USD ")).toBe("USD");
    expect(normalizeCurrencyFilter("EUR")).toBe("");
    expect(normalizeCurrencyFilter("")).toBe("");
    expect(normalizeCurrencyFilter(null)).toBe("");
    expect(normalizeCurrencyFilter(undefined)).toBe("");
  });

  test("CURRENCY_CODE_RE accepts only 3-letter uppercase ISO codes", () => {
    expect(CURRENCY_CODE_RE.test("IDR")).toBe(true);
    expect(CURRENCY_CODE_RE.test("USD")).toBe(true);
    expect(CURRENCY_CODE_RE.test("SGD")).toBe(true);
    expect(CURRENCY_CODE_RE.test("id")).toBe(false);
    expect(CURRENCY_CODE_RE.test("US")).toBe(false);
    expect(CURRENCY_CODE_RE.test("USDD")).toBe(false);
    expect(CURRENCY_CODE_RE.test("123")).toBe(false);
  });

  test("formatReceiptTotal hides placeholder USD 0.00 during pending/processing and failed zero-total rows", () => {
    expect(formatReceiptTotal({ currency: "USD", total_amount: 0, status: "pending" })).toEqual({
      label: "Detecting...",
      isPending: true,
      isUnavailable: false,
    });
    expect(formatReceiptTotal({ currency: "USD", total_amount: 0, status: "processing" })).toEqual({
      label: "Detecting...",
      isPending: true,
      isUnavailable: false,
    });
    expect(formatReceiptTotal({ currency: "USD", total_amount: 0, status: "failed" })).toEqual({
      label: "-",
      isPending: false,
      isUnavailable: true,
    });
    expect(formatReceiptTotal({ currency: "IDR", total_amount: 62000, status: "failed" })).toEqual({
      label: "IDR 62,000",
      isPending: false,
      isUnavailable: false,
    });
    expect(formatReceiptTotal({ currency: "IDR", total_amount: 62000, status: "needs_review" })).toEqual({
      label: "IDR 62,000",
      isPending: false,
      isUnavailable: false,
    });
    expect(formatReceiptTotal({ currency: "USD", total_amount: 28.5, status: "verified" })).toEqual({
      label: "USD 28.50",
      isPending: false,
      isUnavailable: false,
    });
  });
});
