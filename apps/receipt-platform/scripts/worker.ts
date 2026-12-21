import { startReceiptWorker } from "../src/lib/jobs/worker";

await startReceiptWorker({
  maxConcurrency: Math.max(1, Number(process.env.MAX_CONCURRENT_CV_JOBS ?? 2)),
  idlePollMs: 3_000,
  staleLockMinutes: 5,
});
