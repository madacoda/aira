import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Ask",
  description:
    "Ask questions about your food receipts and spending in English or Indonesian.",
  alternates: {
    canonical: "/chat",
  },
};

export default function ChatLayout({ children }: { children: React.ReactNode }) {
  return children;
}
