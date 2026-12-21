import type { BomKind, CsvDelimiter, DelimiterOption, DialectInfo, HeaderOption, LineEndingKind } from "./types";

const CANDIDATE_DELIMITERS: CsvDelimiter[] = [",", ";", "\t", "|"];

export function delimiterLabel(delimiter: CsvDelimiter): string {
  if (delimiter === ",") return "Comma (,)";
  if (delimiter === ";") return "Semicolon (;)";
  if (delimiter === "\t") return "Tab (\\t)";
  return "Pipe (|)";
}

export function isGzipMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

export function detectUnsupportedBinary(bytes: Uint8Array): string | null {
  if (bytes.length >= 4) {
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
      return "ZIP archives are not parsed directly in the web tool. Extract the CSV (or gzip as .csv.gz), or run `uv run aira stream` locally for BZip2 ZIP files.";
    }
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return "Uploaded file appears to be a PNG image, not a CSV text file.";
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "Uploaded file appears to be a JPEG image, not a CSV text file.";
    }
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
      return "Uploaded file appears to be a PDF document, not a CSV text file.";
    }
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return "Uploaded file appears to be a GIF image, not a CSV text file.";
    }
  }
  // Check for NUL bytes outside UTF-16 BOM payloads
  if (bytes.length >= 2) {
    const isUtf16 =
      (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
    if (!isUtf16) {
      const scanLen = Math.min(bytes.length, 4096);
      for (let i = 0; i < scanLen; i++) {
        if (bytes[i] === 0x00) {
          return "Uploaded file contains binary NUL bytes and does not look like a UTF-8/UTF-16 CSV.";
        }
      }
    }
  }
  return null;
}

export function detectBomAndEncoding(bytes: Uint8Array): {
  bom: BomKind;
  encoding: "utf-8" | "utf-16le" | "utf-16be";
  skipBytes: number;
} {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { bom: "utf-8", encoding: "utf-8", skipBytes: 3 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { bom: "utf-16le", encoding: "utf-16le", skipBytes: 2 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { bom: "utf-16be", encoding: "utf-16be", skipBytes: 2 };
  }
  return { bom: "none", encoding: "utf-8", skipBytes: 0 };
}

function detectLineEnding(sample: string): LineEndingKind {
  let inQuotes = false;
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < sample.length; i++) {
    const ch = sample[i];
    if (ch === '"') {
      if (inQuotes && sample[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (inQuotes) continue;
    if (ch === "\r") {
      if (sample[i + 1] === "\n") {
        crlf++;
        i++;
      } else {
        cr++;
      }
    } else if (ch === "\n") {
      lf++;
    }
  }
  const kinds = (crlf > 0 ? 1 : 0) + (lf > 0 ? 1 : 0) + (cr > 0 ? 1 : 0);
  if (kinds === 0) return "NONE";
  if (kinds > 1) return "MIXED";
  if (crlf > 0) return "CRLF";
  if (lf > 0) return "LF";
  return "CR";
}

function parseSampleRows(sample: string, delimiter: CsvDelimiter, maxRows = 25): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let start = 0;
  const len = sample.length;

  const pushSlice = (end: number) => {
    if (end > start) field += sample.slice(start, end);
  };

  for (let i = 0; i < len; i++) {
    const ch = sample[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && sample[i + 1] === '"') {
          pushSlice(i + 1);
          i++;
          start = i + 1;
        } else {
          pushSlice(i);
          inQuotes = false;
          start = i + 1;
        }
      }
      continue;
    }
    if (ch === '"' && field.length === 0 && i === start) {
      inQuotes = true;
      start = i + 1;
      continue;
    }
    if (ch === delimiter) {
      pushSlice(i);
      row.push(field);
      field = "";
      start = i + 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      pushSlice(i);
      row.push(field);
      field = "";
      if (ch === "\r" && i + 1 < len && sample[i + 1] === "\n") i++;
      start = i + 1;
      if (!(row.length === 1 && row[0] === "")) {
        rows.push(row);
        if (rows.length >= maxRows) return rows;
      }
      row = [];
    }
  }
  // Only include final trailing row if we did not end mid-quote (truncated sniff buffer)
  if (!inQuotes) {
    pushSlice(len);
    row.push(field);
    if (!(row.length === 1 && row[0] === "") && rows.length < maxRows) {
      // Drop potentially truncated last line when sniff buffer is near full
      if (sample.length < 15_000 || rows.length < 2) {
        rows.push(row);
      }
    }
  }
  return rows;
}

function scoreDelimiter(sample: string, delimiter: CsvDelimiter): { score: number; modeCols: number } {
  const rows = parseSampleRows(sample, delimiter, 25);
  if (rows.length === 0) return { score: 0, modeCols: 0 };

  const counts = new Map<number, number>();
  for (const r of rows) {
    counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
  }
  let modeCols = 1;
  let modeFreq = 0;
  for (const [cols, freq] of counts) {
    if (freq > modeFreq || (freq === modeFreq && cols > modeCols)) {
      modeCols = cols;
      modeFreq = freq;
    }
  }
  const consistency = modeFreq / rows.length;
  if (modeCols < 2) return { score: consistency * 0.1, modeCols };
  const score = consistency * 0.65 + 0.25 + Math.min(modeCols, 20) / 200;
  return { score, modeCols };
}

function looksTypedValue(raw: string): boolean {
  const v = raw.trim();
  if (!v) return false;
  if (/^[+-]?\d+(?:[.,]\d+)?$/.test(v)) return true;
  if (/^(true|false|yes|no)$/i.test(v)) return true;
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return true;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return true;
  if (/^https?:\/\//i.test(v)) return true;
  return false;
}

function inferHasHeader(rows: string[][]): { hasHeader: boolean; confidence: number } {
  if (rows.length < 2) return { hasHeader: true, confidence: 0.55 };
  const first = rows[0]!;
  const body = rows.slice(1, 16);
  if (first.length === 0) return { hasHeader: true, confidence: 0.5 };

  let firstTyped = 0;
  let firstNonEmpty = 0;
  const firstSeen = new Set<string>();
  let firstDupes = 0;

  for (const cell of first) {
    const t = cell.trim();
    if (!t) continue;
    firstNonEmpty++;
    if (looksTypedValue(t)) firstTyped++;
    const key = t.toLowerCase();
    if (firstSeen.has(key)) firstDupes++;
    else firstSeen.add(key);
  }

  let bodyTypedCols = 0;
  for (let col = 0; col < first.length; col++) {
    let typed = 0;
    let nonEmpty = 0;
    for (const r of body) {
      const cell = (r[col] ?? "").trim();
      if (!cell) continue;
      nonEmpty++;
      if (looksTypedValue(cell)) typed++;
    }
    if (nonEmpty > 0 && typed / nonEmpty >= 0.6) bodyTypedCols++;
  }

  const firstAllStrings = firstNonEmpty > 0 && firstTyped === 0;
  const firstUnique = firstDupes === 0 && firstNonEmpty >= Math.ceil(first.length * 0.6);

  if (firstAllStrings && bodyTypedCols > 0) {
    return { hasHeader: true, confidence: 0.96 };
  }
  if (firstTyped >= Math.ceil(first.length * 0.5) && bodyTypedCols > 0) {
    return { hasHeader: false, confidence: 0.85 };
  }
  if (firstAllStrings && firstUnique) {
    return { hasHeader: true, confidence: 0.78 };
  }
  if (firstDupes > 0 && firstTyped > 0) {
    return { hasHeader: false, confidence: 0.75 };
  }
  return { hasHeader: true, confidence: 0.6 };
}

export function normalizeHeaders(
  rawHeaders: string[],
  hasHeader: boolean,
): {
  headers: string[];
  originalHeaders: string[];
  blankHeaders: number;
  duplicateHeaders: number;
} {
  const originalHeaders: string[] = [];
  const headers: string[] = [];
  const seen = new Map<string, number>();
  let blankHeaders = 0;
  let duplicateHeaders = 0;

  for (let i = 0; i < rawHeaders.length; i++) {
    const raw = hasHeader ? (rawHeaders[i] ?? "").replace(/^\uFEFF/, "").trim() : `column_${i + 1}`;
    originalHeaders.push(hasHeader ? (rawHeaders[i] ?? "").replace(/^\uFEFF/, "") : `column_${i + 1}`);
    let name = raw;
    if (!name) {
      blankHeaders++;
      name = `column_${i + 1}`;
    }
    const key = name.toLowerCase();
    const prev = seen.get(key) ?? 0;
    if (prev > 0) {
      duplicateHeaders++;
      let suffix = prev + 1;
      let candidate = `${name} (${suffix})`;
      while (seen.has(candidate.toLowerCase())) {
        suffix++;
        candidate = `${name} (${suffix})`;
      }
      seen.set(key, suffix);
      seen.set(candidate.toLowerCase(), 1);
      headers.push(candidate);
    } else {
      seen.set(key, 1);
      headers.push(name);
    }
  }

  return { headers, originalHeaders, blankHeaders, duplicateHeaders };
}

export function sniffDialect(
  sampleText: string,
  options: {
    delimiter: DelimiterOption;
    hasHeader: HeaderOption;
    bom: BomKind;
    encoding: string;
    compressed: "none" | "gzip";
  },
): DialectInfo {
  const cleanSample = sampleText.replace(/^\uFEFF/, "");
  const lineEnding = detectLineEnding(cleanSample);

  let chosenDelimiter: CsvDelimiter = ",";
  let delimiterAutoDetected = false;

  if (options.delimiter !== "auto") {
    chosenDelimiter = options.delimiter;
  } else {
    delimiterAutoDetected = true;
    let bestScore = -1;
    let bestCols = 0;
    for (const candidate of CANDIDATE_DELIMITERS) {
      const { score, modeCols } = scoreDelimiter(cleanSample, candidate);
      if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && modeCols > bestCols)) {
        bestScore = score;
        bestCols = modeCols;
        chosenDelimiter = candidate;
      }
    }
    if (bestCols < 2) chosenDelimiter = ",";
  }

  const sampleRows = parseSampleRows(cleanSample, chosenDelimiter, 20);
  const inferred =
    options.hasHeader === "auto"
      ? inferHasHeader(sampleRows)
      : { hasHeader: options.hasHeader, confidence: 1 };

  const colCount = sampleRows[0]?.length ?? 0;

  return {
    delimiter: chosenDelimiter,
    delimiterLabel: delimiterLabel(chosenDelimiter),
    delimiterAutoDetected,
    lineEnding,
    hasHeader: inferred.hasHeader,
    hasHeaderAutoDetected: options.hasHeader === "auto",
    bom: options.bom,
    encoding: options.encoding,
    compressed: options.compressed,
    engine: "ts-stream",
    estimatedHeaderCols: colCount,
    blankHeaders: 0,
    duplicateHeaders: 0,
    headerConfidence: inferred.confidence,
  };
}
