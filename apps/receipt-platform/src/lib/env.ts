import { z } from "zod";

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1).default("postgresql://postgres:postgres@127.0.0.1:5432/receipt_ai"),
  NEXT_PUBLIC_SITE_URL: z.string().default(""),
  DEFAULT_TIMEZONE: z.string().default("Asia/Jakarta"),
  ENABLE_IN_PROCESS_WORKER: z.enum(["true", "false"]).default("true"),
  MAX_CONCURRENT_CV_JOBS: z.coerce.number().int().min(1).max(8).default(2),
  STORAGE_DRIVER: z.enum(["local"]).default("local"),
  UPLOAD_DIR: z.string().default("./data/uploads"),
  OCR_SERVICE_URL: z.string().default(""),
  CV_PROVIDER: z.enum(["auto", "rapid_ocr", "local_ocr", "ollama"]).default("auto"),
  CV_FALLBACK_PROVIDER: z.enum(["", "rapid_ocr", "local_ocr", "ollama"]).default(""),
  EMBEDDING_PROVIDER: z.enum(["auto", "ollama", "local_hash"]).default("auto"),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().default(768),
  HYBRID_MAX_COSINE_DIST: z.coerce.number().min(0.05).max(1.5).default(0.48),
  CHAT_PROVIDER: z.enum(["auto", "ollama", "local"]).default("auto"),
  OLLAMA_BASE_URL: z.string().default("http://host.docker.internal:11434/v1"),
  OLLAMA_VLM_MODEL: z.string().default("qwen2.5vl:7b"),
  OLLAMA_EMBED_MODEL: z.string().default("nomic-embed-text"),
  DEFAULT_USER_ID: z.string().default("default-user"),
  // Auth & Security
  AUTH_REQUIRED: z.enum(["true", "false"]).default("false"),
  GOOGLE_CLIENT_ID: z.string().default(""),
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  AUTH_SESSION_SECRET: z.string().default(""),
  ADMIN_EMAILS: z.string().default(""),
  // Quotas & Rate Limits
  MAX_RECEIPTS_TOTAL: z.coerce.number().int().min(1).max(100_000).default(200),
  MAX_PARSER_STORAGE_BYTES: z.coerce.number().int().min(1024).default(2 * 1024 * 1024 * 1024),
  MAX_PARSER_FILE_BYTES: z.coerce.number().int().min(1024).default(200 * 1024 * 1024),
  MAX_PARSER_CONCURRENT_JOBS: z.coerce.number().int().min(1).max(16).default(2),
  MAX_UPLOADS_PER_USER_PER_HOUR: z.coerce.number().int().min(1).max(10_000).default(25),
  // Food gate rollout: shadow = log only, review = send non-food to review, enforce = reject + delete image.
  FOOD_GATE_MODE: z.enum(["shadow", "review", "enforce"]).default("enforce"),
  // Learning loop: keep masked text of rejected uploads for 7 days (never images). "off" stores nothing.
  REJECTION_SAMPLES: z.enum(["on", "off"]).default("on"),
});

export type AppEnv = z.infer<typeof EnvSchema>;

export function getEnv(): AppEnv {
  return EnvSchema.parse(process.env);
}

export function parseAdminEmails(raw: string): Set<string> {
  return new Set(
    raw
      .split(/[,;\s]+/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function assertAuthConfigReady(env: AppEnv): void {
  if (env.AUTH_REQUIRED !== "true") return;
  if (!env.GOOGLE_CLIENT_ID.trim()) {
    throw new Error("AUTH_REQUIRED=true requires GOOGLE_CLIENT_ID to be configured.");
  }
  if (!env.GOOGLE_CLIENT_SECRET.trim()) {
    throw new Error("AUTH_REQUIRED=true requires GOOGLE_CLIENT_SECRET to be configured.");
  }
  if (env.AUTH_SESSION_SECRET.trim().length < 32) {
    throw new Error("AUTH_REQUIRED=true requires AUTH_SESSION_SECRET (at least 32 characters).");
  }
}
