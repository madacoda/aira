// ponytail: 25-line zero-dep JSON logger replaces pino/thread-stream to avoid Next.js standalone worker bundling bugs.
// ceiling: no log rotation or OTel transport inside process. upgrade: attach stdout OTel collector or fluent-bit sidecar in cluster prod.

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function emit(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
  const minLevel = (process.env.LOG_LEVEL as LogLevel | undefined) ?? "info";
  if (LEVELS[level] < (LEVELS[minLevel] ?? 20)) return;
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    msg,
    ...fields,
  });
  if (level === "error" || level === "warn") {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

export const logger = {
  debug: (msg: string, fields?: Record<string, unknown>) => emit("debug", msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => emit("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => emit("error", msg, fields),
};
