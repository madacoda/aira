import { createEmbedder } from "./cv/embeddings";
import { createVisionExtractor } from "./cv/extractor";
import { SystemClock } from "./dates/resolve";
import { getPool } from "./db";
import { PgHardeningRepository } from "./db/hardening-repository";
import { PgReceiptRepository } from "./db/repository";
import { getEnv } from "./env";
import { wakeWorker } from "./jobs/worker";
import type {
  AuditLogPort,
  AuthUserPort,
  ClockPort,
  EmbeddingPort,
  JobQueuePort,
  ParserUploadPort,
  ParserUploadSessionPort,
  ReceiptMutationPort,
  ReceiptQueryPort,
  StoragePort,
  VisionExtractorPort,
} from "./ports";
import { ReceiptDomainService } from "./receipts/service";
import { LocalStorageAdapter } from "./storage/local";

export interface AppContainer {
  repo: PgReceiptRepository;
  hardeningRepo: PgHardeningRepository;
  queries: ReceiptQueryPort;
  mutations: ReceiptMutationPort;
  jobs: JobQueuePort;
  authUsers: AuthUserPort;
  auditLogs: AuditLogPort;
  parserUploads: ParserUploadPort;
  parserUploadSessions: ParserUploadSessionPort;
  storage: StoragePort;
  extractor: VisionExtractorPort;
  embedder: EmbeddingPort;
  clock: ClockPort;
  service: ReceiptDomainService;
}

const g = globalThis as typeof globalThis & { __airaContainer?: AppContainer; __airaContainerKey?: string };

export function getContainer(): AppContainer {
  const env = getEnv();
  const key = [
    env.DATABASE_URL,
    env.UPLOAD_DIR,
    env.OCR_SERVICE_URL,
    env.CV_PROVIDER,
    env.CV_FALLBACK_PROVIDER,
    env.EMBEDDING_PROVIDER,
    env.CHAT_PROVIDER,
    env.MAX_RECEIPTS_TOTAL,
    env.MAX_UPLOADS_PER_USER_PER_HOUR,
    env.FOOD_GATE_MODE,
    env.REJECTION_SAMPLES,
  ].join("|");
  if (
    !g.__airaContainer ||
    g.__airaContainerKey !== key ||
    !(g.__airaContainer.repo instanceof PgReceiptRepository) ||
    !(g.__airaContainer.hardeningRepo instanceof PgHardeningRepository)
  ) {
    const pool = getPool();
    const repo = new PgReceiptRepository(pool);
    const hardeningRepo = new PgHardeningRepository(pool);
    const storage = new LocalStorageAdapter(env.UPLOAD_DIR);
    const extractor = createVisionExtractor(env);
    const embedder = createEmbedder(env);
    const clock = new SystemClock();
    const service = new ReceiptDomainService({
      queries: repo,
      mutations: repo,
      jobs: repo,
      storage,
      extractor,
      embedder,
      clock,
      auditLogs: hardeningRepo,
      maxReceiptsTotal: env.MAX_RECEIPTS_TOTAL,
      maxUploadsPerHour: env.MAX_UPLOADS_PER_USER_PER_HOUR,
      foodGateMode: env.FOOD_GATE_MODE,
      rejectionSamples: env.REJECTION_SAMPLES === "on" ? repo : undefined,
      onEnqueued: () => wakeWorker(),
    });
    g.__airaContainer = {
      repo,
      hardeningRepo,
      queries: repo,
      mutations: repo,
      jobs: repo,
      authUsers: hardeningRepo,
      auditLogs: hardeningRepo,
      parserUploads: hardeningRepo,
      parserUploadSessions: hardeningRepo,
      storage,
      extractor,
      embedder,
      clock,
      service,
    };
    g.__airaContainerKey = key;
  }
  return g.__airaContainer;
}
