import type { ReceiptPlatform } from "./ports";

export interface PlatformOption {
  value: ReceiptPlatform;
  label: string;
}

export interface PlatformGroup {
  label: string;
  options: readonly PlatformOption[];
}

export const PLATFORM_GROUPS: readonly PlatformGroup[] = [
  {
    label: "Delivery Apps",
    options: [
      { value: "grabfood", label: "GrabFood" },
      { value: "gofood", label: "GoFood" },
      { value: "shopeefood", label: "ShopeeFood" },
      { value: "ubereats", label: "Uber Eats" },
      { value: "doordash", label: "DoorDash" },
    ],
  },
  {
    label: "Direct & In-Store",
    options: [
      { value: "pos_thermal", label: "In-Store / POS" },
      { value: "merchant_app", label: "Merchant App / Web" },
      { value: "ewallet", label: "E-Wallet / QRIS" },
      { value: "email_pdf", label: "Email / PDF" },
    ],
  },
  {
    label: "Other",
    options: [{ value: "other", label: "Other" }],
  },
];

export const PLATFORM_LABELS: Record<ReceiptPlatform, string> = {
  grabfood: "GrabFood",
  gofood: "GoFood",
  shopeefood: "ShopeeFood",
  ubereats: "Uber Eats",
  doordash: "DoorDash",
  merchant_app: "Merchant App / Web",
  ewallet: "E-Wallet / QRIS",
  pos_thermal: "In-Store / POS",
  email_pdf: "Email / PDF",
  other: "Other",
};

export const ALL_PLATFORMS: readonly ReceiptPlatform[] = PLATFORM_GROUPS.flatMap((g) =>
  g.options.map((o) => o.value),
);

export function formatPlatformLabel(platform: string): string {
  return PLATFORM_LABELS[platform as ReceiptPlatform] ?? platform;
}
