/**
 * Mask personal data in receipt OCR text before it is stored for review (P3.5 learning loop).
 * Keeps what a reviewer needs (merchant, item names, amounts, dates) and replaces what identifies a person.
 * Order matters: specific patterns (vehicle IDs, NPWP, emails, phones) run before generic long numbers.
 * Over-masking is the safe direction: a masked item name costs a little review context, a leaked name costs trust.
 */
type Mask = readonly [RegExp, string | ((match: string) => string)];

// "Bill to : Fulan Samaran" → label kept, name captured so its other appearances (signature lines) are masked too.
const NAME_LABEL_RE =
  /\b((?:bill\s+to|ship\s+to|deliver\s+to|kepada|customer|nama|name|penerima|dipesan\s+oleh|atas\s+nama|a\/n|kasir|cashier|admin|waiter|server|driver|pemesan|pengirim|sender|client|pelanggan|penumpang|passenger|rider|pasien|patient|dokter|doctor|guest|tamu|account\s+holder|pemilik)\s*[:.]\s*)([^\n:]{2,40}?)(?=\s{2,}|\s+(?:for|no\.?|tanggal|date)\b|\n|$)/gi;
// Signature blocks list people without labels ("Hormat Kami … Dummy … Fulan Samaran").
const SIGNATURE_MARKER_RE = /\b(?:hormat\s+kami|tanda\s+tangan|signature|ttd\.?)\b/i;
const LETTERS_ONLY_LINE_RE = /^[A-Za-z][A-Za-z .'-]{1,39}$/;

const MASKS: readonly Mask[] = [
  // Chassis / engine / plate numbers on workshop invoices (spaced or compact)
  [/\b(no\.?\s*(?:rangka|mesin|polisi|pol)|plat(?:\s+no\.?)?)\s*[:.]?\s*[A-Z0-9-]{4,}/gi, "$1 [VEHICLE_ID]"],
  [/\b[A-Z]{1,2}\s?\d{3,4}\s?[A-Z]{2,3}\b/g, "[VEHICLE_ID]"],
  // Passport numbers & social handles
  [/\b(passport(?:\s+no\.?)?|paspor)\s*[:.]?\s*[A-Z0-9]{6,12}/gi, "$1 [ID]"],
  [/[\w.+-]+@[\w-]+\.[\w.]+/g, "[EMAIL]"],
  [/(?<!\w)@[A-Za-z0-9_.]{3,30}\b/g, "[HANDLE]"],
  // Dotted Indonesian NPWP tax IDs (e.g. 01.234.567.8-012.000)
  [/\b\d{2}\.\d{3}\.\d{3}\.\d-\d{3}\.\d{3}\b/g, "[ID]"],
  // US/intl phones with parentheses (e.g. +1 (415) 555-0199) and ID phones (08..., +628..., 628..., any length)
  [/(?:\+?1[\s.-]?)?\(\d{3}\)[\s.-]*\d{3}[\s.-]*\d{4}\b/g, "[PHONE]"],
  [/(?:\+?62|\b0)8[\d\s-]{7,}\d/g, "[PHONE]"],
  // Indonesian ("Jl. ...") and English ("123 Main Street, CA 94102") street addresses
  [/\b((?:jl|jln|jalan)\.?\s+)[^\n]{3,80}/gi, "$1[ADDRESS]"],
  [/\b\d{1,5}\s+[A-Za-z][A-Za-z0-9.\s]{1,35}\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?)\b[^\n]{0,30}/gi, "[ADDRESS]"],
  // Card, account, order and invoice numbers: 8+ digits, optionally grouped with spaces or dashes
  [/\b\d[\d\s-]{6,}\d\b/g, (m) => (m.replace(/\D/g, "").length >= 8 ? "[ID]" : m)],
];

export const MASKED_TEXT_MAX = 2000;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function maskReceiptText(raw: string): string {
  let text = raw.replace(/\r\n?/g, "\n");

  const names = new Set<string>();
  text = text.replace(NAME_LABEL_RE, (_m, label: string, name: string) => {
    const trimmed = name.trim();
    if (trimmed.length >= 3) names.add(trimmed);
    return `${label}[NAME]`;
  });

  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!SIGNATURE_MARKER_RE.test(lines[i]!)) continue;
    for (let j = i + 1; j <= i + 3 && j < lines.length; j++) {
      if (LETTERS_ONLY_LINE_RE.test(lines[j]!.trim())) lines[j] = "[NAME]";
    }
  }
  text = lines.join("\n");

  // Every other appearance of a labelled name, and of its single words (signatures often split or merge names).
  for (const name of names) {
    for (const part of [name, ...name.split(/\s+/).filter((w) => w.length >= 4)]) {
      text = text.replace(new RegExp(`\\b${escapeRe(part)}\\b`, "gi"), "[NAME]");
    }
  }

  for (const [re, replacement] of MASKS) {
    text = typeof replacement === "string" ? text.replace(re, replacement) : text.replace(re, replacement);
  }
  return text.slice(0, MASKED_TEXT_MAX);
}
