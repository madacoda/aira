import { randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream, existsSync, readFileSync } from "node:fs";
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { logger } from "../logger";
import type { StoragePort } from "../ports";

// ponytail: local filesystem StoragePort targets shared single-host ./data/uploads (bind-mounted into Docker at /data/uploads).
// ceiling: single-host filesystem. upgrade: implement S3StorageAdapter (@aws-sdk/client-s3) pointing to MinIO :9100 / R2 / S3 when STORAGE_DRIVER=s3 across multiple web replicas.

function isReceiptPlatformPackage(pkgPath: string): boolean {
  if (!existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string };
    return parsed.name === "receipt-platform";
  } catch {
    return false;
  }
}

export function findAppPackageRoot(startDir: string = process.cwd()): string {
  let current = resolve(/*turbopackIgnore: true*/ startDir);
  for (let depth = 0; depth < 6; depth++) {
    if (isReceiptPlatformPackage(join(current, "package.json"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const monorepoCandidate = join(resolve(/*turbopackIgnore: true*/ startDir), "apps", "receipt-platform");
  if (isReceiptPlatformPackage(join(monorepoCandidate, "package.json"))) {
    return monorepoCandidate;
  }

  return resolve(/*turbopackIgnore: true*/ startDir);
}

export function resolveUploadDir(
  rawDir: string,
  opts: {
    cwd?: string;
    platform?: NodeJS.Platform;
    warn?: (msg: string, meta?: Record<string, unknown>) => void;
  } = {},
): string {
  const trimmed = rawDir.trim() || "./data/uploads";
  const platform = opts.platform ?? process.platform;

  if (platform === "win32" && /^\/[^/]/.test(trimmed)) {
    const resolved = resolve(/*turbopackIgnore: true*/ trimmed);
    opts.warn?.(
      "UPLOAD_DIR uses a POSIX root path on Windows and resolves outside the app directory; set UPLOAD_DIR=./data/uploads to share storage with Docker Compose.",
      { configured_upload_dir: trimmed, resolved_upload_dir: resolved },
    );
    return resolved;
  }

  if (isAbsolute(trimmed)) {
    return resolve(/*turbopackIgnore: true*/ trimmed);
  }

  return resolve(/*turbopackIgnore: true*/ findAppPackageRoot(opts.cwd), trimmed);
}

export class LocalStorageAdapter implements StoragePort {
  public readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolveUploadDir(rootDir, {
      warn: (msg, meta) => logger.warn(msg, meta),
    });
  }

  private resolveSafePath(key: string): string {
    const cleaned = key.replaceAll("\\", "/").replace(/^\/+/, "");
    if (!cleaned || cleaned.includes("..") || cleaned.includes("\0")) {
      throw new Error(`Invalid storage object key: ${key}`);
    }
    const full = resolve(this.rootDir, cleaned);
    if (!full.startsWith(this.rootDir + sep)) {
      throw new Error(`Storage path traversal rejected: ${key}`);
    }
    return full;
  }

  getAbsolutePath(key: string): string {
    return this.resolveSafePath(key);
  }

  async put(key: string, data: Buffer): Promise<void> {
    const target = this.resolveSafePath(key);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, data);
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  async putFromFile(key: string, tmpPath: string): Promise<void> {
    const target = this.resolveSafePath(key);
    await mkdir(dirname(target), { recursive: true });
    try {
      await rename(tmpPath, target);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code !== "EXDEV") {
        throw err;
      }
      const staging = `${target}.${randomUUID()}.tmp`;
      try {
        await pipeline(createReadStream(tmpPath), createWriteStream(staging));
        await rename(staging, target);
      } catch (copyErr) {
        await rm(staging, { force: true }).catch(() => undefined);
        throw copyErr;
      }
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.resolveSafePath(key));
  }

  async exists(key: string): Promise<boolean> {
    return access(this.resolveSafePath(key), constants.R_OK).then(
      () => true,
      () => false,
    );
  }

  async delete(key: string): Promise<void> {
    await rm(this.resolveSafePath(key), { force: true });
  }

  async listKeysUnder(
    prefix: string,
  ): Promise<Array<{ key: string; sizeBytes: number; mtimeMs: number }>> {
    const baseDir = this.resolveSafePath(prefix);
    const out: Array<{ key: string; sizeBytes: number; mtimeMs: number }> = [];

    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as { code?: string })?.code === "ENOENT") return;
        throw err;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const st = await stat(full);
          const rel = full.slice(this.rootDir.length + 1).replaceAll("\\", "/");
          out.push({ key: rel, sizeBytes: st.size, mtimeMs: st.mtimeMs });
        }
      }
    };

    await walk(baseDir);
    return out;
  }

  async healthCheck(): Promise<{ ok: boolean; location: string }> {
    try {
      await mkdir(this.rootDir, { recursive: true });
      await access(this.rootDir, constants.R_OK | constants.W_OK);
      return { ok: true, location: this.rootDir };
    } catch {
      return { ok: false, location: this.rootDir };
    }
  }
}
