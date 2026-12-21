export interface OcrBox {
  box: number[][]; // 4-point polygon [[x1,y1], [x2,y2], [x3,y3], [x4,y4]]
  text: string;
  score: number;
}

export interface HeroAmount {
  text: string;
  amountRaw: string;
  score: number;
  heightRatio: number;
}

export interface SpatialRow {
  text: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  yCenter: number;
  height: number;
  boxCount: number;
  leftX: number;
  rightX: number;
  hasRightColumnBox: boolean;
  leftText: string;
  rightText: string | null;
  yGapFromPrev: number;
  heightRatio: number;
  score: number;
}

export interface SpatialLayoutResult {
  reconstructedText: string;
  lines: string[];
  structuredRows: SpatialRow[];
  heroAmounts: HeroAmount[];
  headerCandidates: string[];
  meanConfidence: number;
  medianHeight: number;
  paperXMin: number;
  paperXMax: number;
  keptBoxCount: number;
  droppedBoxCount: number;
  droppedOutlierBoxes: number;
}

interface NormalizedBox {
  text: string;
  score: number;
  xMin: number;
  xMax: number;
  xCenter: number;
  yMin: number;
  yMax: number;
  yCenter: number;
  height: number;
  slope: number;
}

const MONEY_TOKEN_RE = /[-−]?\s*(?:Rp\.?|IDR|USD|CAD|SGD|EUR|GBP|\$)?\s*\d[\d.,]{1,12}/i;
const MERGE_TOTAL_KEYWORD_RE = /\b(?:total|sub\s*-?\s*total|grand|jumlah|bayar|due|change|kembali)\b/i;

function joinRowBoxes(rowSorted: NormalizedBox[]): string {
  if (rowSorted.length === 0) return "";
  let acc = rowSorted[0]!.text;
  let prev = rowSorted[0]!;
  for (let i = 1; i < rowSorted.length; i++) {
    const next = rowSorted[i]!;
    let nextText = next.text;
    if (next.xMin < prev.xMax && acc.length > 0 && nextText.length > 0) {
      const prevEnd = acc[acc.length - 1]!;
      const nextStart = nextText[0]!;
      if (prevEnd.toLowerCase() === nextStart.toLowerCase()) {
        if (nextText.length >= 2 && nextText[1] === " ") {
          // e.g. "Cheezy" + "y Coin..." -> "Cheezy Coin..."
          nextText = nextText.slice(2);
        } else if (acc.length >= 2 && acc[acc.length - 2] === " ") {
          // e.g. "20 Dec 26 1" + "12:12 +0700" -> "20 Dec 26 12:12 +0700"
          acc = acc.slice(0, -2);
        } else if (prevEnd === ",") {
          // e.g. "Dua," + ", Tangerang" -> "Dua, Tangerang"
          nextText = nextText.slice(1).trimStart();
        }
      }
    }
    acc = `${acc} ${nextText}`.replace(/\s+/g, " ").trim();
    prev = next;
  }
  return acc;
}

function clusterBoxesIntoRows(
  boxes: readonly NormalizedBox[],
  activeMedianH: number,
  globalSlope: number,
  paperXMin: number,
  paperXMax: number,
): { lines: string[]; structuredRows: SpatialRow[] } {
  if (boxes.length === 0) return { lines: [], structuredRows: [] };
  const projY = (b: NormalizedBox) => b.yCenter - globalSlope * b.xCenter;
  const medianY = computeMedian(boxes.map((b) => b.yCenter));
  const corrX = (x: number, y: number) => x + globalSlope * (y - medianY);
  const paperWidth = Math.max(1, paperXMax - paperXMin);

  const sorted = [...boxes].sort((a, b) => projY(a) - projY(b) || a.xMin - b.xMin);
  const rows: NormalizedBox[][] = [];

  for (const box of sorted) {
    const boxPy = projY(box);
    let bestRow: NormalizedBox[] | null = null;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      const ref = row[0]!;
      const minH = Math.min(box.height, ref.height);
      const avgPy = row.reduce((acc, item) => acc + projY(item), 0) / row.length;
      const centerDelta = Math.abs(boxPy - avgPy);
      if (centerDelta <= 0.45 * minH) {
        // Height-mismatch guard prevents giant interior stickers from welding onto body text lines
        const rowMedH = Math.max(1, computeMedian(row.map((r) => r.height)));
        const maxH = Math.max(box.height, rowMedH);
        const hRatio = maxH / Math.min(box.height, rowMedH);
        if (maxH >= activeMedianH * 1.55 && hRatio >= 1.55) {
          const hasTotalKeyword =
            MERGE_TOTAL_KEYWORD_RE.test(box.text) || row.some((r) => MERGE_TOTAL_KEYWORD_RE.test(r.text));
          if (!hasTotalKeyword) continue;
        }
        if (centerDelta < bestDelta) {
          bestDelta = centerDelta;
          bestRow = row;
        }
      }
    }
    if (bestRow) {
      bestRow.push(box);
    } else {
      rows.push([box]);
    }
  }

  const orderedRows = rows.sort((a, b) => {
    const ay = a.reduce((s, x) => s + projY(x), 0) / a.length;
    const by = b.reduce((s, x) => s + projY(x), 0) / b.length;
    return ay - by;
  });

  const lines: string[] = [];
  const structuredRows: SpatialRow[] = [];
  let prevYMax = 0;

  for (const row of orderedRows) {
    const rowSorted = [...row].sort((a, b) => a.xMin - b.xMin);
    const text = joinRowBoxes(rowSorted);
    if (!text) continue;

    const xMin = rowSorted[0]!.xMin;
    const xMax = Math.max(...rowSorted.map((b) => b.xMax));
    const yMin = Math.min(...rowSorted.map((b) => b.yMin));
    const yMax = Math.max(...rowSorted.map((b) => b.yMax));
    const yCenter = rowSorted.reduce((s, b) => s + b.yCenter, 0) / rowSorted.length;
    const height = Math.max(1, computeMedian(rowSorted.map((b) => b.height)));
    const yGapFromPrev = structuredRows.length === 0 ? 0 : Math.max(0, yMin - prevYMax);
    prevYMax = yMax;

    let leftText = text;
    let rightText: string | null = null;
    if (rowSorted.length >= 2) {
      const last = rowSorted[rowSorted.length - 1]!;
      const prev = rowSorted[rowSorted.length - 2]!;
      if (last.xMin - prev.xMax >= activeMedianH * 0.6) {
        rightText = last.text;
        leftText = joinRowBoxes(rowSorted.slice(0, -1));
      }
    }

    const hasRightColumnBox =
      corrX(xMax, yCenter) >= paperXMax - Math.max(activeMedianH * 1.8, paperWidth * 0.14);
    let rowWeight = 0;
    let rowScoreSum = 0;
    for (const b of rowSorted) {
      const w = Math.max(1, b.text.length);
      rowScoreSum += b.score * w;
      rowWeight += w;
    }

    lines.push(text);
    structuredRows.push({
      text,
      xMin,
      xMax,
      yMin,
      yMax,
      yCenter,
      height,
      boxCount: rowSorted.length,
      leftX: xMin,
      rightX: xMax,
      hasRightColumnBox,
      leftText,
      rightText,
      yGapFromPrev,
      heightRatio: Math.round((height / activeMedianH) * 100) / 100,
      score: rowWeight > 0 ? Math.round((rowScoreSum / rowWeight) * 1000) / 1000 : 0,
    });
  }

  return { lines, structuredRows };
}

// ponytail: 2-column XY-Cut split handles split-pane email receipts (metadata left, billing right).
// ceiling: 2 vertical panes max. upgrade: recursive XY-Cut if 3-column invoice PDFs are added later.
function detectTwoColumnSplit(
  activeBoxes: readonly NormalizedBox[],
  activeMedianH: number,
  globalSlope: number,
  paperXMin: number,
  paperXMax: number,
  imgHeight: number,
): { banner: NormalizedBox[]; left: NormalizedBox[]; right: NormalizedBox[] } | null {
  if (activeBoxes.length < 16) return null;
  const paperWidth = Math.max(1, paperXMax - paperXMin);
  const minSplitX = paperXMin + 0.32 * paperWidth;
  const maxSplitX = paperXMin + 0.62 * paperWidth;
  const minGutter = activeMedianH * 0.65;
  const crossMargin = activeMedianH * 0.2;
  const minYStart = imgHeight * 0.15;

  // Collect candidate vertical gutter midpoints from lower-body box edges
  const lowerBody = activeBoxes.filter((b) => b.yCenter >= minYStart);
  const candidateXs = new Set<number>();
  const leftEdges = lowerBody.map((b) => b.xMin).filter((x) => x >= minSplitX && x <= maxSplitX + minGutter);
  const rightEdges = lowerBody.map((b) => b.xMax).filter((x) => x >= minSplitX - minGutter && x <= maxSplitX);
  for (const rx of rightEdges) {
    for (const lx of leftEdges) {
      if (lx - rx >= minGutter) {
        const mid = (rx + lx) / 2;
        if (mid >= minSplitX && mid <= maxSplitX) candidateXs.add(Math.round(mid));
      }
    }
  }
  if (candidateXs.size === 0) return null;

  let best: {
    yStart: number;
    gutter: number;
    banner: NormalizedBox[];
    left: NormalizedBox[];
    right: NormalizedBox[];
  } | null = null;

  const uniqueYs = [...new Set(activeBoxes.map((b) => b.yCenter).filter((y) => y >= minYStart))].sort((a, b) => a - b);

  for (const xSplit of candidateXs) {
    // Earliest yStart such that zero boxes with yCenter >= yStart cross [xSplit - crossMargin, xSplit + crossMargin]
    let yStart: number | null = null;
    for (const y of uniqueYs) {
      const crossingBelow = activeBoxes.some(
        (b) => b.yCenter >= y && b.xMin < xSplit + crossMargin && b.xMax > xSplit - crossMargin,
      );
      if (!crossingBelow) {
        yStart = y;
        break;
      }
    }
    if (yStart === null) continue;

    const banner = activeBoxes.filter((b) => b.yCenter < yStart!);
    if (banner.length < 1) continue;
    const left = activeBoxes.filter((b) => b.yCenter >= yStart! && b.xMax <= xSplit);
    const right = activeBoxes.filter((b) => b.yCenter >= yStart! && b.xMin >= xSplit);
    if (left.length < 5 || right.length < 6) continue;

    const maxLeftX = Math.max(...left.map((b) => b.xMax));
    const minRightX = Math.min(...right.map((b) => b.xMin));
    const gutter = minRightX - maxLeftX;
    if (gutter < minGutter) continue;

    const rightMinEnv = minRightX;
    const rightMaxEnv = Math.max(...right.map((b) => b.xMax));
    const rightCluster = clusterBoxesIntoRows(right, activeMedianH, globalSlope, rightMinEnv, rightMaxEnv);
    const labelPriceRows = rightCluster.structuredRows.filter((row) => {
      if (row.rightText !== null && /[a-zA-Z]{3,}/.test(row.leftText) && MONEY_TOKEN_RE.test(row.rightText)) {
        return true;
      }
      if (row.boxCount >= 2 && /[a-zA-Z]{3,}/.test(row.text) && new RegExp(`${MONEY_TOKEN_RE.source}\\s*$`, "i").test(row.text)) {
        return true;
      }
      return false;
    }).length;
    if (labelPriceRows < 3) continue;

    const leftMinEnv = Math.min(...left.map((b) => b.xMin));
    const leftCluster = clusterBoxesIntoRows(left, activeMedianH, globalSlope, leftMinEnv, maxLeftX);
    if (leftCluster.structuredRows.length < 4) continue;
    const leftTrailingMoneyRows = leftCluster.structuredRows.filter((row) =>
      /(?:(?:Rp\.?|IDR|USD|CAD|SGD|EUR|GBP|RM\.?|\$|€|£)\s*\d[\d.,]*|\d{1,3}[.,]\d{2,3})\s*$/i.test(row.text),
    ).length;
    if (leftTrailingMoneyRows >= 2) continue;

    if (!best || yStart < best.yStart || (yStart === best.yStart && gutter > best.gutter)) {
      best = { yStart, gutter, banner, left, right };
    }
  }

  return best ? { banner: best.banner, left: best.left, right: best.right } : null;
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

function computePercentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.max(0, Math.min(1, p));
  const idx = clamped * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

/**
 * Reconstruct clean 2D reading-order lines from neural polygon OCR detections.
 * Pairs left-column dish labels with right-column prices even on tilted/curved receipts,
 * filters low-confidence junk boxes and off-paper sticker outliers, preserves per-row
 * geometry for downstream combo/modifier parsing, and flags giant hero totals by box height.
 */
export function reconstructSpatialLayout(
  boxes: readonly OcrBox[],
  _imgWidth: number,
  imgHeight: number,
): SpatialLayoutResult {
  const kept: NormalizedBox[] = [];
  let droppedBoxCount = 0;

  for (const raw of boxes) {
    const text = (raw.text ?? "").trim();
    if (!text || !raw.box || raw.box.length === 0) {
      droppedBoxCount++;
      continue;
    }
    const isNumericHeavy = /\d/.test(text);
    const minScore = isNumericHeavy ? 0.45 : text.length <= 3 ? 0.52 : 0.45;
    if (raw.score < minScore) {
      droppedBoxCount++;
      continue;
    }
    const xs = raw.box.map((p) => Number(p[0] ?? 0));
    const ys = raw.box.map((p) => Number(p[1] ?? 0));
    const xMin = Math.min(...xs);
    const xMax = Math.max(...xs);
    const yMin = Math.min(...ys);
    const yMax = Math.max(...ys);
    const height = Math.max(1, yMax - yMin);
    const p0 = raw.box[0] ?? [xMin, yMin];
    const p1 = raw.box[1] ?? [xMax, yMin];
    const dx = Number(p1[0] ?? xMax) - Number(p0[0] ?? xMin);
    const dy = Number(p1[1] ?? yMin) - Number(p0[1] ?? yMin);
    const rawSlope = dx >= height * 2 ? dy / dx : 0;
    const slope = Math.abs(rawSlope) <= 0.25 ? rawSlope : 0;
    kept.push({
      text,
      score: raw.score,
      xMin,
      xMax,
      xCenter: (xMin + xMax) / 2,
      yMin,
      yMax,
      yCenter: (yMin + yMax) / 2,
      height,
      slope,
    });
  }

  if (kept.length === 0) {
    return {
      reconstructedText: "",
      lines: [],
      structuredRows: [],
      heroAmounts: [],
      headerCandidates: [],
      meanConfidence: 0,
      medianHeight: 0,
      paperXMin: 0,
      paperXMax: 0,
      keptBoxCount: 0,
      droppedBoxCount,
      droppedOutlierBoxes: 0,
    };
  }

  const medianH = Math.max(1, computeMedian(kept.map((b) => b.height)));
  // Estimate residual global baseline tilt slope from wide text boxes so tilted left+right columns still pair accurately
  const wideSlopes = kept.filter((b) => b.xMax - b.xMin >= b.height * 3 && b.slope !== 0).map((b) => b.slope);
  const globalSlope = wideSlopes.length >= 3 ? computeMedian(wideSlopes) : 0;

  // Slope-deskewed receipt paper horizontal envelope from body-height boxes
  const medianY = computeMedian(kept.map((b) => b.yCenter));
  const corrX = (x: number, y: number) => x + globalSlope * (y - medianY);
  const bodyBoxes = kept.filter((b) => b.height <= medianH * 1.45);
  const refBoxes = bodyBoxes.length >= 4 ? bodyBoxes : kept;
  const paperXMin = computePercentile(
    refBoxes.map((b) => corrX(b.xMin, b.yCenter)),
    0.05,
  );
  const paperXMax = computePercentile(
    refBoxes.map((b) => corrX(b.xMax, b.yCenter)),
    0.95,
  );
  const paperWidth = Math.max(1, paperXMax - paperXMin);

  // Filter off-paper sticker/background outlier boxes only on full receipts (bodyBoxes >= 10)
  let droppedOutlierBoxes = 0;
  const inPaper: NormalizedBox[] = [];
  for (const b of kept) {
    if (bodyBoxes.length >= 10) {
      const cMin = corrX(b.xMin, b.yCenter);
      const cMax = corrX(b.xMax, b.yCenter);
      const rightOverhang = cMax - paperXMax;
      const farRightOutlier =
        rightOverhang > Math.max(medianH * 1.8, paperWidth * 0.12) &&
        (b.height >= medianH * 1.45 || cMin >= paperXMax - medianH * 1.5);
      const completelyOutside = cMin > paperXMax + medianH * 0.5 || cMax < paperXMin - medianH * 0.5;
      if (farRightOutlier || completelyOutside) {
        droppedOutlierBoxes++;
        continue;
      }
    }
    inPaper.push(b);
  }

  const activeBoxes = inPaper.length > 0 ? inPaper : kept;
  const activeMedianH = Math.max(1, computeMedian(activeBoxes.map((b) => b.height)));

  // Character-weighted mean confidence (accurate indicator of OCR quality)
  let weightedScore = 0;
  let totalChars = 0;
  for (const b of activeBoxes) {
    const w = Math.max(1, b.text.length);
    weightedScore += b.score * w;
    totalChars += w;
  }
  const meanConfidence = totalChars > 0 ? Math.round((weightedScore / totalChars) * 1000) / 1000 : 0;

  // Reconstruct rows: detect 2-column split-pane email layouts (metadata left, billing right) before 1D row clustering
  const split = detectTwoColumnSplit(activeBoxes, activeMedianH, globalSlope, paperXMin, paperXMax, imgHeight);
  let lines: string[];
  let structuredRows: SpatialRow[];
  if (split) {
    const bannerCluster = clusterBoxesIntoRows(split.banner, activeMedianH, globalSlope, paperXMin, paperXMax);
    const leftEnvMin = Math.min(...split.left.map((b) => b.xMin));
    const leftEnvMax = Math.max(...split.left.map((b) => b.xMax));
    const leftCluster = clusterBoxesIntoRows(split.left, activeMedianH, globalSlope, leftEnvMin, leftEnvMax);
    const rightEnvMin = Math.min(...split.right.map((b) => b.xMin));
    const rightEnvMax = Math.max(...split.right.map((b) => b.xMax));
    const rightCluster = clusterBoxesIntoRows(split.right, activeMedianH, globalSlope, rightEnvMin, rightEnvMax);
    lines = [...bannerCluster.lines, ...leftCluster.lines, ...rightCluster.lines];
    structuredRows = [
      ...bannerCluster.structuredRows,
      ...leftCluster.structuredRows,
      ...rightCluster.structuredRows,
    ];
  } else {
    const clustered = clusterBoxesIntoRows(activeBoxes, activeMedianH, globalSlope, paperXMin, paperXMax);
    lines = clustered.lines;
    structuredRows = clustered.structuredRows;
  }

  // Giant hero totals (e.g. Mie Gacoan QRIS "-Rp277.500") stand >= 1.55x above median body height
  const heroAmounts: HeroAmount[] = [];
  for (const b of activeBoxes) {
    const heightRatio = b.height / activeMedianH;
    if (heightRatio >= 1.55) {
      const m = MONEY_TOKEN_RE.exec(b.text);
      if (m && !/\b\d{1,2}:\d{2}\b/.test(b.text) && !/\b20\d{2}\b/.test(b.text)) {
        heroAmounts.push({
          text: b.text,
          amountRaw: m[0].trim(),
          score: b.score,
          heightRatio: Math.round(heightRatio * 100) / 100,
        });
      }
    }
  }
  heroAmounts.sort((a, b) => b.heightRatio - a.heightRatio || b.score - a.score);

  const headerCandidates = activeBoxes
    .filter((b) => b.yMin <= imgHeight * 0.25 && b.height >= activeMedianH * 1.15 && /[a-zA-Z]{3,}/.test(b.text))
    .sort((a, b) => b.height - a.height || a.yMin - b.yMin)
    .slice(0, 4)
    .map((b) => b.text);

  return {
    reconstructedText: lines.join("\n"),
    lines,
    structuredRows,
    heroAmounts,
    headerCandidates,
    meanConfidence,
    medianHeight: activeMedianH,
    paperXMin,
    paperXMax,
    keptBoxCount: activeBoxes.length,
    droppedBoxCount,
    droppedOutlierBoxes,
  };
}
