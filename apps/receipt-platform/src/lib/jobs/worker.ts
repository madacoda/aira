import { getContainer } from "../container";
import { getEnv } from "../env";
import { logger } from "../logger";
import { cleanupExpiredUploadSessions } from "../parser/chunked-upload";
import { cleanupOrphanedParserUploads } from "../parser/upload-store";
import type { JobQueuePort, ReceiptJobRecord, ReceiptMutationPort } from "../ports";
import type { ReceiptDomainService } from "../receipts/service";

// ponytail: single in-process SKIP LOCKED worker avoids running a separate Redis/BullMQ broker locally.
// ceiling: maxConcurrency=2 inside 512m app container. upgrade: set ENABLE_IN_PROCESS_WORKER=false and run scripts/worker.ts as a dedicated replica.

let shuttingDown = false;
let lastSamplePurgeAt = 0;
let wakeResolve: (() => void) | null = null;
const inFlight = new Set<Promise<void>>();

export function wakeWorker(): void {
  if (wakeResolve) {
    const resolve = wakeResolve;
    wakeResolve = null;
    resolve();
  }
}

function sleepOrWake(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      wakeResolve = null;
      resolve();
    }, ms);
    wakeResolve = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

export interface WorkerJobDeps {
  service: Pick<ReceiptDomainService, "processReceiptJob">;
  jobs: Pick<JobQueuePort, "markJobSucceeded" | "markJobRetryOrFailed">;
  mutations: Pick<ReceiptMutationPort, "markReceiptFailed">;
  userId: string;
}

export async function runClaimedJob(job: ReceiptJobRecord, deps: WorkerJobDeps): Promise<void> {
  try {
    await deps.service.processReceiptJob(job.receipt_id, deps.userId);
    await deps.jobs.markJobSucceeded(job.id);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const backoffSeconds = Math.min(300, 10 * 2 ** Math.max(0, job.attempts - 1));
    try {
      const nextStatus = await deps.jobs.markJobRetryOrFailed(job.id, message, backoffSeconds);
      logger.error("Receipt job failed", {
        job_id: job.id,
        receipt_id: job.receipt_id,
        attempt: job.attempts,
        next_status: nextStatus,
        error: message,
      });
      if (nextStatus === "failed") {
        await deps.mutations.markReceiptFailed(job.receipt_id, message).catch((markErr) => {
          logger.error("Failed to mark receipt failed", {
            job_id: job.id,
            receipt_id: job.receipt_id,
            error: markErr instanceof Error ? markErr.message : String(markErr),
          });
        });
      }
    } catch (persistErr) {
      logger.error("Failed to record receipt job failure", {
        job_id: job.id,
        receipt_id: job.receipt_id,
        original_error: message,
        error: persistErr instanceof Error ? persistErr.message : String(persistErr),
      });
    }
  }
}

export async function startReceiptWorker(opts: {
  maxConcurrency: number;
  idlePollMs: number;
  staleLockMinutes: number;
}): Promise<void> {
  const onSignal = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Worker received shutdown signal; draining in-flight jobs", { signal, in_flight: inFlight.size });
    wakeWorker();
    const deadline = setTimeout(() => process.exit(0), 10_000);
    void Promise.allSettled([...inFlight]).finally(() => {
      clearTimeout(deadline);
    });
  };
  process.once("SIGTERM", () => onSignal("SIGTERM"));
  process.once("SIGINT", () => onSignal("SIGINT"));

  logger.info("Receipt CV worker started", {
    max_concurrency: opts.maxConcurrency,
    idle_poll_ms: opts.idlePollMs,
  });

  while (!shuttingDown) {
    if (inFlight.size >= opts.maxConcurrency) {
      await Promise.race([...inFlight]);
      continue;
    }

    const container = getContainer();
    const env = getEnv();

    let job;
    try {
      job = await container.jobs.claimNextJob();
    } catch (err) {
      logger.error("Worker claimNextJob error", {
        error: err instanceof Error ? err.message : String(err),
      });
      await sleepOrWake(opts.idlePollMs);
      continue;
    }

    if (!job) {
      // Rejection samples promise a 7-day lifetime; enforce it even when no new rejects arrive.
      if (Date.now() - lastSamplePurgeAt > 3_600_000) {
        lastSamplePurgeAt = Date.now();
        try {
          const purged = await container.repo.purgeExpiredRejectionSamples();
          if (purged > 0) logger.info("Purged expired rejection samples", { purged });
        } catch (err) {
          logger.error("Failed to purge rejection samples", { error: err instanceof Error ? err.message : String(err) });
        }
        try {
          await cleanupExpiredUploadSessions(container.storage, container.parserUploadSessions);
        } catch (err) {
          logger.error("Failed to purge expired upload sessions", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        try {
          await cleanupOrphanedParserUploads(container.storage, container.parserUploads);
        } catch (err) {
          logger.error("Failed to clean orphaned parser uploads", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // Checked on every idle poll: after a quick restart the dead job's lock is still too fresh to recover.
      try {
        const recovered = await container.jobs.recoverStaleLocks(opts.staleLockMinutes);
        if (recovered > 0) {
          logger.warn("Recovered stale receipt jobs", { recovered });
          continue;
        }
      } catch (err) {
        logger.error("Failed to recover stale job locks", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      await sleepOrWake(opts.idlePollMs);
      continue;
    }

    const task = runClaimedJob(job, {
      service: container.service,
      jobs: container.jobs,
      mutations: container.mutations,
      userId: env.DEFAULT_USER_ID,
    });

    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
      wakeWorker();
    });
  }
}
