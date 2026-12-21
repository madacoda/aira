export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const g = globalThis as typeof globalThis & {
    __receiptWorkerStarted?: boolean;
    __parserOrphanCleanupStarted?: boolean;
  };

  if (!g.__parserOrphanCleanupStarted) {
    g.__parserOrphanCleanupStarted = true;
    setTimeout(() => {
      void (async () => {
        try {
          const { getContainer } = await import("./lib/container");
          const { cleanupOrphanedParserUploads } = await import("./lib/parser/upload-store");
          const { storage, parserUploads } = getContainer();
          await cleanupOrphanedParserUploads(storage, parserUploads);
        } catch {
          // Ignore startup cleanup failure if DB is temporarily unreachable
        }
      })();
    }, 2_000);
  }

  if (process.env.ENABLE_IN_PROCESS_WORKER === "false") return;
  if (g.__receiptWorkerStarted) return;
  g.__receiptWorkerStarted = true;

  const { startReceiptWorker } = await import("./lib/jobs/worker");
  // Non-blocking: NEVER await the worker loop inside register() or Next.js stalls readiness!
  setTimeout(() => {
    void startReceiptWorker({
      maxConcurrency: Math.max(1, Number(process.env.MAX_CONCURRENT_CV_JOBS ?? 2)),
      idlePollMs: 5_000,
      staleLockMinutes: 5,
    });
  }, 1_000);
}
