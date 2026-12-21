import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// ponytail: execFile('pdftoppm') replaces pdf-to-img/@napi-rs/canvas to prevent Next.js standalone + Bun bundler crashes.
// ceiling: max 5 pages at 200 DPI with 15s timeout. upgrade: offload multi-page invoices to a dedicated worker queue if >5 pages needed.

let cachedPdftoppmAvailable: boolean | null = null;

export async function hasPdftoppm(): Promise<boolean> {
  if (cachedPdftoppmAvailable !== null) return cachedPdftoppmAvailable;
  try {
    await execFileAsync("pdftoppm", ["-v"], { timeout: 3_000 });
    cachedPdftoppmAvailable = true;
  } catch {
    cachedPdftoppmAvailable = false;
  }
  return cachedPdftoppmAvailable;
}

export interface PdfRasterizeResult {
  pages: Buffer[];
  usedNativePdfFallback: boolean;
}

export async function rasterizePdfPages(pdfBuffer: Buffer, maxPages = 5): Promise<PdfRasterizeResult> {
  if (!(await hasPdftoppm())) {
    return { pages: [], usedNativePdfFallback: true };
  }

  const workDir = await mkdtemp(join(tmpdir(), "aira-pdf-"));
  const inputPath = join(workDir, "receipt.pdf");
  const outPrefix = join(workDir, "page");

  try {
    await writeFile(inputPath, pdfBuffer);
    await execFileAsync(
      "pdftoppm",
      ["-png", "-r", "200", "-f", "1", "-l", String(maxPages), inputPath, outPrefix],
      { timeout: 15_000, maxBuffer: 1024 * 1024 },
    );
    const files = (await readdir(workDir))
      .filter((f) => f.startsWith("page-") && f.endsWith(".png"))
      .sort();
    if (files.length === 0) {
      throw new Error("pdftoppm produced no PNG pages for uploaded PDF.");
    }
    const pages: Buffer[] = [];
    for (const file of files) {
      pages.push(await readFile(join(workDir, file)));
    }
    return { pages, usedNativePdfFallback: false };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
