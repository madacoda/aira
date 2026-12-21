import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { getLocalParts } from "../dates/resolve";
import type { ReceiptExtraction, VisionExtractorPort, VisionInput, VisionResult } from "../ports";
import { isKnownMerchant, parseReceiptOcrTextWithProvenance } from "./ocr-text-parser";
import { preprocessReceiptBuffer } from "./preprocess";
import { reconcileReceipt } from "./reconcile";

export {
  isKnownMerchant,
  parseReceiptOcrText,
  parseReceiptOcrTextWithProvenance,
  type ParseOcrHints,
  type ParseOcrResult,
} from "./ocr-text-parser";

const execFileAsync = promisify(execFile);

let cachedLangs: string | null = null;
async function getTesseractLangArg(): Promise<string> {
  if (cachedLangs) return cachedLangs;
  try {
    const { stdout } = await execFileAsync("tesseract", ["--list-langs"], { timeout: 5_000 });
    const hasInd = /\bind\b/.test(stdout);
    cachedLangs = hasInd ? "eng+ind" : "eng";
  } catch {
    cachedLangs = "eng";
  }
  return cachedLangs;
}

function scoreExtraction(ext: ReceiptExtraction, fallbackDate: string, timeZone: string): number {
  if (!ext.is_food_receipt) return 0;
  const recon = reconcileReceipt(ext, new Date(), timeZone);
  const categorizedItems = ext.items.filter((i) => i.category !== "other").length;
  let score = 10;
  // Prevent trivial fallback rotations (itemsSum == subtotal == total with no explicit total/date) from beating real OCR
  if (recon.arithmetic_verified && ext.overall_confidence >= 0.85) score += 50;
  else if (recon.arithmetic_verified) score += 10;
  if (ext.items.length > 0 && !/order$/i.test(ext.items[0]!.raw_name)) {
    score += 18 + Math.min(ext.items.length * 3, 15) + Math.min(categorizedItems * 8, 24);
  } else if (ext.items.length > 0) {
    score += 5;
  }
  if (ext.total_amount > 0) score += 15;
  if (ext.purchase_local_date !== fallbackDate) score += 12;
  if (ext.purchase_local_time !== null) score += 5;
  if (isKnownMerchant(ext.merchant_name)) score += 18;
  else if (ext.merchant_name.trim().length >= 3) score += 5;
  if (ext.currency === "IDR" || ext.currency === "CAD") score += 3;
  return score;
}

async function runTesseract(imgPath: string, lang: string, psm = 6): Promise<string> {
  const { stdout } = await execFileAsync(
    "tesseract",
    [imgPath, "stdout", "-l", lang, "--psm", String(psm)],
    {
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, OMP_THREAD_LIMIT: "1" },
    },
  );
  return stdout;
}

function mergeFallbackMetadata(
  winner: ReceiptExtraction,
  donor: ReceiptExtraction,
  fallbackDate: string,
): ReceiptExtraction {
  const merged = { ...winner };
  if (merged.purchase_local_date === fallbackDate && donor.purchase_local_date !== fallbackDate) {
    merged.purchase_local_date = donor.purchase_local_date;
  }
  if (!merged.purchase_local_time && donor.purchase_local_time) {
    merged.purchase_local_time = donor.purchase_local_time;
  }
  if (merged.currency === "USD" && donor.currency !== "USD") {
    merged.currency = donor.currency;
  }
  if (!isKnownMerchant(merged.merchant_name) && isKnownMerchant(donor.merchant_name)) {
    merged.merchant_name = donor.merchant_name;
  }
  if (!merged.payment_method && donor.payment_method) {
    merged.payment_method = donor.payment_method;
  }
  if (merged.platform === "pos_thermal" && donor.platform !== "pos_thermal") {
    merged.platform = donor.platform;
  }
  if (merged.total_amount === 0 && donor.total_amount > 0) {
    merged.total_amount = donor.total_amount;
  }
  if (!merged.tax_inclusive && donor.tax_inclusive) {
    merged.tax_inclusive = true;
  }
  return merged;
}

export class LocalOcrVisionExtractor implements VisionExtractorPort {
  readonly name = "local_ocr";

  async extract(input: VisionInput): Promise<VisionResult> {
    const workDir = await mkdtemp(join(tmpdir(), "aira-ocr-"));
    const fallbackDate = getLocalParts(new Date(), input.defaultTimezone).date;
    const lang = await getTesseractLangArg();

    try {
      let pages = input.pages;
      let isDigitalScreenshot = input.isDigitalScreenshot;
      let wasInverted = input.wasInverted;

      if (isDigitalScreenshot === undefined && input.originalImageBuffer && pages.length === 1) {
        const preprocessed = await preprocessReceiptBuffer(
          input.originalImageBuffer,
          pages[0]!.mimeType,
          { contrastEnhance: Boolean(input.contrastRetry) },
        );
        pages = preprocessed.pages;
        isDigitalScreenshot = preprocessed.isDigitalScreenshot;
        wasInverted = preprocessed.wasInverted;
      }

      if (pages.length === 0) {
        throw new Error("No rasterized pages available for local Tesseract OCR (poppler-utils required for PDFs).");
      }

      const baseTexts: string[] = [];
      const firstPagePath = join(workDir, "page-0.png");
      for (let i = 0; i < pages.length; i++) {
        const imgPath = join(workDir, `page-${i}.png`);
        await writeFile(imgPath, pages[i]!.buffer);
        baseTexts.push(await runTesseract(imgPath, lang, 6));
      }

      let bestRawText = baseTexts.join("\n");
      let bestPsm = 6;
      let rotatedDeg = 0;
      const baseParsed = parseReceiptOcrTextWithProvenance(bestRawText, fallbackDate, { isDigitalScreenshot });
      const baseExtraction = baseParsed.extraction;
      let bestExtraction = baseExtraction;
      let bestProvenance = baseParsed.provenance;
      let usedRetryMerge = false;
      let bestScore = scoreExtraction(bestExtraction, fallbackDate, input.defaultTimezone);
      const baseRecon = bestExtraction.is_food_receipt
        ? reconcileReceipt(bestExtraction, new Date(), input.defaultTimezone)
        : null;

      const isAlreadyStrong =
        bestExtraction.is_food_receipt &&
        Boolean(baseRecon?.arithmetic_verified) &&
        bestExtraction.items.length > 0 &&
        bestExtraction.total_amount > 0 &&
        bestExtraction.purchase_local_date !== fallbackDate;

      if (!isAlreadyStrong && pages.length === 1) {
        if (isDigitalScreenshot) {
          // Digital screenshots are pixel-aligned: probe sparse/auto PSM modes for giant hero totals
          for (const psm of [11, 3]) {
            const psmText = await runTesseract(firstPagePath, lang, psm);
            const candidateParsed = parseReceiptOcrTextWithProvenance(psmText, fallbackDate, { isDigitalScreenshot });
            const candidate = candidateParsed.extraction;
            const candidateScore = scoreExtraction(candidate, fallbackDate, input.defaultTimezone);
            if (candidateScore > bestScore) {
              bestScore = candidateScore;
              bestExtraction = mergeFallbackMetadata(candidate, bestExtraction, fallbackDate);
              bestProvenance = candidateParsed.provenance;
              usedRetryMerge = true;
              bestRawText = psmText;
              bestPsm = psm;
            } else if (bestExtraction.is_food_receipt && candidate.is_food_receipt) {
              const merged = mergeFallbackMetadata(bestExtraction, candidate, fallbackDate);
              if (
                merged.purchase_local_date !== bestExtraction.purchase_local_date ||
                merged.purchase_local_time !== bestExtraction.purchase_local_time ||
                merged.currency !== bestExtraction.currency ||
                merged.merchant_name !== bestExtraction.merchant_name ||
                merged.payment_method !== bestExtraction.payment_method ||
                merged.total_amount !== bestExtraction.total_amount ||
                merged.tax_inclusive !== bestExtraction.tax_inclusive
              ) {
                usedRetryMerge = true;
              }
              bestExtraction = merged;
            }
          }
        } else {
          // Physical photos: probe -10/+10 deg tilt recovery sequentially with sharp.concurrency(1)
          const pageBuf = pages[0]!.buffer;
          for (const angle of [-10, 10]) {
            const rotBuf = await sharp(pageBuf)
              .rotate(angle, { background: { r: 255, g: 255, b: 255, alpha: 1 } })
              .png()
              .toBuffer();
            const rotPath = join(workDir, `page-rot-${angle}.png`);
            await writeFile(rotPath, rotBuf);
            const rotText = await runTesseract(rotPath, lang, 6);
            const candidateParsed = parseReceiptOcrTextWithProvenance(rotText, fallbackDate, { isDigitalScreenshot });
            const candidate = candidateParsed.extraction;
            const candidateScore = scoreExtraction(candidate, fallbackDate, input.defaultTimezone);
            if (candidateScore > bestScore) {
              bestScore = candidateScore;
              bestExtraction = mergeFallbackMetadata(candidate, baseExtraction, fallbackDate);
              bestProvenance = candidateParsed.provenance;
              usedRetryMerge = true;
              bestRawText = rotText;
              rotatedDeg = angle;
            }
          }
        }
      }

      return {
        extraction: bestExtraction,
        provider: this.name,
        model: `tesseract-${lang}+bilingual-parser-v2`,
        rawOcrText: bestRawText.slice(0, 12_000),
        provenance: {
          ...bestProvenance,
          source_kind: "tesseract_ocr",
          used_retry_merge: usedRetryMerge,
        },
        audit: {
          ocr_languages: lang,
          psm: bestPsm,
          rotated_deg: rotatedDeg,
          was_inverted: Boolean(wasInverted),
          is_digital_screenshot: Boolean(isDigitalScreenshot),
        },
      };
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }
}
