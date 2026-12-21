export function formatMoney(currency: string, amount: number): string {
  const code = (currency || "USD").toUpperCase();
  const zeroDec = ["IDR", "JPY", "KRW", "VND"].includes(code);
  return `${code} ${Number(amount || 0).toLocaleString("en-US", {
    minimumFractionDigits: zeroDec ? 0 : 2,
    maximumFractionDigits: zeroDec ? 0 : 2,
  })}`;
}

export function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace("T", " ");
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

export function formatRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return iso.slice(0, 10);
  const diffSec = Math.max(0, Math.floor((nowMs - t) / 1000));
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

export function isMissingMerchant(name: string | null | undefined): boolean {
  if (!name) return true;
  const trimmed = name.trim();
  return trimmed.length === 0 || trimmed.toLowerCase() === "unknown merchant";
}

export function formatMerchantLabel(name: string | null | undefined, fallback = "Missing merchant"): string {
  return isMissingMerchant(name) ? fallback : name!.trim();
}

export function formatReceiptMerchant(receipt: {
  merchant_name: string | null | undefined;
  status?: string;
  edited_by_user?: boolean;
}): { label: string; isMissing: boolean; isConfirmedUnknown: boolean } {
  if (!isMissingMerchant(receipt.merchant_name)) {
    return { label: receipt.merchant_name!.trim(), isMissing: false, isConfirmedUnknown: false };
  }
  const isConfirmedUnknown = Boolean(receipt.edited_by_user || receipt.status === "verified");
  return {
    label: isConfirmedUnknown ? "Unknown merchant" : "Missing merchant",
    isMissing: true,
    isConfirmedUnknown,
  };
}

export function splitFormattedMoney(
  currency: string,
  amount: number,
): { code: string; whole: string; fraction: string } {
  const code = (currency || "USD").toUpperCase();
  const zeroDec = ["IDR", "JPY", "KRW", "VND"].includes(code);
  const formatted = Number(amount || 0).toLocaleString("en-US", {
    minimumFractionDigits: zeroDec ? 0 : 2,
    maximumFractionDigits: zeroDec ? 0 : 2,
  });
  const dotIdx = formatted.indexOf(".");
  if (dotIdx === -1) {
    return { code, whole: formatted, fraction: "" };
  }
  return {
    code,
    whole: formatted.slice(0, dotIdx),
    fraction: formatted.slice(dotIdx),
  };
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export function formatShortDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
  if (!m) return isoDate;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) {
    return isoDate;
  }
  return `${day} ${SHORT_MONTHS[month - 1]} ${year}`;
}

export function formatReceiptTotal(receipt: {
  currency: string;
  total_amount: number;
  status?: string;
}): { label: string; isPending: boolean; isUnavailable: boolean } {
  if (receipt.status === "pending" || receipt.status === "processing") {
    return { label: "Detecting...", isPending: true, isUnavailable: false };
  }
  if (receipt.status === "failed" && Number(receipt.total_amount || 0) === 0) {
    return { label: "-", isPending: false, isUnavailable: true };
  }
  return {
    label: formatMoney(receipt.currency, receipt.total_amount),
    isPending: false,
    isUnavailable: false,
  };
}
