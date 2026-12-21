import type { ReceiptExtraction } from "../ports";

export type SummaryLabelKind =
  | "subtotal"
  | "total"
  | "discount"
  | "delivery_fee"
  | "service_fee"
  | "tax"
  | "tip"
  | "tender"
  | "info";

/** Fast Levenshtein similarity in [0, 1] for short OCR-mangled receipt tokens. */
export function normalizedSimilarity(a: string, b: string): number {
  const s = a.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
  const t = b.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
  if (!s || !t) return 0;
  if (s === t) return 1;
  if (Math.abs(s.length - t.length) > Math.max(s.length, t.length) * 0.45) return 0;

  const prev = new Array<number>(t.length + 1);
  const curr = new Array<number>(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;

  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    const sc = s.charCodeAt(i - 1);
    for (let j = 1; j <= t.length; j++) {
      const cost = sc === t.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= t.length; j++) prev[j] = curr[j]!;
  }
  return 1 - prev[t.length]! / Math.max(s.length, t.length);
}

const SUMMARY_LABEL_BANK: ReadonlyArray<{ kind: SummaryLabelKind; phrases: readonly string[] }> = [
  {
    kind: "subtotal",
    phrases: [
      "subtotal",
      "sub total",
      "sub-total",
      "sudtotal",
      "subtota",
      "subtt",
      "ubtota",
      "gub total",
      "subtotal pesanan",
      "harga jual",
      "herga jual",
      "total pesanan",
      "total item",
      "ttl makanan",
      "ttl minuman",
      "total items",
      "items",
      "counter take out",
    ],
  },
  {
    kind: "info",
    phrases: ["net sales", "taxable", "suggested tips", "total includes"],
  },
  {
    kind: "total",
    phrases: [
      "total",
      "totae",
      "tota",
      "otal",
      "tl",
      "grand total",
      "grand jumlah",
      "total keseluruhan",
      "balance due",
      "amount due",
      "amt due",
      "total due",
      "order balance due",
      "net total",
      "check total",
      "takeout total",
      "takeout total incl gst",
      "total rounded",
      "total bayar",
      "total pembayaran",
      "total tagihan",
      "total harga",
      "total paid",
      "amount paid",
      "total belanja",
      "jumlah akhir",
      "jumlah bayar",
      "tota petbayary",
      "total (termasuk pajak)",
    ],
  },
  {
    kind: "discount",
    phrases: [
      "discount",
      "diskon",
      "oiskon",
      "piscoun",
      "scount",
      "coupon",
      "coupon discount",
      "open discount",
      "total diskon",
      "total discount",
      "voucher diskon",
      "promo",
      "anda hemat",
      "kenangan points",
      "koin shopee",
      "kota hemat",
      "savings",
    ],
  },
  {
    kind: "delivery_fee",
    phrases: [
      "delivery fee",
      "ongkos kirim",
      "ongkir",
      "biaya pengiriman",
      "biaya pengantaran",
      "biaya penanganan dan pengiriman",
      "shipping fee",
    ],
  },
  {
    kind: "service_fee",
    phrases: [
      "service fee",
      "service charge",
      "service chg",
      "surcharge",
      "svc chg",
      "svc",
      "sc",
      "service",
      "servis",
      "biaya layanan",
      "biaya pemesanan",
      "biaya kemasan",
      "biaya parkir",
      "biaya penanganan",
      "platform fee",
      "app fee",
      "order fee",
      "packaging fee",
      "packaging charge",
      "restaurant packaging charge",
      "biaya bungkus",
      "pembulatan",
      "rounding",
    ],
  },
  {
    kind: "tax",
    phrases: [
      "pajak",
      "p rest",
      "pb1",
      "pbi",
      "ppn",
      "tax",
      "taxes",
      "sales tax",
      "total tax",
      "vat",
      "gst",
      "sst",
      "hst",
      "dpp",
      "termasuk pajak",
    ],
  },
  {
    kind: "tip",
    phrases: ["tip", "tips", "total tips", "gratuity"],
  },
  {
    kind: "tender",
    phrases: [
      "kembali",
      "kemball",
      "kembalian",
      "kemba",
      "change",
      "change due",
      "bayar",
      "bayar cash",
      "cash tender",
      "cash tendered",
      "tendered",
      "cash payment",
      "total payments",
      "tunai",
      "cash",
      "debit kredit edc",
      "cc bri",
      "cc bca",
      "cc mandiri",
      "cc bni",
      "gopay",
      "gopaylater",
      "gobiz",
      "6obiz",
      "hobiz",
      "ovo",
      "dana",
      "qris",
      "all qr",
      "shopeepay",
      "credit card",
      "credit sales",
      "debit",
      "visa",
      "mastercard",
      "apple pay",
      "metode pembayaran",
    ],
  },
];

/** Normalize common thermal-print OCR confusable glyphs (0->o, 1->l, 8->b, 5->s). */
export function normalizeOcrConfusables(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/0/g, "o")
    .replace(/1/g, "l")
    .replace(/8/g, "b")
    .replace(/5/g, "s")
    .replace(/\s+/g, " ")
    .trim();
}

const METADATA_LABEL_KEYS = [
  "kasir",
  "cashier",
  "server",
  "waiter",
  "operator",
  "member",
  "pelanggan",
  "customer",
  "table",
  "meja",
  "struk",
  "nota",
  "pass",
  "password",
  "wifi",
  "npwp",
  "telp",
  "phone",
] as const;

const METADATA_EXCLUDED_LABELS = new Set([
  "order",
  "subtotal",
  "total",
  "discount",
  "diskon",
  "tax",
  "pajak",
  "items",
  "item",
  "merchant",
  "nama toko",
]);

/** Detect OCR-mangled colon/semicolon metadata prefixes such as "Kastr: Calwahning Aini". */
export function isFuzzyMetadataLabel(line: string): boolean {
  const m = /^[^a-zA-Z0-9]{0,3}([a-zA-Z0-9]{4,14})\s*[:;]/.exec(line.trim());
  if (!m) return false;
  const rawToken = m[1]!.toLowerCase();
  const confToken = normalizeOcrConfusables(rawToken);
  if (METADATA_EXCLUDED_LABELS.has(rawToken) || METADATA_EXCLUDED_LABELS.has(confToken)) return false;
  for (const key of METADATA_LABEL_KEYS) {
    const sim = Math.max(normalizedSimilarity(rawToken, key), normalizedSimilarity(confToken, key));
    if (sim >= 0.75) return true;
  }
  return false;
}

/** Classify an OCR label against the Indonesian+English accounting label bank (exact, confusable, or fuzzy). */
export function classifySummaryLabel(rawLabel: string): SummaryLabelKind | null {
  const norm = rawLabel
    .toLowerCase()
    .replace(/[:;=*.,()[\]|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm || norm.length < 2 || norm.length > 42) return null;
  const confNorm = normalizeOcrConfusables(norm);

  for (const entry of SUMMARY_LABEL_BANK) {
    if (entry.phrases.includes(norm) || (confNorm && entry.phrases.includes(confNorm))) return entry.kind;
  }
  if (norm.length < 4) return null;

  let bestKind: SummaryLabelKind | null = null;
  let bestScore = 0;
  let bestPhrase = "";
  for (const entry of SUMMARY_LABEL_BANK) {
    for (const phrase of entry.phrases) {
      if (phrase.length < 4) continue;
      const sim = Math.max(
        normalizedSimilarity(norm, phrase),
        confNorm ? normalizedSimilarity(confNorm, phrase) : 0,
      );
      if (sim > bestScore) {
        bestScore = sim;
        bestKind = entry.kind;
        bestPhrase = phrase;
      }
    }
  }
  if (bestScore >= 0.78) return bestKind;
  if (
    bestKind &&
    (bestKind === "subtotal" || bestKind === "total") &&
    bestPhrase.length >= 7 &&
    bestScore >= 0.76 &&
    norm.slice(0, 3) === bestPhrase.slice(0, 3)
  ) {
    return bestKind;
  }
  return null;
}

export const KNOWN_INDONESIAN_MERCHANTS: ReadonlyArray<{
  canonical: string;
  aliases: readonly string[];
  regex?: RegExp;
}> = [
  { canonical: "Kenangan Signature SMB", aliases: ["kenangan signature smb"], regex: /\b(kenangan\s+signature(?:\s+[a-z0-9]+)?)\b/i },
  { canonical: "Kopi Kenangan", aliases: ["kopi kenangan", "kopi ketiangar", "kenangan mantan", "kenongan", "ke nangan", "kenangan"], regex: /\b(?:kopi\s+ken[ao]ngan|kopi\s+ketiangar|ken[ao]ngan\s+mantan|kenongan|ke\s+nangan|kenangan)\b/i },
  { canonical: "Fore Coffee", aliases: ["fore coffee", "fure corfe", "pt fore kopi indonesia", "fore kopi"], regex: /\b(fore\s+coffee|fure\s+cor\s*fe|pt\s+fore\s+kopi\s+indonesia)\b/i },
  { canonical: "McDonald's", aliases: ["mcdonalds", "mcdonald's", "mcd", "mcdelivery", "gerbang alaf", "golden arches"], regex: /\b(?:mcdonald['’]?s|mc\s*dona\s*[l1I]d['’]?s?|gerbang\s+alaf(?:\s+restaurants)?)\b/i },
  { canonical: "Burger King", aliases: ["burger king", "bk delivery", "bk indonesia"], regex: /\b(burger\s+king|bk\s+delivery)\b/i },
  { canonical: "Domino's Pizza", aliases: ["dominos pizza", "domino's pizza"], regex: /\b(domino['’]?s\s+pizza[^\n,]*)\b/i },
  { canonical: "Pizza Hut", aliases: ["pizza hut", "phd"], regex: /\b(pizza\s+hut(?:\s+delivery)?)\b/i },
  { canonical: "Mie Gacoan", aliases: ["mie gacoan", "gacoan"], regex: /\b(mie\s+gacoan(?:\s+[a-z]+)?)\b/i },
  { canonical: "HokBen", aliases: ["hokben", "hoka hoka bento", "hhb"], regex: /\b(hokben|hoka[\s-]*hoka\s*bento|hhb\s+\d+\s+[a-z\s]+)\b/i },
  { canonical: "Richeese Factory", aliases: ["richeese factory", "ritees richeese factory"], regex: /\b(richeese\s+factory(?:\s*[-–]\s*[a-z\s]+)?)\b/i },
  { canonical: "Geprek Bensu", aliases: ["geprek bensu"], regex: /\b(geprek\s+bensu(?:\s+[a-z\s]+)?)\b/i },
  { canonical: "Bebek Carok", aliases: ["bebek carok"], regex: /\b(bebek\s+carok(?:\s+[a-z\s]+)?)\b/i },
  { canonical: "Bebek Surga", aliases: ["bebek surga", "bebek surga - mks tanjung"], regex: /\b(bebek\s+surga(?:\s*[-–]\s*[a-z\s]+)?)\b/i },
  { canonical: "Bebek Kaleyo", aliases: ["bebek kaleyo"], regex: /\b(bebek\s+kaleyo(?:\s+[a-z\s]+)?)\b/i },
  { canonical: "Ayam Gepuk Pak Gembus", aliases: ["ayam gepuk pak gembus", "pak gembus"], regex: /\b(ayam\s+gepuk\s+pak\s+gembus|pak\s+gembus)\b/i },
  { canonical: "Starbucks", aliases: ["starbucks", "starbucks coffee", "starbucks.co.id", "pendbackfstarbucks"], regex: /\bstarbucks\b/i },
  { canonical: "Solaria", aliases: ["solaria", "olaria"], regex: /\b(solaria|olaria)\b/i },
  { canonical: "Marugame Udon", aliases: ["marugame udon"], regex: /\b(marugame\s+udon)\b/i },
  { canonical: "Shihlin", aliases: ["shihlin"], regex: /\b(shihlin)\b/i },
  { canonical: "J.CO Donuts & Coffee", aliases: ["jco", "j.co", "jcodonuts", "j.co donuts"], regex: /\b(j\.?co\b|jcodonuts\.com)\b/i },
  { canonical: "Indomaret", aliases: ["indomaret", "indomaret.co.id"], regex: /\b(indomaret|indomaret\.co\.id)\b/i },
  { canonical: "Alfamart", aliases: ["alfamart", "alfagift", "alfamidi"], regex: /\b(alfamart|alfagift|alfamidi)\b/i },
  { canonical: "FamilyMart", aliases: ["familymart", "family mart"], regex: /\b(family\s*mart(?:\s+[a-z\s]+)?)\b/i },
  { canonical: "Lawson", aliases: ["lawson"], regex: /\blawson\b/i },
  { canonical: "Point Coffee", aliases: ["point coffee"], regex: /\b(point\s+coffee(?:\s*[-–]\s*[a-z0-9\s]+)?)\b/i },
  { canonical: "Kopi Janji Jiwa", aliases: ["janji jiwa", "kopi janji jiwa", "jiwa toast"], regex: /\b(janji\s+jiwa|jiwa\s+toast)\b/i },
  { canonical: "Kopi Tuku", aliases: ["kopi tuku", "toko kopi tuku"], regex: /\b(kopi\s+tuku|toko\s+kopi\s+tuku)\b/i },
  { canonical: "Kopi Nako", aliases: ["kopi nako"], regex: /\bkopi\s+nako\b/i },
  { canonical: "Kopi Soe", aliases: ["kopi soe"], regex: /\bkopi\s+soe\b/i },
  { canonical: "Belikopi", aliases: ["belikopi"], regex: /\b(belikopi[,\s]+[a-z]+)\b/i },
  { canonical: "Warung Hagia", aliases: ["warung hagia"], regex: /\bwarung\s+hagia\b/i },
  { canonical: "CFC", aliases: ["cfc", "california fried chicken"], regex: /\b(cfc\s*[-–]\s*[a-z0-9\s]+|\bcfc\b)\b/i },
  { canonical: "KFC", aliases: ["kfc", "kentucky fried chicken"], regex: /\bkfc\b/i },
  { canonical: "A&W", aliases: ["a&w", "aw restaurant"], regex: /\ba\s*&\s*w\b/i },
  { canonical: "Wendy's", aliases: ["wendys", "wendy's"], regex: /\bwendy['’]?s\b/i },
  { canonical: "Bakmi GM", aliases: ["bakmi gm"], regex: /\bbakmi\s+gm\b/i },
  { canonical: "Es Teler 77", aliases: ["es teler 77"], regex: /\bes\s+teler\s+77\b/i },
  { canonical: "Sederhana", aliases: ["rm sederhana", "masakan padang sederhana"], regex: /\b(?:rm\.?\s+(?:padang\s+)?|(?:rumah\s+makan|masakan)\s+padang\s+|padang\s+)sederhana\b/i },
  { canonical: "Pagi Sore", aliases: ["pagi sore", "rm pagi sore"], regex: /\bpagi\s+sore\b/i },
  { canonical: "Bopet Sutan Mudo", aliases: ["bopet sutan mudo"], regex: /\b(bopet\s+sutan\s+mudo(?:\s*[-–]\s*[a-z\s]+)?)\b/i },
  { canonical: "RM Padang", aliases: ["rm padang", "warung padang"], regex: /\b(rm\.?\s+padang\s+[a-z\s]+)\b/i },
  { canonical: "Pisang Goreng Tanduk", aliases: ["pisang goreng tanduk"], regex: /\b(pisang\s+goreng\s+tanduk(?:\s+[a-z]+)?)\b/i },
  { canonical: "Chatime", aliases: ["chatime"], regex: /\bchatime\b/i },
  { canonical: "Mixue", aliases: ["mixue"], regex: /\bmixue\b/i },
  { canonical: "KOI The", aliases: ["koi the", "koi"], regex: /\bkoi\s+th[eé]\b/i },
  { canonical: "Haus!", aliases: ["haus"], regex: /\bhaus[!]\b/i },
  { canonical: "Yoshinoya", aliases: ["yoshinoya"], regex: /\byoshinoya\b/i },
  { canonical: "Pepper Lunch", aliases: ["pepper lunch"], regex: /\bpepper\s+lunch\b/i },
  { canonical: "Sushi Tei", aliases: ["sushi tei"], regex: /\bsushi\s+tei\b/i },
  { canonical: "Genki Sushi", aliases: ["genki sushi"], regex: /\bgenki\s+sushi\b/i },
  { canonical: "Ichiban Sushi", aliases: ["ichiban sushi"], regex: /\bichiban\s+sushi\b/i },
  { canonical: "RamenYA!", aliases: ["ramenya"], regex: /\bramenya\b/i },
  { canonical: "BreadTalk", aliases: ["breadtalk", "mako"], regex: /\b(?:breadtalk|mako\s+cake)\b/i },
  { canonical: "Tous Les Jours", aliases: ["tous les jours", "tlj"], regex: /\b(?:tous\s+les\s+jours|\btlj\b)\b/i },
  { canonical: "Holland Bakery", aliases: ["holland bakery"], regex: /\bholland\s+bakery\b/i },
  { canonical: "Roti'O", aliases: ["roti'o", "rotio"], regex: /\broti['’]?o\b/i },
  { canonical: "Dunkin'", aliases: ["dunkin", "dunkin donuts"], regex: /\bdunkin['’]?\b/i },
  { canonical: "Macehat Coffee", aliases: ["macehat coffee", "macehat"], regex: /\bmacehat(?:\s+coffee)?\b/i },
  { canonical: "Kafe Batan Waru", aliases: ["kafe batan waru"], regex: /\bbatan\s+waru\b/i },
  { canonical: "Ya Udah Bistro", aliases: ["ya udah bistro"], regex: /\bya\s+udah\s+bistro\b/i },
  { canonical: "Circle Cafe", aliases: ["circle cafe"], regex: /\bcircle\s+cafe\b/i },
  { canonical: "Naughty Nuri's", aliases: ["naughty nuris", "naughty nuri's"], regex: /\bnaughty\s+nuri['’]?s\b/i },
  { canonical: "Warteg Kharisma Bahari", aliases: ["warteg kharisma bahari", "wkb"], regex: /\bwarteg\s+kharisma\b/i },
  { canonical: "Sate Khas Senayan", aliases: ["sate khas senayan"], regex: /\bsate\s+khas\s+senayan\b/i },
  { canonical: "Warung Tekko", aliases: ["warung tekko"], regex: /\bwarung\s+tekko\b/i },
  { canonical: "Ayam Goreng Suharti", aliases: ["ayam goreng suharti"], regex: /\bsuharti\b/i },
  { canonical: "Wingstop", aliases: ["wingstop"], regex: /\bwingstop\b/i },
  { canonical: "Raa Cha", aliases: ["raa cha"], regex: /\braa\s*cha\b/i },
  { canonical: "Gokana", aliases: ["gokana"], regex: /\bgokana\b/i },
  { canonical: "Ta Wan", aliases: ["ta wan"], regex: /\bta\s+wan\b/i },
  { canonical: "Imperial Kitchen", aliases: ["imperial kitchen"], regex: /\bimperial\s+kitchen\b/i },
  { canonical: "Five Guys", aliases: ["five guys"], regex: /\bfive\s+guys\b/i },
  { canonical: "Shake Shack", aliases: ["shake shack"], regex: /\bshake\s+shack\b/i },
  { canonical: "In-N-Out Burger", aliases: ["in-n-out", "in-n-out burger"], regex: /\bin-?n-?out(?:\s+burger)?\b/i },
  { canonical: "Carl's Jr", aliases: ["carls jr", "carl's jr"], regex: /\bcarl['’]?s\s+jr\.?\b/i },
  { canonical: "Panda Express", aliases: ["panda express"], regex: /\bpanda\s+express\b/i },
  { canonical: "Nando's", aliases: ["nandos", "nando's", "nando's chickenland"], regex: /\bnando['’]?s(?:\s+chickenland)?\b/i },
  { canonical: "Secret Recipe", aliases: ["secret recipe"], regex: /\bsecret\s+recipe\b/i },
  { canonical: "OldTown White Coffee", aliases: ["oldtown", "old town white coffee"], regex: /\bold\s*town(?:\s+white\s+coffee)?\b/i },
  { canonical: "Subway", aliases: ["subway"], regex: /\bsubway\b/i },
  { canonical: "Yakiniku Like", aliases: ["yakiniku like"], regex: /\byakinik[ul]\s+[il]?ike\b/i },
  { canonical: "Penang Bistro", aliases: ["penang bistro"], regex: /\bpenang\s*[b3g]istro\b/i },
  { canonical: "Djournal Coffee", aliases: ["djournal", "djournal coffee"], regex: /\bdjournal(?:\s+coffee)?\b/i },
  { canonical: "Olive Garden", aliases: ["olive garden"], regex: /\bolive\s+garden\b/i },
  { canonical: "Little Contrast", aliases: ["little contrast"], regex: /\blittle\s+contrast\b/i },
  { canonical: "Dapur Cianjur", aliases: ["dapur cianjur"], regex: /\bdapur\s+cianjur\b/i },
  { canonical: "Susu Susi", aliases: ["susu susi"], regex: /\bsusu\s+sus[it]\b/i },
  { canonical: "The Pancake.Co", aliases: ["the pancake co", "pancake co"], regex: /\bthe\s+pancake\.?\s*co\b/i },
];

/** Match an exact or OCR-typo Indonesian/global F&B merchant name from a line or full text. */
export function matchKnownIndonesianMerchant(lineOrName: string, allowFuzzy = true): string | null {
  const cleaned = lineOrName.trim();
  if (!cleaned) return null;

  for (const m of KNOWN_INDONESIAN_MERCHANTS) {
    if (m.regex && m.regex.test(cleaned)) {
      const hit = m.regex.exec(cleaned);
      // Preserve branch qualifier when regex captured a multi-word branch name (e.g. "Kenangan Signature SMB")
      if (hit && hit[1] && hit[1].length > m.canonical.length && m.canonical !== "Kopi Kenangan" && m.canonical !== "HokBen") {
        return hit[1].replace(/\s{2,}/g, " ").trim();
      }
      return m.canonical;
    }
  }

  if (!allowFuzzy || cleaned.length < 5 || cleaned.length > 42) return null;
  const low = cleaned.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  let best: string | null = null;
  let bestSim = 0;
  for (const m of KNOWN_INDONESIAN_MERCHANTS) {
    for (const alias of m.aliases) {
      if (alias.length < 5) continue;
      const sim = normalizedSimilarity(low, alias);
      if (sim > bestSim) {
        bestSim = sim;
        best = m.canonical;
      }
    }
  }
  return bestSim >= 0.82 ? best : null;
}

function normalizeMerchantQuery(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Expand an exact known merchant name or alias into SQL LIKE patterns so queries
 * like "Fore Coffee" also match legal entity names like "PT FORE KOPI INDONESIA".
 * Branch-specific queries (e.g. "Burger King Senayan") are intentionally NOT widened.
 */
export function getMerchantSearchPatterns(query: string): string[] {
  const normQuery = normalizeMerchantQuery(query);
  if (!normQuery) return [];

  const patterns = new Set<string>([normQuery]);
  for (const m of KNOWN_INDONESIAN_MERCHANTS) {
    const normCanonical = normalizeMerchantQuery(m.canonical);
    const normAliases = m.aliases.map(normalizeMerchantQuery).filter(Boolean);
    if (normCanonical === normQuery || normAliases.includes(normQuery)) {
      if (normCanonical) patterns.add(normCanonical);
      for (const alias of normAliases) {
        if (alias.length >= 5) patterns.add(alias);
      }
    }
  }
  return [...patterns].map((p) => `%${p}%`);
}

const INDONESIAN_GEO_AND_BOILERPLATE_RE =
  /\b(?:jakarta(?:\s+(?:pusat|selatan|barat|timur|utara))?|bandung|surabaya|makassar|medan|palu|bogor|depok|bekasi|tangerang|cilegon|bandar\s+lampun[gs]?|lampung|denpasar|kuta|ubud|seminyak|sanur|malang|yogyakarta|yogya|jogja|semarang|padang|aceh|banda\s+aceh|pekanbaru|palembang|balikpapan|samarinda|batam|solo|surakarta|manado|sulawesi|kalimantan|sumatera|jawa\s+(?:barat|tengah|timur)|bali|gianyar|badung|sleman|indonesia|kec\.?|kab\.?|kel\.?|rt\s*\d+|rw\s*\d+|j[l1]\.|jalan|blvd|powered\s+by\s+(?:pawoon|moka|esb|qasir|majoo|olsera|loyverse|iseller)|pemerintah\s+kabupaten|pemkot|no\.?\s*meja|syarat\s+dan\s+ketentuan|connect\s+with\s+us|terima\s*kasih|selamat\s+datang|lunas|npwp|whatsapp|layanan\s+konsumen|app\s*store|google\s*play|closed\s+[a-z]{3,9}\s+\d)\b/i;

const GEO_ONLY_CITY_SET = new Set([
  "jakarta",
  "bandung",
  "surabaya",
  "makassar",
  "medan",
  "palu",
  "bogor",
  "depok",
  "bekasi",
  "tangerang",
  "cilegon",
  "lampung",
  "denpasar",
  "kuta",
  "ubud",
  "seminyak",
  "sanur",
  "malang",
  "yogyakarta",
  "semarang",
  "padang",
  "aceh",
  "gianyar",
  "indonesia",
]);

const DISH_HEAD_WORD_RE =
  /\b(?:nasi|nasgor|sate|soto|bakwan|ayam|bebek|mie|bakmi|bakso|baso|rendang|ikan|udang|kepiting|sambal|tahu|tempe|kerupuk|martabak|pempek|seblak|pisang|risol|cireng|burger|pizza|fries|salad|soup|latte|kopi|coffee|tea|teh|kikil|paru|terong)\b/i;

/** Returns true when a line is Indonesian city/address/POS boilerplate rather than a food dish. */
export function isNonFoodGeoOrBoilerplate(line: string): boolean {
  const stripped = line
    .toLowerCase()
    .replace(/[^a-z0-9\s.,/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return true;
  if (GEO_ONLY_CITY_SET.has(stripped.replace(/[.,]+$/, ""))) return true;
  if (DISH_HEAD_WORD_RE.test(stripped) && !/\b(?:jl\.|jalan|alamat|kota|kab\.?|kec\.?|kel\.?|powered\s+by|pemerintah|syarat\s+dan\s+ketentuan|terima\s*kasih)\b/i.test(stripped)) {
    return false;
  }
  if (INDONESIAN_GEO_AND_BOILERPLATE_RE.test(stripped)) return true;
  return false;
}

const SHORTHAND_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bnasi\s*gor(?:eng)?\b|\bnsg\b|\bnasgor\b/gi, "nasi goreng"],
  [/\bsfd\b/gi, "seafood"],
  [/\btlr\b/gi, "telur"],
  [/\baym\b/gi, "ayam"],
  [/\bgprk\b/gi, "geprek"],
  [/\bgrg\b/gi, "goreng"],
  [/\bsbl\b/gi, "sambal"],
  [/\bati\s*\/\s*ampla\b|\bampla\b/gi, "hati ampela"],
  [/\bjahu\s+bakso\b/gi, "tahu bakso"],
  [/\bteoccino\b|\bcpucino\b/gi, "cappuccino"],
  [/\bagua\b/gi, "aqua"],
  [/\b(?:paket[a-z0-9]+|pkt)\b/gi, "paket combo"],
  [/\bmcckn\b/gi, "fried chicken"],
  [/\bkhl\s*3\s*in\s*1\b/gi, "combo fried chicken"],
  [/\bns\s+bistik\b/gi, "nasi bistik"],
  [/\bneese\s+tart\b/gi, "cheese tart"],
];

/** Expand Indonesian POS culinary abbreviations purely for canonical/tag lookup (never modifies raw_name). */
export function expandIndonesianFoodShorthand(rawName: string): string {
  let out = rawName;
  for (const [pattern, replacement] of SHORTHAND_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\s+/g, " ").trim();
}

const EXPLICIT_FOREIGN_CURRENCY_RE = /(?:\b(?:USD|CAD|SGD|EUR|GBP|AUD|MYR|CHF|INR)\b|\bRM\.?\s*\d|C\$|S\$|€|£|\$\s*\d)/;
const INDONESIAN_CONTENT_RE =
  /\b(?:nasi|nasgor|ayam|bebek|mie|bakmi|bakso|baso|soto|sate|rendang|padang|risol|cireng|bakwan|pisang|ropang|kopi|teh|es\s+kopi|gula\s+aren|sambal|tahu|tempe|kerupuk|goreng|rebus|kuah|paha|dada|kikil|paru|terong|kepiting|ikan|udang|bawal|cumi|pb[1il]|ppn|pajak|diskon|kembali|tunai|gopay|qris|gobiz|shopeepay|ovo|dana|gofood|grabfood|shopeefood|harga|jumlah|pembayaran|rupiah|pakai|hemat|paket|pcs|biji|porsi|makanan|minuman|jakarta|bandung|surabaya|bali|kuta|ubud|medan|makassar|palu|bogor|malang|yogya|padang|indomaret|alfamart)\b/i;

/**
 * Infer IDR for cropped Indonesian receipts (e.g. CORD-v2) that omit "Rp"/"IDR"
 * when amounts are clearly Rupiah thousands and no explicit foreign currency symbol appears.
 */
export function inferIndonesianCurrency(
  detectedCurrency: string,
  ext: Pick<ReceiptExtraction, "merchant_name" | "total_amount" | "subtotal" | "items">,
  rawText: string,
): string {
  if (detectedCurrency !== "USD") return detectedCurrency;
  if (EXPLICIT_FOREIGN_CURRENCY_RE.test(rawText)) return detectedCurrency;

  const amounts = ext.items.map((i) => i.line_total).filter((n) => n > 0).sort((a, b) => a - b);
  const medianAmt = amounts.length > 0 ? amounts[Math.floor(amounts.length / 2)]! : ext.total_amount;
  const allIntegers = amounts.every((n) => Math.abs(n - Math.round(n)) < 1e-6) && Math.abs(ext.total_amount - Math.round(ext.total_amount)) < 1e-6;
  const roundRupiah = (ext.total_amount >= 5_000 && ext.total_amount % 100 === 0) || (medianAmt >= 3_000 && medianAmt % 500 === 0);
  const highValueIdr = ext.total_amount >= 10_000 && medianAmt >= 1_000;
  const hasIdHint = INDONESIAN_CONTENT_RE.test(rawText) || Boolean(matchKnownIndonesianMerchant(ext.merchant_name));

  if (allIntegers && (roundRupiah || highValueIdr || (hasIdHint && ext.total_amount >= 1_000))) {
    return "IDR";
  }
  return detectedCurrency;
}

function isTokenGibberish(token: string): boolean {
  const letters = token.replace(/[^a-zA-Z]/g, "");
  if (letters.length === 0) return false;
  if (letters.length <= 2) return true;
  const vowels = (letters.match(/[aeiouAEIOU]/g) ?? []).length;
  if (letters.length >= 4 && vowels === 0) return true;
  return false;
}

const PLATFORM_BRAND_ONLY_RE =
  /^(?:grab(?:\s*food)?|go\s*jek|go\s*food|shopee(?:\s*food|\s*pay)?|uber(?:\s*eats)?|door\s*dash|deliveroo|food\s*panda|gopay|ovo|dana|qris|linkaja|visa|mastercard)$/i;

const SUSPICIOUS_MERCHANT_HEADER_RE =
  /^(?:deliver\s+to|ship\s+to|bill\s+to|delivery\s+address|delivered\s+to|order\s+cancel(?:l?ed)?|cancel(?:l?ed)?\s+order|pesanan\s+(?:telah\s+)?dibatalkan|transaksi\s+(?:telah\s+)?(?:dibatalkan|gagal)|pembayaran\s+(?:gagal|dibatalkan)|payment\s+(?:failed|cancel(?:l?ed)?)|rincian\s+(?:pesanan|pesananmu|transaksi|pembayaran)|detail\s+(?:pesanan|pengantaran|pembayaran|tagihan)|informasi\s+pembayaran|metode\s+pembayaran|selamat\s+menikmati|jenis\s+kendaraan|diterbitkan\s+(?:oleh|untuk)|pesanan\s+id|pesanan\s+dari|lokasi\s+pengantaran|profil\b|ordered\s+from|order\s+from|voucher\s+deals|tukarkan|beli\s+lagi|pickup|dine[\s_-]*in|take[\s_-]*out|take\s+away)\b/i;

function isLogoGibberishToken(trimmed: string): boolean {
  if (/\s/.test(trimmed) || trimmed.length < 3 || trimmed.length > 6) return false;
  if (/[a-z][A-Z]/.test(trimmed) && /\d/.test(trimmed)) return true;
  if (/^[a-z][A-Z]{2,}/.test(trimmed)) return true;
  if (/^[a-zA-Z]{2,4}\d$/.test(trimmed) && /[A-Z]/.test(trimmed) && /[a-z]/.test(trimmed)) return true;
  return false;
}

const ORDER_ID_MERCHANT_RE = /^order\s*#?\s*[a-z0-9-]{4,}$/i;
const ID_STREET_ADDRESS_RE = /\b(?:j[l1]\.\s*[a-z]|jalan\s+[a-z])/i;
const GLOBAL_STREET_ADDRESS_RE =
  /^\d{1,5}\s+[a-z][a-z0-9\s.'-]{1,40}\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?|way|highway|hwy|parkway|pkwy)\b/i;
const POS_TABLE_METADATA_RE = /\b(?:table|meja|tbl)\s*#?\d+\b|#party\s*\d+|\bcheck\s*#?\d+\b/i;
const PHONE_NUMBER_RE =
  /\(\+?\d{1,3}\)\s*\d|\+62[-\s]?\d{6,}|\(\d{3}\)\s*\d{3}[-\s]\d{4}|\b08\d{2}[-\s]?\d{3,4}[-\s]?\d{3,4}\b/;
const MOBILE_CARRIER_BAR_RE =
  /^\.?\s*(?:XL|Telkomsel|Indosat|IM3|Smartfren|LTE|4G|5G)\b|\b\d{1,2}[:.]\d{2}\b.*\b\d{1,3}%/;

/** Return true if a candidate merchant string is empty, placeholder, UI chrome, address, phone, table, or summary label. */
export function isSuspiciousMerchantName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown merchant") return true;
  if (matchKnownIndonesianMerchant(trimmed)) return false;
  if (PLATFORM_BRAND_ONLY_RE.test(trimmed)) return true;
  if (isLogoGibberishToken(trimmed)) return true;
  if (SUSPICIOUS_MERCHANT_HEADER_RE.test(trimmed)) return true;
  if (ORDER_ID_MERCHANT_RE.test(trimmed)) return true;
  if (ID_STREET_ADDRESS_RE.test(trimmed)) return true;
  if (GLOBAL_STREET_ADDRESS_RE.test(trimmed)) return true;
  if (POS_TABLE_METADATA_RE.test(trimmed)) return true;
  if (PHONE_NUMBER_RE.test(trimmed)) return true;
  if (MOBILE_CARRIER_BAR_RE.test(trimmed)) return true;
  const withoutTrailingNum = trimmed.replace(/\s+\d[\d.,]*$/, "").trim();
  if (withoutTrailingNum.length >= 2 && classifySummaryLabel(withoutTrailingNum) !== null) return true;
  return false;
}

function isMerchantNoiseOrPriceLine(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length < 2) return true;
  if (matchKnownIndonesianMerchant(trimmed)) return false;
  if (isSuspiciousMerchantName(trimmed)) return true;
  if (/^\d+\s+[a-z].+\d{2}[.,]\d{3}$/i.test(trimmed)) return true; // e.g. "1 Ice Matcha 28,000"
  if (/^\d+\s*x\b/i.test(trimmed)) return true;
  if (/\b\d{1,3}[.,]\d{3}\s*$/.test(trimmed)) return true; // trailing price in merchant line
  const alphaCount = (trimmed.match(/[a-zA-Z]/g) ?? []).length;
  if (alphaCount < 3) return true;
  const vowels = (trimmed.match(/[aeiouAEIOU]/g) ?? []).length;
  if (alphaCount >= 5 && vowels / alphaCount < 0.16) return true;
  const tokens = trimmed.split(/\s+/).filter((t) => /[a-zA-Z]/.test(t));
  if (tokens.length >= 3) {
    const gibberishCount = tokens.filter(isTokenGibberish).length;
    if (gibberishCount / tokens.length >= 0.55) return true;
  }
  return false;
}

function isItemLexicallyPlausible(rawName: string): boolean {
  const cleaned = rawName.trim();
  if (cleaned.length < 3) return false;
  const tokens = cleaned.split(/\s+/).filter((t) => /[a-zA-Z]/.test(t));
  if (tokens.length === 0) return false;
  const alphaCount = (cleaned.match(/[a-zA-Z]/g) ?? []).length;
  const vowels = (cleaned.match(/[aeiouAEIOU]/g) ?? []).length;
  if (alphaCount >= 4 && vowels === 0) return false;
  const gibberishCount = tokens.filter(isTokenGibberish).length;
  if (tokens.length >= 3 && gibberishCount / tokens.length >= 0.6) return false;
  return true;
}

export interface PlausibilityOptions {
  hasExplicitDate?: boolean;
  meanOcrConfidence?: number;
}

export interface PlausibilityResult {
  plausible: boolean;
  score: number;
  issues: string[];
}

/** Deterministic domain plausibility verifier blocking OCR soup and absurd totals from auto-VERIFIED. */
export function verifyExtractionPlausibility(
  ext: Pick<ReceiptExtraction, "merchant_name" | "currency" | "total_amount" | "subtotal" | "items"> & {
    tax_amount?: number;
  },
  opts: PlausibilityOptions = {},
): PlausibilityResult {
  const issues: string[] = [];
  let score = 1.0;
  const cur = ext.currency.toUpperCase();

  if (typeof ext.tax_amount === "number" && ext.tax_amount > 0) {
    const tol = cur === "IDR" ? 100 : 0.05;
    if (
      (ext.total_amount > 0 && ext.tax_amount >= ext.total_amount) ||
      (ext.subtotal > 0 && ext.tax_amount > ext.subtotal * 0.35 + tol)
    ) {
      issues.push("Tax amount looks implausible (matches total or exceeds 35% of subtotal).");
      score -= 0.5;
    }
  }

  if (cur === "IDR") {
    if (ext.total_amount > 0 && ext.total_amount < 1_000) {
      issues.push(`Implausibly low IDR total (${ext.total_amount}).`);
      score -= 0.5;
    }
    const maxItem = ext.items.reduce((mx, i) => Math.max(mx, i.line_total), 0);
    if (maxItem > 5_000_000) {
      issues.push(`Single line item exceeds IDR 5M plausibility ceiling (${maxItem}).`);
      score -= 0.5;
    }
  } else if (["USD", "MYR", "CAD", "SGD", "EUR", "GBP", "CHF"].includes(cur) && ext.total_amount > 10_000) {
    issues.push(`Implausibly high ${cur} total (${ext.total_amount}).`);
    score -= 0.5;
  }

  if (!ext.merchant_name.trim() || ext.merchant_name.trim().toLowerCase() === "unknown merchant") {
    issues.push("Merchant name is missing; enter it during review.");
    score -= 0.4;
  } else if (isMerchantNoiseOrPriceLine(ext.merchant_name)) {
    issues.push(`Merchant name looks noisy or non-merchant: "${ext.merchant_name}".`);
    score -= 0.4;
  }

  if (ext.items.length > 0) {
    const plausibleItems = ext.items.filter(
      (i) => i.category !== "other" || isItemLexicallyPlausible(i.raw_name),
    ).length;
    if (plausibleItems === 0) {
      issues.push("No lexically plausible food item names extracted.");
      score -= 0.5;
    }
  }

  if (opts.hasExplicitDate === false) {
    issues.push("Receipt date missing or inferred; needs human confirmation.");
    score -= 0.2;
  }

  if (opts.meanOcrConfidence !== undefined && opts.meanOcrConfidence < 0.72) {
    issues.push(`Mean neural OCR confidence is low (${opts.meanOcrConfidence.toFixed(2)}).`);
    score -= 0.3;
  }

  score = Math.max(0, Math.round(score * 100) / 100);
  return {
    plausible: issues.length === 0 && score >= 0.75,
    score,
    issues,
  };
}
