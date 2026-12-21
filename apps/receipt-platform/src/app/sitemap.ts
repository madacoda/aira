import type { MetadataRoute } from "next";
import { getSiteUrl } from "@/lib/site";

const LAST_MODIFIED = new Date("2026-12-20T00:00:00.000Z");

export default function sitemap(): MetadataRoute.Sitemap {
  const { origin } = getSiteUrl();
  return [
    {
      url: `${origin}/`,
      lastModified: LAST_MODIFIED,
      changeFrequency: "daily",
      priority: 1,
    },
    {
      url: `${origin}/upload`,
      lastModified: LAST_MODIFIED,
      changeFrequency: "weekly",
      priority: 0.9,
    },
    {
      url: `${origin}/receipts`,
      lastModified: LAST_MODIFIED,
      changeFrequency: "daily",
      priority: 0.8,
    },
    {
      url: `${origin}/chat`,
      lastModified: LAST_MODIFIED,
      changeFrequency: "weekly",
      priority: 0.8,
    },
  ];
}
