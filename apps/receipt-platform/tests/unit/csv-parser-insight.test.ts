import { describe, expect, test } from "bun:test";
import { CsvStreamParser, type ParsedRow } from "../../src/lib/parser/csv-stream";
import {
  detectBomAndEncoding,
  detectUnsupportedBinary,
  normalizeHeaders,
  sniffDialect,
} from "../../src/lib/parser/dialect";
import {
  resolveRustInspectBinary,
  runRustParserBridge,
} from "../../src/lib/parser/native-bridge";
import { runCsvParserPipeline } from "../../src/lib/parser/pipeline";
import {
  openSampleStream,
  resolveCustomers100kPath,
  resolveCustomers2mZipPath,
} from "../../src/lib/parser/samples";
import {
  AdaptiveCardinality,
  HyperLogLog14,
  SpaceSavingTopK,
  WelfordStats,
} from "../../src/lib/parser/sketches";
import type { ParserStreamEvent } from "../../src/lib/parser/types";

function parseInChunks(text: string, delimiter: "," | ";" | "\t" | "|", chunkSize: number): ParsedRow[] {
  const parser = new CsvStreamParser(delimiter);
  const rows: ParsedRow[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    parser.push(text.slice(i, i + chunkSize), (r) => rows.push(r));
  }
  parser.finish((r) => rows.push(r));
  return rows;
}

function bytesStream(bytes: Uint8Array, chunkSize = 64 * 1024): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.byteLength; i += chunkSize) {
        controller.enqueue(bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize)));
      }
      controller.close();
    },
  });
}

describe("CSV Parser & Insight Engine", () => {
  test("detects BOM encodings and rejects binary file signatures", () => {
    expect(detectBomAndEncoding(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toEqual({
      bom: "utf-8",
      encoding: "utf-8",
      skipBytes: 3,
    });
    expect(detectBomAndEncoding(new Uint8Array([0xff, 0xfe, 0x61, 0x00]))).toEqual({
      bom: "utf-16le",
      encoding: "utf-16le",
      skipBytes: 2,
    });
    expect(detectBomAndEncoding(new Uint8Array([0xfe, 0xff, 0x00, 0x61]))).toEqual({
      bom: "utf-16be",
      encoding: "utf-16be",
      skipBytes: 2,
    });
    expect(detectBomAndEncoding(new Uint8Array([0x61, 0x62]))).toEqual({
      bom: "none",
      encoding: "utf-8",
      skipBytes: 0,
    });

    expect(detectUnsupportedBinary(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]))).toContain("PNG");
    expect(detectUnsupportedBinary(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toContain("JPEG");
    expect(detectUnsupportedBinary(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toContain("PDF");
    expect(detectUnsupportedBinary(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toContain("ZIP");
    expect(detectUnsupportedBinary(new TextEncoder().encode("id,name\n1,Alice\n"))).toBeNull();
  });

  test("auto-detects comma, semicolon, tab, pipe delimiters and line endings", () => {
    const semi = "id;name;price\r\n1;Kopi;18,50\r\n2;Teh;12,00\r\n";
    const semiDialect = sniffDialect(semi, {
      delimiter: "auto",
      hasHeader: "auto",
      bom: "none",
      encoding: "utf-8",
      compressed: "none",
    });
    expect(semiDialect.delimiter).toBe(";");
    expect(semiDialect.lineEnding).toBe("CRLF");
    expect(semiDialect.hasHeader).toBe(true);

    const tsv = "id\tname\tamount\n1\tNasi\t25000\n2\tMie\t18000\n";
    expect(
      sniffDialect(tsv, {
        delimiter: "auto",
        hasHeader: "auto",
        bom: "none",
        encoding: "utf-8",
        compressed: "none",
      }).delimiter,
    ).toBe("\t");

    const pipe = "id|city|score\r1|Jakarta|99\r2|Bandung|85\r";
    const pipeDialect = sniffDialect(pipe, {
      delimiter: "auto",
      hasHeader: "auto",
      bom: "none",
      encoding: "utf-8",
      compressed: "none",
    });
    expect(pipeDialect.delimiter).toBe("|");
    expect(pipeDialect.lineEnding).toBe("CR");

    const noHeader = "101,2026-01-01,45000\n102,2026-01-02,52000\n";
    expect(
      sniffDialect(noHeader, {
        delimiter: "auto",
        hasHeader: "auto",
        bom: "none",
        encoding: "utf-8",
        compressed: "none",
      }).hasHeader,
    ).toBe(false);
  });

  test("RFC 4180 FSM survives 1-byte and 3-byte chunk splits across CRLF, escaped quotes, and multiline fields", () => {
    const sample =
      '\uFEFFid,name,note\r\n' +
      '1,"O""Brien","Alpha, Beta"\r\n' +
      '2,"Kopi","Line 1\r\nLine 2 ""quoted"""\r\n' +
      '3,NoNewlineEOF,"tail"\r\n\r\n' +
      '4,FinalRow,ok';

    for (const chunkSize of [1, 3, 7, 1024]) {
      const rows = parseInChunks(sample, ",", chunkSize);
      expect(rows.length).toBe(5);
      expect(rows[0]!.fields).toEqual(["id", "name", "note"]);
      expect(rows[1]!.fields).toEqual(["1", 'O"Brien', "Alpha, Beta"]);
      expect(rows[1]!.embeddedDelimiterIndices).toEqual([2]);
      expect(rows[2]!.fields).toEqual(["2", "Kopi", 'Line 1\r\nLine 2 "quoted"']);
      expect(rows[2]!.multilineIndices).toEqual([2]);
      expect(rows[3]!.fields).toEqual(["3", "NoNewlineEOF", "tail"]);
      expect(rows[4]!.fields).toEqual(["4", "FinalRow", "ok"]);
    }
  });

  test("normalizes blank and duplicate headers without losing columns", () => {
    const res = normalizeHeaders(["\uFEFFid", "", "name", "Name", "name"], true);
    expect(res.headers).toEqual(["id", "column_2", "name", "Name (2)", "name (3)"]);
    expect(res.blankHeaders).toBe(1);
    expect(res.duplicateHeaders).toBe(2);
  });

  test("streaming sketches meet accuracy bounds (HLL14, AdaptiveCardinality, SpaceSaving, Welford)", () => {
    const hll = new HyperLogLog14();
    const exact = 50_000;
    for (let i = 0; i < exact; i++) {
      hll.add(`cust_${i.toString(16).padStart(8, "0")}`);
    }
    const relErr = Math.abs(hll.estimate() - exact) / exact;
    expect(relErr).toBeLessThan(0.025);

    const card = new AdaptiveCardinality();
    for (let i = 0; i < 4096; i++) card.add(`k${i}`);
    expect(card.mode).toBe("exact");
    expect(card.estimate()).toBe(4096);
    card.add("k4096");
    expect(card.mode).toBe("hll");
    expect(Math.abs(card.estimate() - 4097) / 4097).toBeLessThan(0.05);

    const ss = new SpaceSavingTopK(32);
    for (let i = 0; i < 500; i++) ss.add("heavy.com");
    for (let i = 0; i < 200; i++) ss.add(`noise${i}.net`);
    const top = ss.topK(1);
    expect(top[0]!.value).toBe("heavy.com");
    expect(top[0]!.count).toBeGreaterThanOrEqual(500);

    const w = new WelfordStats();
    for (const x of [10, 20, 30, 40]) w.add(x);
    expect(w.min).toBe(10);
    expect(w.max).toBe(40);
    expect(w.mean).toBe(25);
    expect(w.sum).toBe(100);
    expect(w.stddev()).toBeCloseTo(Math.sqrt(125), 6);
  });

  test("handles edge-cases stress CSV: BOM, multiline quotes, formula risk, ragged rows, and exact duplicate email", async () => {
    const sample = openSampleStream("edge-cases")!;
    const events: ParserStreamEvent[] = [];
    const report = await runCsvParserPipeline(sample.stream, {
      fileName: sample.fileName,
      totalBytes: sample.sizeBytes,
      onEvent: (e) => events.push(e),
    });

    expect(events[0]?.type).toBe("intake");
    expect(events.some((e) => e.type === "detected")).toBe(true);
    expect(events.some((e) => e.type === "parse_complete")).toBe(true);
    expect(events[events.length - 1]?.type).toBe("complete");

    expect(report.dialect.bom).toBe("utf-8");
    expect(report.dialect.delimiter).toBe(",");
    expect(report.dialect.lineEnding).toBe("CRLF");
    expect(report.summary.rowCount).toBe(28);
    expect(report.summary.columnCount).toBe(8);
    expect(report.summary.multilineFields).toBe(1);
    expect(report.summary.malformedRowCount).toBe(2);
    expect(report.summary.formulaRiskCells).toBe(1); // =HYPERLINK, NOT -5000!

    const codes = new Set(report.findings.map((f) => f.code));
    expect(codes.has("BOM_STRIPPED")).toBe(true);
    expect(codes.has("MULTILINE_QUOTED_FIELDS")).toBe(true);
    expect(codes.has("CSV_FORMULA_INJECTION_RISK")).toBe(true);
    expect(codes.has("MALFORMED_ROWS")).toBe(true);
    expect(codes.has("QUOTED_DELIMITERS_PRESENT")).toBe(true);
    expect(codes.has("UNSAFE_KEY_DUPLICATES")).toBe(true);
    expect(codes.has("RIGHT_CENSORED_PERIOD")).toBe(true);
    expect(codes.has("WHITESPACE_PADDED_CELLS")).toBe(true);
    expect(codes.has("NEGATIVE_VALUES_PRESENT")).toBe(true);

    const byName = new Map(report.columns.map((c) => [c.name, c]));
    expect(byName.get("Order Id")?.isPrimaryKeyCandidate).toBe(true);
    expect(byName.get("Amount")?.isPrimaryKeyCandidate).toBe(false);
    expect(byName.get("Merchant")?.isPrimaryKeyCandidate).toBe(false);
    expect(byName.get("Merchant")?.inferredType).toBe("text");
    expect(byName.get("Merchant")?.topValuesMode).toBe("exact");

    for (const f of report.findings) {
      expect(f.title).not.toContain("(s)");
      expect(f.detail).not.toContain("(s)");
      expect(f.title).not.toContain("\u2014");
      expect(f.detail).not.toContain("\u2014");
    }

    expect(report.timings.parseMs).toBeGreaterThanOrEqual(0);
    expect(report.timings.insightMs).toBeGreaterThanOrEqual(0);
    expect(report.timings.totalMs).toBeGreaterThanOrEqual(0);
  });

  test("detects exact UNSAFE_KEY_DUPLICATES, bare/unclosed quotes, and right-censored date cohorts", async () => {
    const lines = ["id,email,region,event_date"];
    // 10 regions x 10 rows each + 1 skewed region (60 rows => z > 3)
    const regions = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
    let id = 1;
    for (const r of regions) {
      for (let j = 0; j < 10; j++) {
        const day = String((j % 28) + 1).padStart(2, "0");
        const month = String((id % 12) + 1).padStart(2, "0");
        lines.push(`${id},u${id}@example.com,${r},2024-${month}-${day}`);
        id++;
      }
    }
    // Full year 2024 coverage for 100 rows; add 60 skewed rows spanning 2024-01-01..2024-12-31
    for (let j = 0; j < 60; j++) {
      const m = String((j % 12) + 1).padStart(2, "0");
      const d = j === 0 ? "01" : j === 59 ? "31" : String((j % 28) + 1).padStart(2, "0");
      const email = j === 59 ? "u1@example.com" : `u${id}@example.com`;
      lines.push(`${id},${email},OUTLIER,${`2024-${m}-${d}`}`);
      id++;
    }
    // Add partial 2025 cohort spanning Jan 1..Jan 31 (13/31 = 0.419/day vs 2024 160/366 = 0.437/day, -4.1% delta)
    for (const day of [1, 3, 6, 8, 11, 13, 16, 18, 21, 23, 26, 28, 31]) {
      lines.push(`${id},u${id}@example.com,A,2025-01-${String(day).padStart(2, "0")}`);
      id++;
    }
    const raw = new TextEncoder().encode(lines.join("\n") + "\n");
    const report = await runCsvParserPipeline(bytesStream(raw), {
      fileName: "rules.csv",
      totalBytes: raw.byteLength,
    });

    const codes = new Set(report.findings.map((f) => f.code));
    expect(codes.has("UNSAFE_KEY_DUPLICATES")).toBe(true);
    expect(codes.has("CATEGORICAL_SKEW_OUTLIERS")).toBe(true);
    expect(codes.has("RIGHT_CENSORED_PERIOD")).toBe(true);

    // Unclosed quote & bare quote recovery
    const broken = 'id,note\n1,abc"def\n2,"unclosed';
    const brokenRows = parseInChunks(broken, ",", 2);
    expect(brokenRows.length).toBe(3);
    expect(brokenRows[1]!.bareQuoteError).toBe(true);
    expect(brokenRows[2]!.unclosedQuoteError).toBe(true);
  });

  test("transparently decompresses gzipped CSV streams", async () => {
    const csv = new TextEncoder().encode("id,merchant,amount\n1,Kopi,25000\n2,Bakso,30000\n");
    const gzStream = bytesStream(csv).pipeThrough(
      new CompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
    );
    const report = await runCsvParserPipeline(gzStream, {
      fileName: "orders.csv.gz",
      totalBytes: null,
    });
    expect(report.dialect.compressed).toBe("gzip");
    expect(report.summary.rowCount).toBe(2);
    expect(report.summary.columnCount).toBe(3);
  });

  test("profiles real 100,000-row customers-100000.csv accurately and quickly", async () => {
    if (!resolveCustomers100kPath()) return;
    const sample = openSampleStream("customers-100k")!;
    const events: ParserStreamEvent[] = [];
    const report = await runCsvParserPipeline(sample.stream, {
      fileName: sample.fileName,
      totalBytes: sample.sizeBytes,
      progressIntervalMs: 40,
      onEvent: (e) => events.push(e),
    });

    expect(report.summary.rowCount).toBe(100_000);
    expect(report.summary.columnCount).toBe(12);
    expect(report.summary.nullCells).toBe(0);
    expect(report.summary.embeddedDelimiterFields).toBe(33_083);
    expect(report.summary.malformedRowCount).toBe(0);
    expect(report.timings.parseMs).toBeGreaterThan(0);
    expect(report.timings.profileMs).toBeGreaterThan(0);
    expect(report.timings.insightMs).toBeGreaterThan(0);
    expect(report.timings.totalMs).toBeLessThan(3500);
    expect(report.timings.parseMs + report.timings.profileMs).toBeLessThanOrEqual(
      report.timings.totalMs + 50,
    );
    expect(events.some((e) => e.type === "progress")).toBe(true);

    const countryCol = report.columns.find((c) => c.name === "Country")!;
    expect(countryCol.topValuesMode).toBe("exact");
    expect(countryCol.topValues[0]).toMatchObject({ value: "Congo", count: 835 });
    expect(countryCol.topValues[1]).toMatchObject({ value: "Korea", count: 820 });
    const outlierNames = countryCol.outlierCategories.map((o) => o.value);
    expect(outlierNames).toContain("Congo");
    expect(outlierNames).toContain("Korea");

    for (const uniqCol of ["Index", "Customer Id", "Email"]) {
      const col = report.columns.find((c) => c.name === uniqCol)!;
      expect(col.topValuesMode).toBe("mostly_unique");
      expect(col.topValues.length).toBe(0);
    }
    expect(report.columns.find((c) => c.name === "Index")?.isPrimaryKeyCandidate).toBe(true);
    expect(report.columns.find((c) => c.name === "Customer Id")?.isPrimaryKeyCandidate).toBe(true);
    expect(report.columns.find((c) => c.name === "Website")?.urlStats?.httpsCount).toBe(50_184);
    expect(report.columns.find((c) => c.name === "Website")?.urlStats?.httpCount).toBe(49_816);
    expect(report.columns.find((c) => c.name === "Phone 1")?.phoneStats?.withExtensionCount).toBe(59_954);

    const codes = new Set(report.findings.map((f) => f.code));
    expect(codes.has("QUOTED_DELIMITERS_PRESENT")).toBe(true);
    expect(codes.has("CATEGORICAL_SKEW_OUTLIERS")).toBe(true);
    expect(codes.has("RIGHT_CENSORED_PERIOD")).toBe(true);
    expect(codes.has("KEY_CARDINALITY_ESTIMATED")).toBe(true);
    expect(codes.has("INDEPENDENT_DOMAIN_COLUMNS")).toBe(true);
    const indep = report.findings.find((f) => f.code === "INDEPENDENT_DOMAIN_COLUMNS")!;
    expect(indep.detail).toContain("19 of 100,000 rows");
    for (const f of report.findings) {
      expect(f.title).not.toContain("(s)");
      expect(f.detail).not.toContain("(s)");
      expect(f.title).not.toContain("\u2014");
      expect(f.detail).not.toContain("\u2014");
    }
  });

  test("native Rust bridge parses arbitrary BOM/semicolon/ragged CSV and matches 100k parity", async () => {
    const rustBin = resolveRustInspectBinary();
    if (process.env.REQUIRE_RUST_PARSER_BIN === "1") {
      expect(rustBin).not.toBeNull();
    }
    if (!rustBin) return;

    const customersPath = resolveCustomers100kPath();
    if (customersPath) {
      const events: ParserStreamEvent[] = [];
      const report = await runRustParserBridge({
        binaryPath: rustBin,
        filePath: customersPath,
        fileName: "customers-100000.csv",
        progressMs: 40,
        onEvent: (e) => events.push(e),
      });

      expect(report.dialect.engine).toBe("rust-native");
      expect(report.summary.rowCount).toBe(100_000);
      expect(report.summary.columnCount).toBe(12);
      expect(report.summary.nullCells).toBe(0);
      expect(report.summary.embeddedDelimiterFields).toBe(33_083);
      expect(report.summary.malformedRowCount).toBe(0);
      expect(report.timings.parseMs).toBeGreaterThan(0);
      expect(report.timings.insightMs).toBeGreaterThan(0);
      expect(events.some((e) => e.type === "complete")).toBe(true);

      const countryCol = report.columns.find((c) => c.name === "Country")!;
      expect(countryCol.topValuesMode).toBe("exact");
      expect(countryCol.topValues[0]).toMatchObject({ value: "Congo", count: 835 });
      expect(countryCol.topValues[1]).toMatchObject({ value: "Korea", count: 820 });
      const outlierNames = countryCol.outlierCategories.map((o) => o.value);
      expect(outlierNames).toContain("Congo");
      expect(outlierNames).toContain("Korea");

      for (const uniqCol of ["Index", "Customer Id", "Email"]) {
        const col = report.columns.find((c) => c.name === uniqCol)!;
        expect(col.topValuesMode).toBe("mostly_unique");
        expect(col.topValues.length).toBe(0);
      }
      expect(report.columns.find((c) => c.name === "Website")?.urlStats?.httpsCount).toBe(50_184);
      expect(report.columns.find((c) => c.name === "Phone 1")?.phoneStats?.withExtensionCount).toBe(59_954);

      const codes = new Set(report.findings.map((f) => f.code));
      expect(codes.has("CATEGORICAL_SKEW_OUTLIERS")).toBe(true);
      expect(codes.has("RIGHT_CENSORED_PERIOD")).toBe(true);
      expect(codes.has("INDEPENDENT_DOMAIN_COLUMNS")).toBe(true);
      for (const f of report.findings) {
        expect(f.title).not.toContain("(s)");
        expect(f.detail).not.toContain("(s)");
        expect(f.title).not.toContain("\u2014");
        expect(f.detail).not.toContain("\u2014");
      }
    }

    // Verify Zip-Bomb ceiling fails cleanly when decompressed cap is exceeded
    const zip2m = resolveCustomers2mZipPath();
    if (zip2m) {
      let caught = "";
      try {
        await runRustParserBridge({
          binaryPath: rustBin,
          filePath: zip2m,
          fileName: "customers-2000000.zip",
          maxDecompressedBytes: 64 * 1024,
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      expect(caught).toContain("safety limit");
    }
  });
});
