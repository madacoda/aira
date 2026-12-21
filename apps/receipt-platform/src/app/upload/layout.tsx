import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Upload",
  description:
    "Upload a photo or PDF of an IDR or USD food receipt to read its items and check the total.",
  alternates: {
    canonical: "/upload",
  },
};

export default function UploadLayout({ children }: { children: React.ReactNode }) {
  return children;
}
