import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Receipts",
  description:
    "Browse, filter, and check your saved IDR and USD food receipts, line items, and totals.",
  alternates: {
    canonical: "/receipts",
  },
};

export default function ReceiptsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
