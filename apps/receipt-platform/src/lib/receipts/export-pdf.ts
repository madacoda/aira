// ponytail: zero-dependency PDF 1.4 Type1/WinAnsi writer for crisp single- and multi-page expense statements.
// ceiling: Latin/WinAnsi scripts only, max ~500 ledger rows per client export. upgrade: embed a subsetted TTF (e.g. pdf-lib + fontkit) if CJK/Arabic/Cyrillic receipts or embedded receipt images are required.

import { formatMoney, formatReceiptMerchant, formatShortDate } from "../format";
import { formatPlatformLabel } from "../platforms";
import {
  buildExpenseReportSummary,
  dispRound,
  type CurrencyAccountingSummary,
  type ExpenseReportFilterContext,
  type ExpenseReportModel,
  type MerchantSummaryRow,
  type PlatformSummaryRow,
} from "./report-summary";
import type { ReceiptRecord } from "../ports";

const PAGE_W = 595.28; // A4 portrait width (pt)
const PAGE_H = 841.89; // A4 portrait height (pt)
const MARGIN_L = 42;
const MARGIN_R = 42;
const CONTENT_W = PAGE_W - MARGIN_L - MARGIN_R; // 511.28pt
const MARGIN_TOP = 42;
const FOOTER_Y = 28;
const CONTENT_BOTTOM = 54;

type FontId = "F1" | "F2" | "F3";
type Rgb = readonly [number, number, number];

const C_TEAL: Rgb = [0.09, 0.42, 0.384]; // #176B62 brand pine-teal
const C_INK: Rgb = [0.11, 0.125, 0.15]; // near-black crisp ink
const C_MUTED: Rgb = [0.41, 0.435, 0.47]; // slate secondary
const C_FAINT: Rgb = [0.62, 0.64, 0.67]; // subtle metadata
const C_RULE: Rgb = [0.855, 0.86, 0.87]; // hairline divider
const C_RULE_DARK: Rgb = [0.32, 0.34, 0.37]; // accounting subtotal/total rule
const C_PANEL: Rgb = [0.968, 0.972, 0.97]; // subtle alabaster summary box
const C_ZEBRA: Rgb = [0.985, 0.987, 0.986]; // delicate alternating ledger row fill
const C_PANEL_BORDER: Rgb = [0.88, 0.895, 0.89];
const C_BAR_BG: Rgb = [0.92, 0.93, 0.93];
const C_EMERALD: Rgb = [0.08, 0.44, 0.28]; // verified / discounts
const C_AMBER_BG: Rgb = [0.992, 0.968, 0.92];
const C_AMBER_BORDER: Rgb = [0.86, 0.71, 0.42];
const C_AMBER_TEXT: Rgb = [0.54, 0.35, 0.05];
const C_RED_TEXT: Rgb = [0.66, 0.15, 0.15];

const ZERO_DECIMAL = new Set(["IDR", "JPY", "KRW", "VND"]);

// Standard Adobe AFM glyph widths (per 1000 em) for printable ASCII 32..126
const HELV_W: readonly number[] = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

const HELV_B_W: readonly number[] = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

const WINANSI_MAP: Record<number, number> = {
  0x20ac: 0x80,
  0x201a: 0x82,
  0x201e: 0x84,
  0x2026: 0x85,
  0x2020: 0x86,
  0x2021: 0x87,
  0x2030: 0x89,
  0x2018: 0x91,
  0x2019: 0x92,
  0x201c: 0x93,
  0x201d: 0x94,
  0x2022: 0x95,
  0x2013: 0x96,
  0x2014: 0x97,
  0x2122: 0x99,
};

interface PdfInfoMetadata {
  title: string;
  author: string;
  subject: string;
  creator: string;
  creationDateIso: string;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

function sanitizeText(raw: string): string {
  return raw
    .replaceAll("\r\n", " ")
    .replaceAll("\n", " ")
    .replaceAll("\r", " ")
    .replaceAll("\t", " ")
    .replace(/\s+/g, " ")
    .trim();
}

function charWidth(code: number, font: FontId): number {
  const table = font === "F2" ? HELV_B_W : HELV_W;
  if (code >= 32 && code <= 126) return table[code - 32]!;
  if (code === 0x2014) return 1000;
  if (code === 0x2013) return 556;
  if (code === 0x2026) return 1000;
  if (code === 0x2020) return 556;
  if (code === 0x2018 || code === 0x2019) return 222;
  if (code === 0x201c || code === 0x201d) return 333;
  if (code === 0x2022) return 350;
  if (code === 0x00b7) return 278;
  if (code === 0x20ac || code === 0x00a3 || code === 0x00a5) return 556;
  return 556;
}

function measureText(text: string, font: FontId, size: number): number {
  let sum = 0;
  for (let i = 0; i < text.length; i++) {
    sum += charWidth(text.charCodeAt(i), font);
  }
  return (sum / 1000) * size;
}

function truncateText(raw: string, font: FontId, size: number, maxWidth: number): string {
  const s = sanitizeText(raw);
  if (measureText(s, font, size) <= maxWidth) return s;
  const ell = "...";
  const target = maxWidth - measureText(ell, font, size);
  if (target <= 0) return ell;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (measureText(out + ch, font, size) > target) break;
    out += ch;
  }
  return `${out.trimEnd()}${ell}`;
}

function wrapText(raw: string, font: FontId, size: number, maxWidth: number): string[] {
  const clean = sanitizeText(raw);
  if (!clean) return [];
  const words = clean.split(" ");
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const candidate = cur ? `${cur} ${w}` : w;
    if (measureText(candidate, font, size) <= maxWidth) {
      cur = candidate;
    } else {
      if (cur) lines.push(cur);
      cur = measureText(w, font, size) <= maxWidth ? w : truncateText(w, font, size, maxWidth);
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

// Encodes any Unicode string to pure single-byte ASCII PDF string literal content (WinAnsi + octal escapes)
function encodePdfWinAnsi(raw: string): string {
  const s = sanitizeText(raw);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i)!;
    if (cp > 0xffff) i++;

    if (cp === 0x5c || cp === 0x28 || cp === 0x29) {
      out += `\\${String.fromCharCode(cp)}`;
    } else if (cp >= 0x20 && cp <= 0x7e) {
      out += String.fromCharCode(cp);
    } else if (WINANSI_MAP[cp] !== undefined) {
      out += `\\${WINANSI_MAP[cp]!.toString(8).padStart(3, "0")}`;
    } else if (cp >= 0xa0 && cp <= 0xff) {
      out += `\\${cp.toString(8).padStart(3, "0")}`;
    } else {
      out += "?";
    }
  }
  return out;
}

function formatPdfCreationDate(isoDate: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return null;
  return `D:${m[1]}${m[2]}${m[3]}000000Z`;
}

function n(val: number): string {
  return val.toFixed(2).replace(/\.00$/, "");
}

class PdfDocBuilder {
  private pages: string[][] = [];
  private ops: string[] = [];
  y = MARGIN_TOP;

  constructor() {
    this.addPage();
  }

  addPage(): void {
    this.ops = [];
    this.pages.push(this.ops);
    this.y = MARGIN_TOP;
  }

  get pageCount(): number {
    return this.pages.length;
  }

  ensureSpace(height: number, onNewPage?: () => void): void {
    if (this.y + height > PAGE_H - CONTENT_BOTTOM) {
      this.addPage();
      onNewPage?.();
    }
  }

  private py(topY: number): number {
    return PAGE_H - topY;
  }

  rect(x: number, topY: number, w: number, h: number, fill?: Rgb, stroke?: Rgb, lineWidth = 0.5): void {
    const pdfY = this.py(topY + h);
    if (fill) this.ops.push(`${n(fill[0])} ${n(fill[1])} ${n(fill[2])} rg`);
    if (stroke) {
      this.ops.push(`${n(stroke[0])} ${n(stroke[1])} ${n(stroke[2])} RG`);
      this.ops.push(`${n(lineWidth)} w`);
    }
    const paint = fill && stroke ? "B" : fill ? "f" : "S";
    this.ops.push(`${n(x)} ${n(pdfY)} ${n(w)} ${n(h)} re ${paint}`);
  }

  line(x1: number, topY1: number, x2: number, topY2: number, stroke: Rgb = C_RULE, lineWidth = 0.5): void {
    this.ops.push(
      `${n(stroke[0])} ${n(stroke[1])} ${n(stroke[2])} RG ${n(lineWidth)} w ${n(x1)} ${n(this.py(topY1))} m ${n(x2)} ${n(this.py(topY2))} l S`,
    );
  }

  text(
    raw: string,
    x: number,
    baselineTopY: number,
    opts: { font?: FontId; size?: number; color?: Rgb; align?: "left" | "right" | "center"; maxWidth?: number } = {},
  ): void {
    const font = opts.font ?? "F1";
    const size = opts.size ?? 9;
    const color = opts.color ?? C_INK;
    const str = opts.maxWidth !== undefined ? truncateText(raw, font, size, opts.maxWidth) : sanitizeText(raw);
    const width = measureText(str, font, size);
    const tx = opts.align === "right" ? x - width : opts.align === "center" ? x - width / 2 : x;
    this.ops.push(
      `BT ${n(color[0])} ${n(color[1])} ${n(color[2])} rg /${font} ${n(size)} Tf ${n(tx)} ${n(this.py(baselineTopY))} Td (${encodePdfWinAnsi(str)}) Tj ET`,
    );
  }

  buildBytes(footerLeft: string, info?: PdfInfoMetadata): Uint8Array {
    // Stamp footers on every page now that total pageCount is known
    const total = this.pages.length;
    for (let i = 0; i < total; i++) {
      this.ops = this.pages[i]!;
      const ruleY = PAGE_H - FOOTER_Y - 12;
      this.line(MARGIN_L, ruleY, PAGE_W - MARGIN_R, ruleY, C_RULE, 0.5);
      this.text(footerLeft, MARGIN_L, PAGE_H - FOOTER_Y, { font: "F1", size: 7.2, color: C_FAINT });
      this.text(`Page ${i + 1} of ${total}`, PAGE_W - MARGIN_R, PAGE_H - FOOTER_Y, {
        font: "F1",
        size: 7.2,
        color: C_MUTED,
        align: "right",
      });
    }

    // Assemble PDF 1.4 objects:
    // 1: Catalog, 2: Pages, 3: F1 Helvetica, 4: F2 Helvetica-Bold, 5: F3 Helvetica-Oblique
    // For each page i: pageObj = 6 + i*2, contentObj = 7 + i*2
    // Optional /Info metadata dictionary at object ID 6 + total*2
    const objects: string[] = [];
    const pageRefs: string[] = [];
    for (let i = 0; i < total; i++) {
      pageRefs.push(`${6 + i * 2} 0 R`);
    }

    objects.push("<< /Type /Catalog /Pages 2 0 R >>");
    objects.push(`<< /Type /Pages /Kids [${pageRefs.join(" ")}] /Count ${total} >>`);
    objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
    objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>");

    for (let i = 0; i < total; i++) {
      const content = this.pages[i]!.join("\n");
      const contentObjId = 7 + i * 2;
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(PAGE_W)} ${n(PAGE_H)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ${contentObjId} 0 R >>`,
      );
      objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    }

    let infoObjId: number | null = null;
    if (info) {
      infoObjId = 6 + total * 2;
      const creationDate = formatPdfCreationDate(info.creationDateIso);
      const entries = [
        `/Title (${encodePdfWinAnsi(info.title)})`,
        `/Author (${encodePdfWinAnsi(info.author)})`,
        `/Subject (${encodePdfWinAnsi(info.subject)})`,
        `/Creator (${encodePdfWinAnsi(info.creator)})`,
      ];
      if (creationDate) entries.push(`/CreationDate (${creationDate})`);
      objects.push(`<< ${entries.join(" ")} >>`);
    }

    let pdf = "%PDF-1.4\n";
    const offsets: number[] = [0];
    for (let i = 0; i < objects.length; i++) {
      offsets.push(pdf.length);
      pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    }
    const xrefOffset = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n`;
    pdf += "0000000000 65535 f \n";
    for (let i = 1; i <= objects.length; i++) {
      pdf += `${String(offsets[i]!).padStart(10, "0")} 00000 n \n`;
    }
    const infoRef = infoObjId !== null ? ` /Info ${infoObjId} 0 R` : "";
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${infoRef} >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

    const bytes = new Uint8Array(pdf.length);
    for (let i = 0; i < pdf.length; i++) {
      bytes[i] = pdf.charCodeAt(i) & 0xff;
    }
    return bytes;
  }
}

function buildAccountingRows(s: CurrencyAccountingSummary): Array<{ label: string; value: string; color?: Rgb }> {
  const zeroDec = ZERO_DECIMAL.has(s.currency.toUpperCase());
  const dSub = dispRound(s.currency, s.subtotal);
  const dDisc = dispRound(s.currency, s.discount);
  const dFees = dispRound(s.currency, s.feesTotal);
  const dAddedTax = dispRound(s.currency, s.addedTaxAmount);
  const dTip = dispRound(s.currency, s.tipAmount);
  const hasInclTax = s.includedTaxAmount > 0;

  const rows: Array<{ label: string; value: string; color?: Rgb }> = [
    { label: "Food subtotal", value: formatMoney(s.currency, dSub) },
  ];
  if (dDisc > 0) {
    rows.push({
      label: "Discounts & promos",
      value: `-${formatMoney(s.currency, dDisc)}`,
      color: C_EMERALD,
    });
  }
  if (dFees > 0) {
    rows.push({ label: "Delivery & service fees", value: formatMoney(s.currency, dFees) });
  }
  if (dAddedTax > 0) {
    rows.push({
      label: hasInclTax ? "Tax (added)" : "Tax",
      value: formatMoney(s.currency, dAddedTax),
    });
  }
  if (dTip > 0) {
    rows.push({ label: "Tips", value: formatMoney(s.currency, dTip) });
  }
  const roundTol = zeroDec ? 1 : 0.01;
  if (Math.abs(s.roundingAdjustment) >= roundTol) {
    const sign = s.roundingAdjustment > 0 ? "+" : "-";
    rows.push({
      label: "Rounding & adjustments",
      value: `${sign}${formatMoney(s.currency, Math.abs(s.roundingAdjustment))}`,
      color: C_MUTED,
    });
  }
  return rows;
}

function accountingCardHeight(s: CurrencyAccountingSummary, reserveInclTaxMemo?: boolean): number {
  const rowCount = buildAccountingRows(s).length;
  const hasMemo = reserveInclTaxMemo ?? s.includedTaxAmount > 0;
  const footerBlockH = hasMemo ? 44 : 33;
  return 35 + rowCount * 13.5 + footerBlockH;
}

function drawAccountingCard(
  doc: PdfDocBuilder,
  x: number,
  topY: number,
  w: number,
  s: CurrencyAccountingSummary,
  fixedHeight?: number,
  reserveInclTaxMemo?: boolean,
): number {
  const rows = buildAccountingRows(s);
  const dTotal = dispRound(s.currency, s.totalAmount);
  const hasInclMemo = s.includedTaxAmount > 0;
  const useMemoOffset = reserveInclTaxMemo ?? hasInclMemo;
  const cardH = Math.max(accountingCardHeight(s, useMemoOffset), fixedHeight ?? 0);

  doc.rect(x, topY, w, cardH, C_PANEL, C_PANEL_BORDER, 0.6);

  // Header
  doc.text(`${s.currency} VERIFIED`, x + 12, topY + 16, { font: "F2", size: 7.4, color: C_TEAL });
  doc.text(`${s.receiptCount} ${plural(s.receiptCount, "order")}`, x + w - 12, topY + 16, {
    font: "F1",
    size: 7.5,
    color: C_MUTED,
    align: "right",
  });
  doc.line(x + 12, topY + 22, x + w - 12, topY + 22, C_RULE, 0.5);

  let ry = topY + 34.5;
  for (const row of rows) {
    doc.text(row.label, x + 12, ry, { font: "F1", size: 8.2, color: C_MUTED });
    doc.text(row.value, x + w - 12, ry, { font: "F1", size: 8.2, color: row.color ?? C_INK, align: "right" });
    ry += 13.5;
  }

  // Anchor Total paid + double underline cleanly near card bottom for aligned side-by-side cards
  const totalY = topY + cardH - (useMemoOffset ? 36 : 27);
  doc.line(x + 12, totalY - 12, x + w - 12, totalY - 12, C_RULE_DARK, 0.6);
  doc.text("Total paid", x + 12, totalY, { font: "F2", size: 9.2, color: C_INK });
  doc.text(formatMoney(s.currency, dTotal), x + w - 12, totalY, {
    font: "F2",
    size: 9.5,
    color: C_INK,
    align: "right",
  });
  // Classic accounting double underline
  doc.line(x + 12, totalY + 4.5, x + w - 12, totalY + 4.5, C_RULE_DARK, 0.6);
  doc.line(x + 12, totalY + 6.7, x + w - 12, totalY + 6.7, C_RULE_DARK, 0.6);

  // Honest KPI line separating fees from added tax
  const kpis: string[] = [`Avg ${formatMoney(s.currency, s.avgOrder)}`];
  if (s.deliveryServiceFeePct !== null) kpis.push(`Fees ${s.deliveryServiceFeePct.toFixed(1)}%`);
  if (s.addedTaxPct !== null) kpis.push(`Tax ${s.addedTaxPct.toFixed(1)}%`);
  if (s.discountSavingsPct !== null) kpis.push(`Saved ${s.discountSavingsPct.toFixed(1)}%`);
  doc.text(kpis.join("  |  "), x + 12, topY + cardH - (useMemoOffset ? 19 : 9), {
    font: "F1",
    size: 7.2,
    color: C_MUTED,
  });

  if (hasInclMemo) {
    doc.text(
      `Includes ${formatMoney(s.currency, dispRound(s.currency, s.includedTaxAmount))} tax already in item prices (${s.taxInclusiveCount} ${plural(s.taxInclusiveCount, "order")})`,
      x + 12,
      topY + cardH - 8,
      { font: "F3", size: 6.9, color: C_FAINT, maxWidth: w - 24 },
    );
  }

  return cardH;
}

function drawTopMerchantsColumn(
  doc: PdfDocBuilder,
  x: number,
  topY: number,
  colW: number,
  currency: string,
  merchants: MerchantSummaryRow[],
): number {
  doc.text(`TOP MERCHANTS (${currency})`, x, topY + 6, { font: "F2", size: 7.4, color: C_TEAL });
  doc.line(x, topY + 12, x + colW, topY + 12, C_RULE, 0.6);
  let my = topY + 25.5;
  if (merchants.length === 0) {
    doc.text("No named verified merchants in this period.", x, my, { font: "F3", size: 7.8, color: C_MUTED });
    return 1;
  }
  for (const m of merchants) {
    doc.text(m.merchant, x, my, { font: "F1", size: 7.9, color: C_INK, maxWidth: colW - 118 });
    doc.text(`${m.visits}x`, x + colW - 94, my, { font: "F1", size: 7.3, color: C_MUTED, align: "right" });
    doc.text(`${Math.round(m.sharePct)}%`, x + colW - 68, my, { font: "F1", size: 7.2, color: C_FAINT, align: "right" });
    doc.text(formatMoney(currency, dispRound(currency, m.totalAmount)), x + colW, my, {
      font: "F2",
      size: 7.8,
      color: C_INK,
      align: "right",
    });
    my += 13.5;
  }
  return merchants.length;
}

function drawChannelsColumn(
  doc: PdfDocBuilder,
  x: number,
  topY: number,
  colW: number,
  channels: PlatformSummaryRow[],
): number {
  doc.text("ORDERING CHANNELS", x, topY + 6, { font: "F2", size: 7.4, color: C_TEAL });
  doc.line(x, topY + 12, x + colW, topY + 12, C_RULE, 0.6);
  let cy = topY + 25.5;
  const barW = 54;
  for (const ch of channels) {
    doc.text(ch.label, x, cy, { font: "F1", size: 7.9, color: C_INK, maxWidth: colW - barW - 64 });
    const bx = x + colW - barW - 50;
    doc.rect(bx, cy - 5.2, barW, 5.0, C_BAR_BG);
    const fillW = Math.max(2, (ch.sharePct / 100) * barW);
    doc.rect(bx, cy - 5.2, fillW, 5.0, C_TEAL);
    doc.text(`${ch.count} (${Math.round(ch.sharePct)}%)`, x + colW, cy, {
      font: "F1",
      size: 7.5,
      color: C_MUTED,
      align: "right",
    });
    cy += 13.5;
  }
  return Math.max(channels.length, 1);
}

function buildAuditSummaryRows(model: ExpenseReportModel): Array<{ label: string; value: string; color: Rgb }> {
  const verifiedPct = Math.round((model.verifiedCount / Math.max(1, model.totalRowCount)) * 100);
  const totalTaxIncl = model.verifiedByCurrency.reduce((acc, c) => acc + c.taxInclusiveCount, 0);
  const dupCount = model.potentialDuplicateGroups.length;
  const rows: Array<{ label: string; value: string; color: Rgb }> = [
    {
      label: "Verified",
      value: `${model.verifiedCount} of ${model.totalRowCount} (${verifiedPct}%)`,
      color: C_INK,
    },
    {
      label: "Manual edits",
      value: model.editedCount > 0 ? `${model.editedCount} ${plural(model.editedCount, "receipt")}` : "None",
      color: model.editedCount > 0 ? C_INK : C_MUTED,
    },
    {
      label: "Duplicate check",
      value: dupCount > 0 ? `${dupCount} possible ${plural(dupCount, "pair")}` : "None found",
      color: dupCount > 0 ? C_AMBER_TEXT : C_EMERALD,
    },
    {
      label: "Canceled notices",
      value: model.canceledBannerCount > 0 ? `${model.canceledBannerCount} flagged` : "None",
      color: model.canceledBannerCount > 0 ? C_RED_TEXT : C_EMERALD,
    },
  ];
  if (totalTaxIncl > 0) {
    rows.push({
      label: "Tax-inclusive orders",
      value: `${totalTaxIncl} ${plural(totalTaxIncl, "order")}`,
      color: C_MUTED,
    });
  }
  return rows;
}

function drawAuditSummaryColumn(
  doc: PdfDocBuilder,
  x: number,
  topY: number,
  colW: number,
  model: ExpenseReportModel,
): number {
  const rows = buildAuditSummaryRows(model);
  doc.text("AUDIT SUMMARY", x, topY + 6, { font: "F2", size: 7.4, color: C_TEAL });
  doc.line(x, topY + 12, x + colW, topY + 12, C_RULE, 0.6);
  let ay = topY + 25.5;
  for (const row of rows) {
    doc.text(row.label, x, ay, { font: "F1", size: 7.9, color: C_MUTED });
    doc.text(row.value, x + colW, ay, { font: "F2", size: 7.7, color: row.color, align: "right" });
    ay += 13.5;
  }
  return rows.length;
}

const LEDGER_COLS = {
  dateX: MARGIN_L + 4,
  dateW: 52,
  merchantX: MARGIN_L + 64,
  merchantW: 160,
  channelX: MARGIN_L + 232,
  channelW: 72,
  itemsRightX: MARGIN_L + 326,
  statusX: MARGIN_L + 336,
  statusW: 48,
  subtotalRightX: MARGIN_L + 444,
  totalRightX: PAGE_W - MARGIN_R - 4,
} as const;

const STATUS_LABELS: Record<string, { label: string; color: Rgb }> = {
  verified: { label: "Verified", color: C_EMERALD },
  needs_review: { label: "Needs review", color: C_AMBER_TEXT },
  failed: { label: "Failed", color: C_RED_TEXT },
  pending: { label: "Pending", color: C_MUTED },
  processing: { label: "Processing", color: C_MUTED },
};

function drawLedgerHeader(doc: PdfDocBuilder, continuation = false): void {
  if (continuation) {
    doc.text("ITEMIZED RECEIPT LEDGER (CONTINUED)", MARGIN_L, doc.y + 8, {
      font: "F2",
      size: 7.5,
      color: C_TEAL,
    });
    doc.y += 16;
  }
  doc.rect(MARGIN_L, doc.y, CONTENT_W, 18, C_PANEL);
  const by = doc.y + 12;
  doc.text("DATE", LEDGER_COLS.dateX, by, { font: "F2", size: 6.8, color: C_MUTED });
  doc.text("MERCHANT", LEDGER_COLS.merchantX, by, { font: "F2", size: 6.8, color: C_MUTED });
  doc.text("CHANNEL", LEDGER_COLS.channelX, by, { font: "F2", size: 6.8, color: C_MUTED });
  doc.text("ITEMS", LEDGER_COLS.itemsRightX, by, { font: "F2", size: 6.8, color: C_MUTED, align: "right" });
  doc.text("STATUS", LEDGER_COLS.statusX, by, { font: "F2", size: 6.8, color: C_MUTED });
  doc.text("SUBTOTAL", LEDGER_COLS.subtotalRightX, by, { font: "F2", size: 6.8, color: C_MUTED, align: "right" });
  doc.text("TOTAL", LEDGER_COLS.totalRightX, by, { font: "F2", size: 6.8, color: C_MUTED, align: "right" });
  doc.line(MARGIN_L, doc.y + 18, PAGE_W - MARGIN_R, doc.y + 18, C_RULE_DARK, 0.55);
  doc.y += 18;
}

export function buildReceiptsPdf(rows: ReceiptRecord[], ctx: ExpenseReportFilterContext): Uint8Array {
  const model = buildExpenseReportSummary(rows, ctx);
  const doc = new PdfDocBuilder();
  const duplicateIdSet = new Set(model.duplicateReceiptIds);

  // 1. Pine-teal top accent bar + masthead
  doc.rect(0, 0, PAGE_W, 4, C_TEAL);
  doc.text("AIRA", MARGIN_L, doc.y + 10, { font: "F2", size: 8.5, color: C_TEAL });
  doc.text("Food Expense Statement", MARGIN_L, doc.y + 29, { font: "F2", size: 17, color: C_INK });
  doc.text(`${model.scopeLabel}  |  ${model.dateRangeLabel}`, MARGIN_L, doc.y + 44, {
    font: "F1",
    size: 8.8,
    color: C_MUTED,
  });

  doc.text(`Ref ${model.statementRef}`, PAGE_W - MARGIN_R, doc.y + 9, {
    font: "F1",
    size: 7.4,
    color: C_MUTED,
    align: "right",
  });
  doc.text(`Generated ${model.generatedDateLabel}`, PAGE_W - MARGIN_R, doc.y + 20, {
    font: "F1",
    size: 7.8,
    color: C_MUTED,
    align: "right",
  });
  const countLine = `${model.totalRowCount} ${plural(model.totalRowCount, "receipt")} (${model.verifiedCount} verified)`;
  doc.text(countLine, PAGE_W - MARGIN_R, doc.y + 32, { font: "F2", size: 8.2, color: C_INK, align: "right" });
  if (model.activeFilters.length > 0) {
    doc.text(model.activeFilters.join(" | "), PAGE_W - MARGIN_R, doc.y + 43, {
      font: "F1",
      size: 7.1,
      color: C_FAINT,
      align: "right",
      maxWidth: 230,
    });
  }
  doc.y += 52;
  doc.line(MARGIN_L, doc.y, PAGE_W - MARGIN_R, doc.y, C_RULE, 0.7);
  doc.y += 11;

  // 2. Summary callout (humanized plain-language briefing)
  const wrappedParas = model.narrativeParagraphs.map((p) => wrapText(p, "F1", 8.3, CONTENT_W - 26));
  const totalLines = wrappedParas.reduce((acc, lines) => acc + lines.length, 0);
  const paraGaps = Math.max(0, wrappedParas.length - 1) * 4.5;
  const boxH = 24 + totalLines * 11.8 + paraGaps + 5;
  doc.rect(MARGIN_L, doc.y, CONTENT_W, boxH, C_PANEL, C_PANEL_BORDER, 0.5);
  doc.rect(MARGIN_L, doc.y, 2.5, boxH, C_TEAL);
  doc.text("SUMMARY", MARGIN_L + 13, doc.y + 14, { font: "F2", size: 7.2, color: C_TEAL });
  let ny = doc.y + 26.5;
  for (let p = 0; p < wrappedParas.length; p++) {
    for (const line of wrappedParas[p]!) {
      doc.text(line, MARGIN_L + 13, ny, { font: "F1", size: 8.3, color: C_INK });
      ny += 11.8;
    }
    ny += 4.5;
  }
  doc.y += boxH + 12;

  // 3. Verified Spending cards (aligned 2-column when exactly 2 currencies)
  if (model.verifiedByCurrency.length > 0) {
    doc.text("VERIFIED SPENDING", MARGIN_L, doc.y + 6, { font: "F2", size: 7.5, color: C_TEAL });
    doc.y += 13;

    if (model.verifiedByCurrency.length === 2) {
      const gap = 12;
      const cardW = (CONTENT_W - gap) / 2;
      const c0 = model.verifiedByCurrency[0]!;
      const c1 = model.verifiedByCurrency[1]!;
      const sharedMemo = c0.includedTaxAmount > 0 || c1.includedTaxAmount > 0;
      const sharedH = Math.max(
        accountingCardHeight(c0, sharedMemo),
        accountingCardHeight(c1, sharedMemo),
      );
      doc.ensureSpace(sharedH + 8);
      drawAccountingCard(doc, MARGIN_L, doc.y, cardW, c0, sharedH, sharedMemo);
      drawAccountingCard(doc, MARGIN_L + cardW + gap, doc.y, cardW, c1, sharedH, sharedMemo);
      doc.y += sharedH + 11;
    } else {
      for (const curSum of model.verifiedByCurrency) {
        const estH = accountingCardHeight(curSum);
        doc.ensureSpace(estH + 8);
        const h = drawAccountingCard(doc, MARGIN_L, doc.y, CONTENT_W, curSum, estH);
        doc.y += h + 10;
      }
      doc.y += 1;
    }
  }

  // 4. Excluded-receipts amber callout bar (exact non-alarmist breakdown, wrapped cleanly)
  if (model.unverifiedStatusSummary) {
    const amberLines = wrapText(model.unverifiedStatusSummary, "F1", 7.8, CONTENT_W - 22);
    const amberH = 10 + amberLines.length * 11.5;
    doc.ensureSpace(amberH + 10);
    doc.rect(MARGIN_L, doc.y, CONTENT_W, amberH, C_AMBER_BG, C_AMBER_BORDER, 0.55);
    doc.rect(MARGIN_L, doc.y, 2.5, amberH, C_AMBER_BORDER);
    let ay = doc.y + 13.5;
    for (const line of amberLines) {
      doc.text(line, MARGIN_L + 11, ay, { font: "F1", size: 7.8, color: C_AMBER_TEXT });
      ay += 11.5;
    }
    doc.y += amberH + 12;
  }

  // 5. Multi-currency Top Merchants + Ordering Channels + Audit Summary
  if (model.verifiedByCurrency.length > 0) {
    const gap = 22;
    const colW = (CONTENT_W - gap) / 2;
    const leftX = MARGIN_L;
    const rightX = MARGIN_L + colW + gap;
    const channels = model.platformBreakdown.slice(0, 6);

    if (model.verifiedByCurrency.length === 1) {
      const cur = model.verifiedByCurrency[0]!.currency;
      const merchants = model.topMerchantsByCurrency[cur] ?? [];
      const blockRows = Math.max(merchants.length, channels.length, 1);
      const blockH = 24 + blockRows * 13.5 + 4;
      doc.ensureSpace(blockH);
      const topY = doc.y;
      drawTopMerchantsColumn(doc, leftX, topY, colW, cur, merchants);
      drawChannelsColumn(doc, rightX, topY, colW, channels);
      doc.y = topY + blockH + 6;
    } else {
      for (let i = 0; i < model.verifiedByCurrency.length; i += 2) {
        const cLeft = model.verifiedByCurrency[i]!;
        const cRight = model.verifiedByCurrency[i + 1];
        const leftMerch = model.topMerchantsByCurrency[cLeft.currency] ?? [];
        const rightMerch = cRight ? (model.topMerchantsByCurrency[cRight.currency] ?? []) : [];
        const blockRows = Math.max(leftMerch.length, rightMerch.length, 1);
        const blockH = 24 + blockRows * 13.5 + 4;
        doc.ensureSpace(blockH);
        const topY = doc.y;
        drawTopMerchantsColumn(doc, leftX, topY, colW, cLeft.currency, leftMerch);
        if (cRight) {
          drawTopMerchantsColumn(doc, rightX, topY, colW, cRight.currency, rightMerch);
        }
        doc.y = topY + blockH + 5;
      }

      const auditRowsCount = buildAuditSummaryRows(model).length;
      const row2Count = Math.max(channels.length, auditRowsCount, 1);
      const row2H = 24 + row2Count * 13.5 + 4;
      doc.ensureSpace(row2H);
      const topY2 = doc.y;
      drawChannelsColumn(doc, leftX, topY2, colW, channels);
      drawAuditSummaryColumn(doc, rightX, topY2, colW, model);
      doc.y = topY2 + row2H + 6;
    }
  }

  // 6. Itemized Receipt Ledger (multi-page with repeating header and zebra rows)
  doc.ensureSpace(74);
  doc.text("ITEMIZED RECEIPT LEDGER", MARGIN_L, doc.y + 8, { font: "F2", size: 7.5, color: C_TEAL });
  doc.y += 15;
  drawLedgerHeader(doc, false);

  const rowH = 15.5;
  for (let rowIdx = 0; rowIdx < model.ledgerRows.length; rowIdx++) {
    const r = model.ledgerRows[rowIdx]!;
    doc.ensureSpace(rowH + 2, () => drawLedgerHeader(doc, true));
    if (rowIdx % 2 === 1) {
      doc.rect(MARGIN_L, doc.y, CONTENT_W, rowH, C_ZEBRA);
    }

    const merchant = formatReceiptMerchant(r);
    const isCanceledPending = Boolean(r.canceled_banner && r.status !== "verified");
    const statusMeta = isCanceledPending
      ? { label: "Canceled?", color: C_RED_TEXT }
      : (STATUS_LABELS[r.status] ?? { label: r.status, color: C_MUTED });
    const by = doc.y + 10.6;

    doc.text(formatShortDate(r.purchase_local_date), LEDGER_COLS.dateX, by, {
      font: "F1",
      size: 7.5,
      color: C_INK,
      maxWidth: LEDGER_COLS.dateW + 4,
    });

    const markers =
      `${r.edited_by_user && !merchant.isMissing ? "*" : ""}${duplicateIdSet.has(r.id) ? " \u2020" : ""}`;
    const merchantFont: FontId = merchant.isMissing ? "F3" : "F1";
    const markerWidth = markers ? measureText(markers, merchantFont, 7.7) : 0;
    const baseMerchant = truncateText(
      merchant.label,
      merchantFont,
      7.7,
      Math.max(20, LEDGER_COLS.merchantW - markerWidth),
    );
    doc.text(`${baseMerchant}${markers}`, LEDGER_COLS.merchantX, by, {
      font: merchantFont,
      size: 7.7,
      color: merchant.isMissing ? C_MUTED : C_INK,
    });

    doc.text(formatPlatformLabel(r.platform), LEDGER_COLS.channelX, by, {
      font: "F1",
      size: 7.2,
      color: C_MUTED,
      maxWidth: LEDGER_COLS.channelW,
    });
    const isPending = r.status === "pending" || r.status === "processing";
    const isFailedZero = r.status === "failed" && Number(r.total_amount || 0) === 0;
    const itemLabel =
      (isPending || isFailedZero) && !r.item_count
        ? "-"
        : typeof r.item_count === "number"
          ? String(r.item_count)
          : "-";
    doc.text(itemLabel, LEDGER_COLS.itemsRightX, by, {
      font: "F1",
      size: 7.5,
      color: C_MUTED,
      align: "right",
    });
    doc.text(statusMeta.label, LEDGER_COLS.statusX, by, {
      font: "F1",
      size: 7.2,
      color: statusMeta.color,
      maxWidth: LEDGER_COLS.statusW,
    });

    if (isPending) {
      doc.text("-", LEDGER_COLS.subtotalRightX, by, {
        font: "F1",
        size: 7.3,
        color: C_MUTED,
        align: "right",
      });
      doc.text("Pending", LEDGER_COLS.totalRightX, by, {
        font: "F3",
        size: 7.4,
        color: C_MUTED,
        align: "right",
      });
    } else if (isFailedZero) {
      doc.text("-", LEDGER_COLS.subtotalRightX, by, {
        font: "F1",
        size: 7.3,
        color: C_MUTED,
        align: "right",
      });
      doc.text("-", LEDGER_COLS.totalRightX, by, {
        font: "F1",
        size: 7.4,
        color: C_MUTED,
        align: "right",
      });
    } else {
      doc.text(formatMoney(r.currency, dispRound(r.currency, r.subtotal)), LEDGER_COLS.subtotalRightX, by, {
        font: "F1",
        size: 7.3,
        color: C_MUTED,
        align: "right",
      });
      doc.text(formatMoney(r.currency, dispRound(r.currency, r.total_amount)), LEDGER_COLS.totalRightX, by, {
        font: "F2",
        size: 7.6,
        color: C_INK,
        align: "right",
      });
    }

    doc.line(MARGIN_L, doc.y + rowH, PAGE_W - MARGIN_R, doc.y + rowH, C_RULE, 0.35);
    doc.y += rowH;
  }

  // 7. Per-currency ledger reconciliation blocks (each currency double-underlined independently)
  if (model.allRowsByCurrency.length > 0) {
    const blocks = model.allRowsByCurrency.map((all) => {
      const ver = model.verifiedByCurrency.find((c) => c.currency === all.currency);
      const unv = model.unverifiedByCurrency.find((c) => c.currency === all.currency);
      return { all, ver, unv, mixed: Boolean(ver && unv) };
    });
    const totalBlockH =
      10 + blocks.reduce((acc, b) => acc + (b.mixed ? 52 : 24), 0) + 6;
    doc.ensureSpace(totalBlockH);
    doc.y += 8;
    doc.line(MARGIN_L, doc.y, PAGE_W - MARGIN_R, doc.y, C_RULE_DARK, 0.65);

    for (let i = 0; i < blocks.length; i++) {
      const { all, ver, unv, mixed } = blocks[i]!;
      if (i > 0) doc.y += 8;

      if (mixed && ver && unv) {
        doc.y += 14;
        doc.text(
          `${all.currency} verified (${ver.receiptCount} ${plural(ver.receiptCount, "receipt")})`,
          MARGIN_L + 4,
          doc.y,
          { font: "F1", size: 7.8, color: C_MUTED },
        );
        doc.text(formatMoney(all.currency, dispRound(all.currency, ver.totalAmount)), LEDGER_COLS.totalRightX, doc.y, {
          font: "F1",
          size: 7.9,
          color: C_MUTED,
          align: "right",
        });

        doc.y += 13;
        doc.text(
          `${all.currency} unverified (${unv.count} ${plural(unv.count, "receipt")}, excluded above)`,
          MARGIN_L + 4,
          doc.y,
          { font: "F1", size: 7.8, color: C_MUTED },
        );
        doc.text(formatMoney(all.currency, dispRound(all.currency, unv.totalAmount)), LEDGER_COLS.totalRightX, doc.y, {
          font: "F1",
          size: 7.9,
          color: C_MUTED,
          align: "right",
        });

        doc.y += 7;
        doc.line(LEDGER_COLS.totalRightX - 130, doc.y, PAGE_W - MARGIN_R, doc.y, C_RULE_DARK, 0.5);
        doc.y += 11;
        doc.text(
          `${all.currency} ledger total (${all.count} ${plural(all.count, "receipt")})`,
          MARGIN_L + 4,
          doc.y,
          { font: "F2", size: 8.2, color: C_INK },
        );
        doc.text(formatMoney(all.currency, dispRound(all.currency, all.totalAmount)), LEDGER_COLS.totalRightX, doc.y, {
          font: "F2",
          size: 8.4,
          color: C_INK,
          align: "right",
        });
      } else {
        const bucketLabel = ver ? "verified " : unv ? "unverified " : "";
        doc.y += 16;
        doc.text(
          `${all.currency} ledger total (${all.count} ${bucketLabel}${plural(all.count, "receipt")})`,
          MARGIN_L + 4,
          doc.y,
          { font: "F2", size: 8.2, color: C_INK },
        );
        doc.text(formatMoney(all.currency, dispRound(all.currency, all.totalAmount)), LEDGER_COLS.totalRightX, doc.y, {
          font: "F2",
          size: 8.4,
          color: C_INK,
          align: "right",
        });
      }

      doc.line(LEDGER_COLS.totalRightX - 130, doc.y + 4.3, PAGE_W - MARGIN_R, doc.y + 4.3, C_RULE_DARK, 0.6);
      doc.line(LEDGER_COLS.totalRightX - 130, doc.y + 6.5, PAGE_W - MARGIN_R, doc.y + 6.5, C_RULE_DARK, 0.6);
      doc.y += 9;
    }
  }

  // 8. Compact Notes footnotes (emitted only when applicable)
  const footnoteLines: string[] = [];
  if (model.editedCount > 0) {
    footnoteLines.push("* Edited manually after scan.");
  }
  if (model.potentialDuplicateGroups.length > 0) {
    const sampleGroups = model.potentialDuplicateGroups
      .slice(0, 3)
      .map((g) => `${g.merchant}, ${formatShortDate(g.date)}, ${formatMoney(g.currency, g.totalAmount)} (${g.count}x)`)
      .join("; ");
    const extra =
      model.potentialDuplicateGroups.length > 3
        ? `; +${model.potentialDuplicateGroups.length - 3} more`
        : "";
    footnoteLines.push(
      `\u2020 Possible duplicate (same date, merchant, and total): ${sampleGroups}${extra}. Confirm separate charges.`,
    );
  }
  if (model.canceledBannerCount > 0) {
    footnoteLines.push(
      `Canceled order notice detected on ${model.canceledBannerCount} ${plural(model.canceledBannerCount, "receipt")}. Confirm before reimbursement.`,
    );
  }

  if (footnoteLines.length > 0) {
    const wrappedNotes = footnoteLines.flatMap((line) => wrapText(line, "F1", 7.3, CONTENT_W - 8));
    const notesH = 18 + wrappedNotes.length * 10.5;
    doc.ensureSpace(notesH);
    doc.y += 10;
    doc.text("NOTES", MARGIN_L + 4, doc.y + 4, { font: "F2", size: 6.9, color: C_MUTED });
    doc.y += 14;
    for (const line of wrappedNotes) {
      doc.text(line, MARGIN_L + 4, doc.y, { font: "F1", size: 7.3, color: C_MUTED });
      doc.y += 10.5;
    }
  }

  return doc.buildBytes(
    "AIRA Food Expense Statement  |  Original currencies kept separate (no FX conversion)",
    {
      title: `AIRA Food Expense Statement (${model.statementRef})`,
      author: "AIRA",
      subject: `${model.scopeLabel} | ${model.dateRangeLabel}`,
      creator: "AIRA Receipt Platform",
      creationDateIso: model.generatedDateIso,
    },
  );
}

export function triggerPdfDownload(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
