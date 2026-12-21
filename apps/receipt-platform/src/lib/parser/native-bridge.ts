import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  MAX_CSV_BYTES,
  MAX_DECOMPRESSED_BYTES,
  type DelimiterOption,
  type HeaderOption,
  type ParserInsightReport,
  type ParserStreamEvent,
} from "./types";

export function resolveRustInspectBinary(): string | null {
  const isWin = process.platform === "win32";
  const binName = isWin ? "aira-csv-inspect.exe" : "aira-csv-inspect";
  const candidates = [
    process.env.AIRA_CSV_INSPECT_BIN,
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), "../../parser/target/release", binName),
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), "target/release", binName),
    "/usr/local/bin/aira-csv-inspect",
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (existsSync(/*turbopackIgnore: true*/ candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Stream an incoming Web ReadableStream into an ephemeral temp file using constant memory.
 * Caller MUST unlink `tmpPath` inside a `finally` block.
 */
export async function spoolStreamToTempFile(
  stream: ReadableStream<Uint8Array>,
  maxBytes = MAX_CSV_BYTES,
  signal?: AbortSignal,
): Promise<{ tmpPath: string; bytesWritten: number }> {
  const tmpPath = path.join(/*turbopackIgnore: true*/ os.tmpdir(), `aira-csv-${randomUUID()}.tmp`);
  const out = createWriteStream(/*turbopackIgnore: true*/ tmpPath, { highWaterMark: 64 * 1024 });
  const reader = stream.getReader();
  let bytesWritten = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel();
        const err = new Error("Upload canceled by client.");
        err.name = "AbortError";
        throw err;
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      bytesWritten += value.byteLength;
      if (bytesWritten > maxBytes) {
        await reader.cancel();
        throw new Error(
          `File exceeds maximum supported size (${Math.round(maxBytes / 1_048_576)} MB).`,
        );
      }

      if (!out.write(value)) {
        await new Promise<void>((resolve, reject) => {
          out.once("drain", resolve);
          out.once("error", reject);
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });

    if (bytesWritten === 0) {
      throw new Error("CSV file is empty (0 bytes).");
    }

    return { tmpPath, bytesWritten };
  } catch (err) {
    out.destroy();
    await unlink(/*turbopackIgnore: true*/ tmpPath).catch(() => undefined);
    throw err;
  }
}

export async function removeTempFileQuietly(tmpPath: string | null): Promise<void> {
  if (!tmpPath) return;
  await unlink(/*turbopackIgnore: true*/ tmpPath).catch(() => undefined);
}

export interface RunRustBridgeOptions {
  binaryPath: string;
  filePath: string;
  fileName: string;
  fileSize?: number | null;
  delimiter?: DelimiterOption;
  hasHeader?: HeaderOption;
  maxDecompressedBytes?: number;
  progressMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: ParserStreamEvent) => void;
}

export async function runRustParserBridge(
  options: RunRustBridgeOptions,
): Promise<ParserInsightReport> {
  const args = [
    "--file",
    options.filePath,
    "--name",
    options.fileName,
    "--delimiter",
    options.delimiter ?? "auto",
    "--header",
    options.hasHeader === undefined || options.hasHeader === "auto"
      ? "auto"
      : options.hasHeader
        ? "true"
        : "false",
    "--max-decompressed-bytes",
    String(options.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES),
    "--progress-ms",
    String(options.progressMs ?? 90),
  ];
  if (options.fileSize !== undefined && options.fileSize !== null && options.fileSize > 0) {
    args.push("--size", String(options.fileSize));
  }

  return new Promise<ParserInsightReport>((resolve, reject) => {
    const child = spawn(options.binaryPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let report: ParserInsightReport | null = null;
    let lastErrorEvent: string | null = null;
    let settled = false;

    const hideServerPath = (message: string) => message.replaceAll(options.filePath, options.fileName);

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    };

    const onAbort = () => {
      child.kill("SIGKILL");
      const err = new Error("Parsing canceled by client.");
      err.name = "AbortError";
      finishErr(err);
    };

    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const consumeLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      try {
        const event = JSON.parse(line) as ParserStreamEvent;
        if (event.type === "error") {
          event.message = hideServerPath(event.message);
          lastErrorEvent = event.message;
        } else if (event.type === "complete") {
          report = event.report;
        }
        options.onEvent?.(event);
      } catch {
        // Ignore non-JSON diagnostic noise
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        consumeLine(line);
        nl = stdoutBuf.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk;
    });

    child.on("error", (err) => {
      finishErr(new Error(`Failed to start Rust CSV engine: ${err.message}`));
    });

    child.on("close", (code) => {
      if (stdoutBuf.trim().length > 0) {
        consumeLine(stdoutBuf);
        stdoutBuf = "";
      }
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (report && code === 0) {
        resolve(report);
      } else {
        const msg =
          lastErrorEvent ??
          (hideServerPath(stderrBuf.trim()) || `Rust CSV engine exited with code ${code ?? "unknown"}.`);
        reject(new Error(msg));
      }
    });
  });
}
