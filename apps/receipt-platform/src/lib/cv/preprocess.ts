import sharp from "sharp";
import { rasterizePdfPages } from "./pdf-rasterize";

// Cap libvips memory strictly to avoid Bun/glibc arena bloat inside 512 MiB Docker containers
sharp.concurrency(1);
sharp.cache(false);

export interface CropRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ImageProfile {
  isDarkMode: boolean;
  isDigitalScreenshot: boolean;
  cropRect: CropRect | null;
  width: number;
  height: number;
}

export interface PreprocessedReceipt {
  pages: Array<{ buffer: Buffer; mimeType: string }>;
  rawPdfBuffer?: Buffer;
  thumbnailBuffer: Buffer | null;
  usedNativePdfFallback: boolean;
  isDigitalScreenshot?: boolean;
  wasInverted?: boolean;
}

/**
 * Single lightweight 160px pass to detect dark-mode UI screenshots, light digital
 * screenshots (GoFood/GrabFood/ShopeeFood/email), and thermal-paper crop bounds
 * WITHOUT encoding an intermediate full-resolution PNG.
 */
export async function analyzeReceiptImage(raw: Buffer): Promise<ImageProfile> {
  const meta = await sharp(raw).rotate().metadata();
  const W = meta.width ?? 0;
  const H = meta.height ?? 0;
  if (W < 100 || H < 100) {
    return { isDarkMode: false, isDigitalScreenshot: false, cropRect: null, width: W, height: H };
  }

  const sw = Math.min(160, W);
  const { data, info } = await sharp(raw)
    .rotate()
    .resize({ width: sw })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pw = info.width;
  const ph = info.height;
  const totalPixels = pw * ph;
  const colScore = new Float64Array(pw);
  const rowScore = new Float64Array(ph);

  let lumSum = 0;
  let darkPixels = 0;
  let flatWhitePixels = 0;
  let borderPixels = 0;
  let flatBorderPixels = 0;

  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const idx = (y * pw + x) * info.channels;
      const r = data[idx]!;
      const g = data[idx + 1] ?? r;
      const b = data[idx + 2] ?? r;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);

      lumSum += lum;
      if (lum < 90) darkPixels++;
      if (lum > 244 && sat < 8) flatWhitePixels++;

      const isBorder = x < 3 || x >= pw - 3;
      if (isBorder) {
        borderPixels++;
        if ((lum > 240 && sat < 12) || (lum < 65 && sat < 18)) {
          flatBorderPixels++;
        }
      }

      if (lum > 140 && sat < 42) {
        colScore[x] = colScore[x]! + 1;
        rowScore[y] = rowScore[y]! + 1;
      }
    }
  }

  const meanLum = lumSum / Math.max(1, totalPixels);
  const darkRatio = darkPixels / Math.max(1, totalPixels);
  const flatWhiteRatio = flatWhitePixels / Math.max(1, totalPixels);
  const flatBorderRatio = flatBorderPixels / Math.max(1, borderPixels);

  const isDarkMode = meanLum < 115 && darkRatio >= 0.55;
  const isDigitalScreenshot = isDarkMode || (flatWhiteRatio >= 0.5 && flatBorderRatio >= 0.72);

  if (isDigitalScreenshot) {
    return { isDarkMode, isDigitalScreenshot: true, cropRect: null, width: W, height: H };
  }

  const maxCol = Math.max(...colScore);
  const maxRow = Math.max(...rowScore);
  if (maxCol < ph * 0.25 || maxRow < pw * 0.25) {
    return { isDarkMode: false, isDigitalScreenshot: false, cropRect: null, width: W, height: H };
  }

  let left = 0;
  while (left < pw && colScore[left]! < maxCol * 0.3) left++;
  let right = pw - 1;
  while (right > left && colScore[right]! < maxCol * 0.3) right--;
  let top = 0;
  while (top < ph && rowScore[top]! < maxRow * 0.2) top++;
  let bottom = ph - 1;
  while (bottom > top && rowScore[bottom]! < maxRow * 0.2) bottom--;

  const cropL = Math.min(Math.round((left / pw) * W), W - 1);
  const cropT = Math.min(Math.round((top / ph) * H), H - 1);
  const cropW = Math.min(Math.round(((right - left + 1) / pw) * W), W - cropL);
  const cropH = Math.min(Math.round(((bottom - top + 1) / ph) * H), H - cropT);
  const areaRatio = (cropW * cropH) / (W * H);

  const cropRect =
    areaRatio >= 0.25 && areaRatio <= 0.92 && cropW >= 80 && cropH >= 80
      ? { left: cropL, top: cropT, width: cropW, height: cropH }
      : null;

  return { isDarkMode: false, isDigitalScreenshot: false, cropRect, width: W, height: H };
}

/** Lean 400x560 WebP thumbnail only (skips full-res PNG allocation for sidecar RapidOCR uploads). */
export async function generateReceiptThumbnail(buffer: Buffer, mimeType: string): Promise<Buffer | null> {
  if (mimeType === "application/pdf") return null;
  const profile = await analyzeReceiptImage(buffer);
  const thumbPipeline = sharp(buffer).rotate();
  if (profile.cropRect) {
    thumbPipeline.extract(profile.cropRect);
  }
  return thumbPipeline
    .resize({ width: 400, height: 560, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer();
}

export async function preprocessReceiptBuffer(
  buffer: Buffer,
  mimeType: string,
  options: { contrastEnhance?: boolean } = {},
): Promise<PreprocessedReceipt> {
  if (mimeType === "application/pdf") {
    const pdf = await rasterizePdfPages(buffer, 5);
    if (pdf.usedNativePdfFallback) {
      return {
        pages: [],
        rawPdfBuffer: buffer,
        thumbnailBuffer: null,
        usedNativePdfFallback: true,
        isDigitalScreenshot: false,
        wasInverted: false,
      };
    }
    const processedPages: Array<{ buffer: Buffer; mimeType: string }> = [];
    for (const pageBuf of pdf.pages) {
      const pipeline = sharp(pageBuf)
        .rotate()
        .resize({ width: 1800, height: 2400, fit: "inside", withoutEnlargement: true });
      if (options.contrastEnhance) {
        pipeline.grayscale().normalize().linear(1.15, -18).sharpen({ sigma: 0.7 });
      }
      processedPages.push({ buffer: await pipeline.png().toBuffer(), mimeType: "image/png" });
    }
    const thumb = await sharp(pdf.pages[0]!)
      .rotate()
      .resize({ width: 400, height: 560, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
    return {
      pages: processedPages,
      thumbnailBuffer: thumb,
      usedNativePdfFallback: false,
      isDigitalScreenshot: true,
      wasInverted: false,
    };
  }

  // Run strictly sequential sharp pipelines (no .clone(), no Promise.all) to keep RSS bounded
  const profile = await analyzeReceiptImage(buffer);
  const effectiveW = profile.cropRect ? profile.cropRect.width : profile.width;
  const effectiveH = profile.cropRect ? profile.cropRect.height : profile.height;
  const isTallReceipt = effectiveW > 0 && effectiveH / effectiveW > 2.2;

  const mainPipeline = sharp(buffer).rotate();
  if (profile.cropRect) {
    mainPipeline.extract(profile.cropRect);
  }
  if (effectiveW > 0 && effectiveW < 1000) {
    mainPipeline.resize({ width: Math.min(1300, Math.round(effectiveW * 2.2)), kernel: sharp.kernel.lanczos3 });
  } else if (isTallReceipt) {
    // Preserve readable text width on long digital mobile order receipts (e.g. 833x2560 GrabFood)
    mainPipeline.resize({ width: 1400, withoutEnlargement: true });
  } else {
    mainPipeline.resize({ width: 1800, height: 2400, fit: "inside", withoutEnlargement: true });
  }

  if (profile.isDarkMode) {
    mainPipeline.negate({ alpha: false });
  }
  if (options.contrastEnhance) {
    mainPipeline.grayscale().normalize().linear(1.15, -18).sharpen({ sigma: 0.7 });
  }
  const mainBuf = await mainPipeline.png().toBuffer();

  // Keep UI thumbnail un-inverted so dark-mode screenshots look natural in preview
  const thumbPipeline = sharp(buffer).rotate();
  if (profile.cropRect) {
    thumbPipeline.extract(profile.cropRect);
  }
  const thumbBuf = await thumbPipeline
    .resize({ width: 400, height: 560, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 78 })
    .toBuffer();

  return {
    pages: [{ buffer: mainBuf, mimeType: "image/png" }],
    thumbnailBuffer: thumbBuf,
    usedNativePdfFallback: false,
    isDigitalScreenshot: profile.isDigitalScreenshot,
    wasInverted: profile.isDarkMode,
  };
}
