import { addDaysToIsoDate, isValidCalendarDate } from "../dates/resolve";
import type {
  DateSource,
  ExtractionProvenance,
  ReceiptExtraction,
  ReceiptPlatform,
  SubtotalSource,
  TotalSource,
} from "../ports";
import { pruneAccountingOutlierItems, reclassifyRunningSumSubtotal, type ItemSpatialMeta } from "./accounting-solver";
import { looksLikeNonFoodBill } from "./food-evidence";
import { enrichFoodItem } from "./food-taxonomy";
import {
  classifySummaryLabel,
  inferIndonesianCurrency,
  isFuzzyMetadataLabel,
  isNonFoodGeoOrBoilerplate,
  isSuspiciousMerchantName,
  matchKnownIndonesianMerchant,
  normalizedSimilarity,
} from "./id-receipt-bank";
import { extractAmount, parseLocaleMoney } from "./schema";
import type { SpatialRow } from "./spatial-layout";

export interface ParseOcrHints {
  heroAmounts?: string[];
  headerCandidates?: string[];
  meanOcrConfidence?: number;
  spatialRows?: readonly SpatialRow[];
  medianHeight?: number;
  paperXMin?: number;
  paperXMax?: number;
  isDigitalScreenshot?: boolean;
  isPdf?: boolean;
}

const FOOD_KEYWORDS =
  /\b(food|menu|order|subtotal|sudtotal|total|delivery|qty|burger|big\s*mac|whopper|chicken|ayam|geprek|bebek|duck|nasi|nasgor|ramen|udon|noodle|mie|bakmi|pizza|coffee|kopi|latte|cappuccino|cpucino|tcoccino|tea|teh|ocha|matcha|boba|fries|soda|coke|milo|mcnuggets|mcchicken|mcckn|fruitopia|mcflurry|sundae|kenangan|fore|pembayaran|pembelian|rincian\s+pesanan|detail\s+pesanan|ringkasan\s+pesanan|konfirmasi\s+pesanan|ongkos\s+kirim|biaya\s+pengiriman|biaya\s+pengantaran|biaya\s+layanan|biaya\s+pemesanan|biaya\s+penanganan|biaya\s+kemasan|termasuk\s+pajak|harga\s+jual|pajak|p\.?\s*rest|pb[1il]|ppn|hst|mcdelivery|grabfood|gofood|gobiz|shopeefood|shopeepay|gopay|gopaylater|ubereats|doordash|mcdonald|kfc|burger\s*king|starbucks|gacoan|hokben|hhb|solaria|richeese|domino|cfc|alfamart|indomaret|familymart|jco|jcodonuts|restaurant|restoran|resto|cafe|bistro|warung|kitchen|bakery|bakso|baso|soto|sate|rendang|padang|risol|cireng|bakwan|pisang|ropang|kebab|minuman|makanan|telor|telur|ikan|udang|kepiting|bawal|salad|donut|donat|aqua|tunai|kembali)\b/i;

const NON_FOOD_HINT =
  /\b(electricity bill|water bill|salary slip|boarding pass|airline ticket|prescription|selfie|invoice consulting|software license|pln\s+electricity)\b/i;

const MONTH_MAP: Record<string, number> = {
  jan: 1, january: 1, januari: 1, san: 1, fan: 1, ja1: 1, jal: 1,
  feb: 2, february: 2, februari: 2, febuary: 2,
  mar: 3, march: 3, maret: 3,
  apr: 4, april: 4,
  may: 5, mei: 5,
  jun: 6, june: 6, juni: 6,
  jul: 7, july: 7, juli: 7,
  aug: 8, august: 8, agustus: 8, agu: 8, agt: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, oktober: 10, okt: 10,
  nov: 11, november: 11, novenber: 11,
  dec: 12, december: 12, desember: 12, des: 12,
};

const HEADER_SKIP_PATTERN =
  /^(?:grab(?:\s*food)?|go\s*jek|go\s*food|shopee(?:\s*food)?|ubereats|doordash|linkaja|selamat\s+menikmati|detail\s+tagihan|detail\s+perjalanan|tarif\s+perjalanan|biaya\s+perjalanan|transfer\s+berhasil|bukti\s+transfer|transaksi\s+berhasil|m-?transfer|nominal\b|jenis\s+kendaraan|diterbitkan\s+(?:oleh|untuk)|pesanan\s+id|pesanan\s+dari|lokasi\s+pengantaran|order|receipt|date|time|invoice|tax\s+invoice|facture|duplicate|reprint|bill\s+copy|customer\s+copy|merchant\s+copy|tax|subtotal|sudtotal|total|bag\s*\/\s*sac|checked\s+for\s+accuracy|exactitude|order\s+prepared|commande|scan\s+qr|dapatkan\s+promo|server\s*:|npwp|nama\s+kasir|kasir|cashier\s*:|waiter\s*:|entered\s+by|promo|tiktok|tel#|telp|store#|trans#|ks#|qty\b|welcome\s+to|deliver\s+to|ship\s+to|bill\s+to|delivery\s+address|delivered\s+to|order\s+cancel(?:l?ed)?|cancel(?:l?ed)?\s+order|pesanan\s+(?:telah\s+)?dibatalkan|transaksi\s+(?:telah\s+)?(?:dibatalkan|gagal)|pembayaran\s+(?:gagal|dibatalkan)|payment\s+(?:failed|cancel(?:l?ed)?)|rincian\s+(?:pesanan|pesananmu|transaksi|pembayaran)|detail\s+(?:pesanan|pengantaran|pembayaran)|ringkasan\s+pesanan|konfirmasi\s+pesanan|informasi\s+pembayaran|metode\s+pembayaran|voucher\s+deals|tukarkan|beli\s+lagi|kamu\s+punya|pengembalian\s+dana|pesanan\s+yang|item\s+details|item\s+count|item\s+y(?:an)?g\s+tidak|free\s+wifi|fore\s+guest|pass\s*:|ticket\s*#|table\s*#?:?|check\s*#|pembelian|makanan\s+udah\s+diantar|jajan\s+enak|diskon\s+s\.d\.|langganan|siap\s+dijemput|siapkan\s+sekarang|driver\s+sebentar|chat\s+pelanggan|dipesan\s+oleh|alamat\s+restoran|alamat\s+pengiriman|diambil\s+dari|diantar|no\.?\s*order|no\.?\s*nota|no\.?\s*antri|queue\s*no|your\s+guest\s+number|guest\s*#?|waktu|tanggal|reg\s+\d|status|metode|id\s+transaksi|mc\s+id|certified\s+since|professional\b|tasty!?\s*quick|pickup|nikmati|vending\s+machine|grand\s+prize|mission|emas\s+antam|iphone\s+\d+|mobil\s+mitsubishi|xpander|selamat|kamu\s+(?:berkesempatan|telah)|hi\s+[a-z]+|terima\s+kasih|dear\b|download\s+bukti|hubungi\s+grab|nilai\s*&?\s*tip|pesan\s+lagi|pesan\s+ini\s+lagi|kurangi\s+detail|sembunyikan|bantuan|profil|nggak\s+minta|tanpa\s+alat|copy\s*#|ref\.?\s*s-|maks\s+kirim|lunas|dine[\s_-]*in|take[\s_-]*out|carry[\s_-]*out|eat\s+in|take\s+away(?!\s*(?:charge|fee|box|bag|packaging))|www\.|https?:\/\/|[a-z0-9-]+\.(?:blogspot|wordpress)\.|@[a-z0-9_.]+)/i;

const BUNDLE_PATTERN = /\b(?:beli\s*\d+\s*gratis\s*\d+|combo|paket|bundle|rame\s*ber[-\s]*\d+)\b/i;
const BUNDLE_MODIFIER_FOOD =
  /\b(?:cappuccino|latte|kopi|coffee|tea|teh|milo|americano|espresso|mocha|burger|chicken|ayam|fries|sauce|nuggets?|dada|paha|rice|nasi|pink\s*lava)\b/i;

const SUMMARY_CORRUPT_LABEL_RE =
  /\b(?:sub\s*-?\s*tota\s*[l1\]|)](?=$|[\s:.,;])|sudtotal\b|tota\s*[l1\]|)]\s*(?:petbayar|pembayaran|harga|tagihan|bayar|pesanan)|piscoun|discoun|diskon\b|anda\s+hemat\b|kembal[il1]\b|tunai\b|payment\b|change\b|grand\s*prize\b|pengembalian\s+dana\b|jumlah\s+(?:bayar|akhir)|perubahan\s+harga\b|before\s+rounding\b|ttl\s+(?:makanan|minuman)|harga\s+jual\b|p\.?\s*rest\b)/i;

const INDONESIAN_CURRENCY_RE =
  /\b(npwp|pb[1il]|ppn|gopay|gopaylater|gobiz|qris|pembayaran|beli\s+\d+\s+gratis|all\s+[oq]r|ken[ao]ngan|ketiangar|kopi\s+kenangan|fore\s+kopi|fore\s+coffee|terima\s+kasih|jakarta|bandung|makassar|palu|bogor|depok|surabaya|medan|malang|yogyakarta|bali|kuta|bumi\s+berkah|senin|selasa|rabu|kamis|jumat|sabtu|minggu|ongkos\s+kirim|biaya\s+pengiriman|biaya\s+pengantaran|biaya\s+layanan|biaya\s+pemesanan|biaya\s+kemasan|biaya\s+penanganan|rincian\s+pesanan|detail\s+pesanan|ringkasan\s+pesanan|termasuk\s+pajak|harga\s+jual|tunai|kembali|kemball|diskon|pajak|pembulatan|gofood|grabfood|shopeefood|shopeepay|indomaret|alfamart|gacoan|hokben|solaria|geprek|bebek|padang|warung|risol|bakso|ayam|nasi)\b|\+62[-\s]?\d/i;

const TAX_INCLUSIVE_RE =
  /\b(?:termasuk\s+pajak|sudah\s+termasuk\s+(?:pajak|pb[1il]|ppn)|harga\s+sudah\s+termasuk|inclusive\s+tax|tax\s+included|dpp\s*=|total\s*\(?\s*(?:incl?\.?|including)\s*(?:tax|gst|vat|sst|pb[1il]|ppn|pajak)\s*\)?|incl\.?\s*gst|gst\s+included|total\s+includes\s+\d+%?\s*(?:gst|tax|vat|sst))\b/i;

const VENUE_NOUN_RE =
  /\b(?:restaurant|restoran|resto|cafe|coffee|kopi|bakery|bistro|diner|grill|tavern|kitchen|burger|pizza|warung|bento|sushi|noodle|udon|ramen|steak|bar|pub|house|grup|cr[eê]perie|pancake|matcha|susu|dapur|depot|kedai)\b/i;

function detectPlatform(
  text: string,
  opts?: { isDigitalScreenshot?: boolean; isPdf?: boolean },
): ReceiptPlatform {
  if (/grab\s*food|hubungi\s+grab|gf-\d{2,}|no\.?\s*order\s*\(pengemudi\)|adr-\d+/i.test(text)) return "grabfood";
  if (/go\s*food|gobiz|langganan\s+plus|makanan\s+udah\s+diantar|siap\s+dijemput\s+driver|transaksi\s+f-\d+/i.test(text)) return "gofood";
  if (/shopee\s*food|rincian\s+pesananmu|pesan\s+ini\s+lagi|nilai\s*&\s*tip\s+driver|pesanan\s+yang\s+diubah\s+pihak\s+resto/i.test(text)) return "shopeefood";
  if (/uber\s*eats|delivery\s*uber/i.test(text)) return "ubereats";
  if (/door\s*dash/i.test(text)) return "doordash";
  if (
    opts?.isPdf === true ||
    /\b(?:myorder|konfirmasi\s+pesanan|bk\s+delivery|terima\s+kasih\s+telah\s+memesan|alfagift|ref\.?\s*s-\d+|download\s+bukti)\b/i.test(
      text,
    )
  ) {
    return "email_pdf";
  }
  if (
    /\b(?:deliver\s+to|delivery\s+address|kenangan\s+points|heart\s+point|fore\s+point|order\s+cancel(?:l?ed)?|pesanan\s+total\s+\d+\s+items?|bantuan\s+via\s+whatsapp|sembunyikan)\b/i.test(
      text,
    )
  ) {
    return "merchant_app";
  }
  const hasMobileStatusBar =
    /(?:^|\n)\.?\s*(?:XL|Telkomsel|Indosat|IM3|Smartfren|LTE|4G|5G)\b.*\d{1,2}[:.]\d{2}|(?:^|\n)\d{1,2}[:.]\d{2}\s+.*(?:LTE|4G|5G|%|YE\s+\d+)/m.test(
      text,
    );
  const isDigital = opts?.isDigitalScreenshot === true || (opts?.isDigitalScreenshot !== false && hasMobileStatusBar);
  if (
    isDigital &&
    /\b(?:gopay(?:later)?|shopeepay|ovo|dana|qris|linkaja)\b/i.test(text) &&
    /\b(?:rincian\s+transaksi|detail\s+transaksi|transaksi\s+berhasil|pembayaran\s+berhasil|informasi\s+pembayaran|metode\s+pembayaran|voucher\s+deals|tukarkan|beli\s+lagi|sumber\s+dana|kantong\s+utama|id\s+transaksi|pan\s+merchant)\b/i.test(
      text,
    )
  ) {
    return "ewallet";
  }
  if (isDigital) {
    return /\b(?:order|subtotal|delivery\s+fee|pickup|rincian\s+pesanan|detail\s+pesanan)\b/i.test(text)
      ? "merchant_app"
      : "other";
  }
  return "pos_thermal";
}

function detectCurrency(text: string): string {
  // Explicit IDR symbol/code wins over incidental words (e.g. Jakarta "Penang Bistro")
  if (/\bIDR\b|\b(?:Rp|Rb|Ro|Re)\.?\s*\d/i.test(text)) return "IDR";
  // Check MYR BEFORE INDONESIAN_CURRENCY_RE so Malaysian "Medan Niaga"/"Restoran"/"Jalan" never misclassify as IDR
  if (
    /\bMYR\b|\bRM\.?\s*\d|\bSdn\.?\s*Bhd\.?\b|\b(?:Selangor|Kuala\s+Lumpur|Johor(?:\s+Bahru)?|Petaling\s+Jaya|Melaka|Sarawak|Sabah|Masai|Serdang|Subang\s+Jaya|Shah\s+Alam|Puchong|Malaysia|Darul\s+Ehsan|Pulau\s+Pinang)\b|\.com\.my\b/i.test(
      text,
    )
  ) {
    return "MYR";
  }
  if (
    /\b(CAD|HST)\b|C\$\s*\d/i.test(text) ||
    (/\b(exactitude|waterloo\s+on|ontario|mcdelivery|mode\s*livery)\b/i.test(text) && /\bgst\b/i.test(text))
  ) {
    return "CAD";
  }
  if (/\bSGD\b|S\$\s*\d|\bSingapore\s+\d{6}\b/i.test(text) || /\bGST\s+REG\b/i.test(text)) return "SGD";
  // Explicit decimal "$" wins over incidental Indonesian food nouns (e.g. "Nasi Lemak Ayam $11.00")
  if (/(?<![A-Za-z])\$\s*\d+\.\d{2}\b/.test(text) && !/\b(?:Rp|IDR|Rb)\.?\s*\d/i.test(text)) return "USD";
  if (INDONESIAN_CURRENCY_RE.test(text)) return "IDR";
  if (/\bINR\b|\bRs\.?\s*\d|\bPvt\.?\s*Ltd\b|\bGSTIN\b|\b(?:New\s+Delhi|Khan\s+Market|Mumbai|Bengaluru)\b/i.test(text)) {
    return "INR";
  }
  if (/\bCHF\b|\b(?:Grindelwald|Z[uü]rich|Schweiz|Suisse)\b/i.test(text)) return "CHF";
  if (/\bEUR\b|€\s*\d|\b(?:GmbH|MwSt|SIRET|TVA\s+INTRA|FACTURE|TTC)\b/i.test(text)) return "EUR";
  if (/\bGBP\b|£\s*\d/.test(text)) return "GBP";
  return "USD";
}

function expandTwoDigitYear(yy: string): number {
  const n = Number(yy);
  return n >= 70 ? 1900 + n : 2000 + n;
}

function resolveYearlessDate(month: number, day: number, fallbackDate: string): string | null {
  const refYear = Number(fallbackDate.slice(0, 4));
  for (let y = refYear; y >= refYear - 2; y--) {
    if (!isValidCalendarDate(y, month, day)) continue;
    const candidate = `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (candidate <= addDaysToIsoDate(fallbackDate, 1)) return candidate;
  }
  return null;
}

function matchDateInSegment(
  segment: string,
  fallbackDate: string,
  currency: string,
): { date: string; inferredYear: boolean; found: boolean } | null {
  const monthPat =
    "(Jan|Januari|Ja[1l]|San|Fan|Feb|Februari|Febuary|Mar|Maret|Apr|May|Mei|Jun|Juni|Jul|Juli|Aug|Agustus|Agu|Agt|Sep|Sept|September|Oct|Oktober|Okt|Nov|Novenber|Dec|Desember|Des|Decenber)";

  // 1. ISO YYYY-MM-DD
  const iso = /\b(20\d{2})-(\d{2})-(\d{2})\b/.exec(segment);
  if (iso && isValidCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))) {
    return { date: `${iso[1]}-${iso[2]}-${iso[3]}`, inferredYear: false, found: true };
  }

  // 2. DD Mon YYYY / DD-Mon-YYYY / DDMon-YYYY / DD Mon YY (Indonesian & English)
  const dmyFull = new RegExp(`\\b(\\d{1,2})[\\s/-]*${monthPat}[a-z]*[\\s/-]+(20\\d{2}|\\d{2})(?=[,\\s:/-]|$)`, "i").exec(segment);
  if (dmyFull) {
    const day = Number(dmyFull[1]);
    const key = dmyFull[2]!.toLowerCase();
    const month = MONTH_MAP[key] ?? MONTH_MAP[key.slice(0, 3)] ?? 0;
    const year = dmyFull[3]!.length === 2 ? expandTwoDigitYear(dmyFull[3]!) : Number(dmyFull[3]);
    if (month > 0 && isValidCalendarDate(year, month, day)) {
      return { date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`, inferredYear: false, found: true };
    }
  }

  // 3. Mon DD, YYYY / Mon-DD-YYYY / Mon DD YYYY
  const mdyFull = new RegExp(`\\b${monthPat}[a-z]*[\\s/-]+(\\d{1,2}),?[\\s/-]*(20\\d{2})(?=[,\\s:/-]|$)`, "i").exec(segment);
  if (mdyFull) {
    const key = mdyFull[1]!.toLowerCase();
    const month = MONTH_MAP[key] ?? MONTH_MAP[key.slice(0, 3)] ?? 0;
    const day = Number(mdyFull[2]);
    const year = Number(mdyFull[3]);
    if (month > 0 && isValidCalendarDate(year, month, day)) {
      return { date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`, inferredYear: false, found: true };
    }
  }

  // 3b. Fuzzy DMY month recovery for thermal OCR glitches (e.g. "8 0ktobe: 2026" -> 2026-10-08)
  const fuzzyDmy = /(?:^|[\s.,«»:/-])(\d{1,2})[\s./-]+([A-Za-z01]{3,11})[\s./:,;-]+(20\d{2})(?=[,\s:/-]|$)/.exec(segment);
  if (fuzzyDmy) {
    const day = Number(fuzzyDmy[1]);
    const normMonth = fuzzyDmy[2]!.toLowerCase().replace(/0/g, "o").replace(/1/g, "l");
    const year = Number(fuzzyDmy[3]);
    const canonicalMonths: ReadonlyArray<[string, number]> = [
      ["january", 1], ["januari", 1],
      ["february", 2], ["februari", 2],
      ["march", 3], ["maret", 3],
      ["april", 4],
      ["may", 5], ["mei", 5],
      ["june", 6], ["juni", 6],
      ["july", 7], ["juli", 7],
      ["august", 8], ["agustus", 8],
      ["september", 9],
      ["october", 10], ["oktober", 10],
      ["november", 11],
      ["december", 12], ["desember", 12],
    ];
    let bestMonth = 0;
    let bestSim = 0;
    for (const [name, num] of canonicalMonths) {
      if (normMonth.length >= 5 && name.startsWith(normMonth)) {
        bestMonth = num;
        bestSim = 1;
        break;
      }
      const sim = normalizedSimilarity(normMonth, name);
      if (sim > bestSim) {
        bestSim = sim;
        bestMonth = num;
      }
    }
    if (bestMonth > 0 && bestSim >= 0.72 && isValidCalendarDate(year, bestMonth, day)) {
      return { date: `${year}-${String(bestMonth).padStart(2, "0")}-${String(day).padStart(2, "0")}`, inferredYear: false, found: true };
    }
  }

  // 4. Dash/slash/dot numeric dates: DD-MM-YYYY, MM-DD-YYYY, DD/MM/YY, DD.MM.YYYY/HH:MM
  const numDate = /\b(\d{1,2})([./-])(\d{1,2})\2(20\d{2}|\d{2})(?=[,\s:/-]|$)/.exec(segment);
  if (numDate) {
    const a = Number(numDate[1]);
    const sep = numDate[2]!;
    const b = Number(numDate[3]);
    const year = numDate[4]!.length === 2 ? expandTwoDigitYear(numDate[4]!) : Number(numDate[4]);
    const preferDmy =
      ["IDR", "MYR", "EUR", "GBP", "CHF", "INR", "SGD"].includes(currency.toUpperCase()) ||
      sep === "." ||
      (sep === "-" && b <= 12);
    let day = preferDmy ? a : b;
    let month = preferDmy ? b : a;
    if (month > 12 && day <= 12) {
      [day, month] = [month, day];
    }
    if (isValidCalendarDate(year, month, day)) {
      return { date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`, inferredYear: false, found: true };
    }
  }

  // 5. Yearless Indonesian/English digital app dates: "16 Mei, 11:46 AM", "06 Agu, 20:54"
  const yearless = new RegExp(`\\b(\\d{1,2})\\s+${monthPat}[a-z]*(?=[,\\s]|$)`, "i").exec(segment);
  if (yearless) {
    const day = Number(yearless[1]);
    const key = yearless[2]!.toLowerCase();
    const month = MONTH_MAP[key] ?? MONTH_MAP[key.slice(0, 3)] ?? 0;
    if (month > 0) {
      const resolved = resolveYearlessDate(month, day, fallbackDate);
      if (resolved) return { date: resolved, inferredYear: true, found: true };
    }
  }

  return null;
}

function parseDateFromText(text: string, fallbackDate: string, currency: string): { date: string; inferredYear: boolean; found: boolean } {
  const lines = text.split(/\r?\n/);
  // Priority 0: explicit labeled receipt date lines (avoids desk badges like "Certified Since: 07/28/2016")
  for (const line of lines) {
    if (
      /\b(?:date|tgl|tanggal|waktu|closed|reg)\b/i.test(line) &&
      !/\b(?:certified\s+since|est\.?|since|exp(?:iry|ires)?|valid\s+thru)\b/i.test(line)
    ) {
      const m = matchDateInSegment(line, fallbackDate, currency);
      if (m) return m;
    }
  }
  const filteredText = lines
    .filter((l) => !/\b(?:certified\s+since|exp(?:iry|ires)?|valid\s+thru)\b/i.test(l))
    .join("\n");
  return matchDateInSegment(filteredText, fallbackDate, currency) ?? { date: fallbackDate, inferredYear: false, found: false };
}

function normalizeTimeMatch(hStr: string, mStr: string, sStr?: string, mer?: string): string | null {
  let hour = Number(hStr);
  const minute = Number(mStr);
  const second = sStr ? Number(sStr) : 0;
  if (minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  const upperMer = mer?.toUpperCase();
  if (upperMer === "AM" || upperMer === "AN") {
    if (hour === 12) hour = 0;
  } else if (upperMer === "PM" || upperMer === "PH" || upperMer === "PN") {
    if (hour >= 1 && hour <= 11) hour += 12;
  }
  if (hour < 0 || hour > 23) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`;
}

function parseTimeFromLines(lines: string[]): string | null {
  const colonRe = /\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\s*(AM|PM|AN|PH|PN)?\b/i;
  const dotRe = /\b([01]?\d|2[0-3])\.([0-5]\d)(?:\.([0-5]\d))?\s*(WIB|WITA|WIT)?\b/i;

  // Priority 1: lines with explicit date/time labels (avoids phone status-bar clock at line 0)
  for (const line of lines) {
    if (/\b(?:waktu|tanggal|date|time|closed|terbayar|tgl|wib|wita|wit|20\d{2}|jan|feb|mar|apr|mei|may|jun|jul|agu|agt|aug|sep|okt|oct|nov|des|dec)\b/i.test(line)) {
      const m = colonRe.exec(line);
      if (m) {
        const parsed = normalizeTimeMatch(m[1]!, m[2]!, m[3], m[4]);
        if (parsed) return parsed;
      }
      const d = dotRe.exec(line);
      if (d && !/\b(?:rp|idr|subtotal|total|diskon|pajak|ongkir)\b/i.test(line) && !/\b\d{1,3}\.\d{3}\b/.test(line)) {
        const parsed = normalizeTimeMatch(d[1]!, d[2]!, d[3]);
        if (parsed) return parsed;
      }
    }
  }

  // Priority 2: any colon timestamp after line 0 (skipping lone mobile status-bar clock on line 0)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i === 0 && /^\d{1,2}[:.]\d{2}\b/.test(line) && !/\b(?:20\d{2}|am|pm|wib)\b/i.test(line)) {
      continue;
    }
    const m = colonRe.exec(line);
    if (m) {
      const parsed = normalizeTimeMatch(m[1]!, m[2]!, m[3], m[4]);
      if (parsed) return parsed;
    }
  }
  return null;
}

function isAlphaRich(line: string): boolean {
  const trimmed = line.trim();
  const letters = (trimmed.match(/[a-zA-Z]/g) ?? []).length;
  return letters >= 3 && letters / Math.max(1, trimmed.length) >= 0.45;
}

function cleanMerchantCandidate(line: string): string {
  return line
    .replace(/^[^a-zA-Z0-9]+/, "")
    .replace(/^(?:MBER|UMBER)\s+(?=BENGKEL\b)/i, "")
    .replace(/\s*[><»|\\/_@©®]+.*$/, "")
    .replace(/\s+(?:>|»|\]|\))\s*$/, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 120);
}

export function isKnownMerchant(name: string): boolean {
  return Boolean(matchKnownIndonesianMerchant(name));
}

function detectMerchantName(lines: string[], headerCandidates?: readonly string[]): string {
  // 1. Explicit "Merchant: ..." or "Nama Toko ..." (Burger King email)
  for (const line of lines) {
    const em = /^(?:merchant|nama\s+toko|nama\s+restoran)\s*[:.]?\s+(.+)$/i.exec(line);
    if (em?.[1]) {
      const val = cleanMerchantCandidate(em[1]);
      if (val.length >= 2) {
        return /\bbk\s+delivery\b/i.test(lines.join("\n")) ? `Burger King - ${val}` : val;
      }
    }
  }

  // 1b. Transfer / QRIS proof: the payee is the merchant. Only here: on delivery receipts "Penerima" can be the customer.
  if (lines.some((l) => /\b(?:transfer\s+berhasil|bukti\s+transfer|transaksi\s+berhasil)\b/i.test(l))) {
    for (const line of lines) {
      const payee = /^penerima\s*[:.]?\s+(.+)$/i.exec(line);
      const val = payee?.[1] ? cleanMerchantCandidate(payee[1]) : "";
      if (val.length >= 2) return val;
    }
  }

  // 2. Contextual anchors in GoFood / ShopeeFood / GrabFood / GoPayLater
  const ADDRESS_CONT_RE =
    /\b(?:perumahan|komp\.?|cityzen|j[l1]\.?|ji\.|jalan|boulevard|blvd|kec\.?|kab\.?|kel\.?|no\.?\s*\d|lokasi|profil)\b|^\d{5}$/i;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fromAnchor = /^(?:pesanan\s+dari|ordered\s+from|order\s+from|merchant\s+name|restoran)\s*:?\s*(.*)$/i.exec(line);
    if (fromAnchor) {
      const inlineVal = fromAnchor[1]!.trim();
      const targetIdx = inlineVal.length > 0 ? i : i + 1;
      const firstLine = inlineVal.length > 0 ? inlineVal : (lines[targetIdx] ?? "");
      const cleanedFirst = cleanMerchantCandidate(firstLine);
      if (
        cleanedFirst.length >= 2 &&
        isAlphaRich(cleanedFirst) &&
        !HEADER_SKIP_PATTERN.test(cleanedFirst) &&
        !isSuspiciousMerchantName(cleanedFirst)
      ) {
        let combined = cleanedFirst;
        const nextLine = lines[targetIdx + 1]?.trim() ?? "";
        const unclosedParen = (cleanedFirst.match(/\(/g) ?? []).length > (cleanedFirst.match(/\)/g) ?? []).length;
        const trailingDashOrAmp = /(?:\s+-\s*[A-Za-z]{1,12}|\s*[-&])$/.test(cleanedFirst);
        const nextIsSafe =
          nextLine.length >= 2 &&
          nextLine.length <= 32 &&
          !ADDRESS_CONT_RE.test(nextLine) &&
          !/[,\d]/.test(nextLine) &&
          !HEADER_SKIP_PATTERN.test(nextLine) &&
          !isSuspiciousMerchantName(nextLine);
        if (nextIsSafe && (unclosedParen || trailingDashOrAmp)) {
          combined = `${cleanedFirst} ${nextLine}`;
        }
        return cleanMerchantCandidate(combined);
      }
    }
    if (/\b(?:alamat\s+restoran|diambil\s+dari)\b/i.test(line)) {
      const next = lines[i + 1];
      if (next && isAlphaRich(next)) return cleanMerchantCandidate(next);
    }
    if (/^diantar\b.*\bgf-\d+/i.test(line) && i > 0) {
      const prev = lines[i - 1]!;
      if (isAlphaRich(prev) && !HEADER_SKIP_PATTERN.test(prev)) {
        return cleanMerchantCandidate(prev);
      }
    }
    if (/^no\.?\s*order\s*\(pengemudi\)/i.test(line) && i + 1 < lines.length) {
      const next = lines[i + 1]!;
      const cleaned = cleanMerchantCandidate(next);
      if (cleaned.length >= 3 && !HEADER_SKIP_PATTERN.test(cleaned)) return cleaned;
    }
    if (/^rincian\s+transaksi$/i.test(line) && i > 0) {
      for (let j = Math.max(0, i - 3); j < i; j++) {
        if (isAlphaRich(lines[j]!) && !/\b(?:jl\.|jalan|raya|no\.)\b/i.test(lines[j]!) && !HEADER_SKIP_PATTERN.test(lines[j]!)) {
          return cleanMerchantCandidate(lines[j]!);
        }
      }
    }
    if (/^shopee\s*food$/i.test(line) && i + 1 < lines.length) {
      const combined = lines
        .slice(i + 1, i + 4)
        .filter(
          (l) =>
            !/^#\d+/.test(l) &&
            !/^\d+\s*x\b/i.test(l) &&
            !/^paid\b/i.test(l) &&
            !/(?:Rp\.?|\$|RM\.?)\s*\d|\b\d{1,3}[.,]\d{3}\s*$|\b\d+\.\d{2}\s*$/i.test(l) &&
            !/pelanggan|waktu\s+pesan|mission|emas\s+antam|iphone|grand\s+prize|xpander|selamat|berkesempatan/i.test(l) &&
            !HEADER_SKIP_PATTERN.test(l) &&
            !isSuspiciousMerchantName(l) &&
            isAlphaRich(l),
        )
        .join(" ");
      if (combined.length >= 4) return cleanMerchantCandidate(combined);
    }
  }

  // 3. "Welcome to <Brand>" line
  for (const line of lines) {
    const wm = /welcome\s+to\s+([A-Za-z0-9'’&\s-]{2,40})/i.exec(line);
    if (wm?.[1]) return cleanMerchantCandidate(wm[1]);
  }

  // 4. Known chain match via single-source-of-truth merchant bank (top 12 lines fuzzy, full text exact)
  for (const line of lines.slice(0, 12)) {
    const bankMatch = matchKnownIndonesianMerchant(cleanMerchantCandidate(line), true);
    if (bankMatch) return bankMatch;
  }
  for (const line of lines) {
    const exactMatch = matchKnownIndonesianMerchant(line, false);
    if (exactMatch) return exactMatch;
  }

  // 5. Visual + semantic scoring across top 12 non-metadata lines (prefers tall font headers + venue nouns)
  const headerSet = new Set((headerCandidates ?? []).map((h) => h.toLowerCase().trim()));
  const DELIVERY_DEST_HEADER_RE =
    /^(?:deliver\s+to|ship\s+to|delivery\s+address|delivered\s+to|diantar\s+ke|kirim\s+ke|alamat\s+(?:pengiriman|pengantaran|tujuan))\b/i;
  const BARE_VENUE_NOUN_RE =
    /^(?:restaurant|restoran|resto|cafe|coffee|bakery|warung|kitchen|bistro|diner|grill|bar|store|shop|market)$/i;
  const MERCHANT_SUMMARY_STOP_RE =
    /^(?:sub\s*-?\s*total|sudtotal|grand\s+total|total(?:\s+(?:bayar|pembayaran|harga|tagihan|due|paid))?|tunai|kembali)\b/i;
  const isInHeaderSet = (rawLow: string) =>
    headerSet.has(rawLow) || (headerCandidates ?? []).some((h) => h.length >= 4 && rawLow.includes(h.toLowerCase()));

  let bestLine = "";
  let bestScore = 0;
  let deliveryBlockBudget = 0;
  let prevEligibleIdx = -1;
  let prevEligibleClean = "";
  let prevEligibleInHeader = false;

  for (let i = 0; i < Math.min(lines.length, 12); i++) {
    const stripped = lines[i]!.replace(/^[^a-zA-Z0-9]+/, "").trim();
    if (MERCHANT_SUMMARY_STOP_RE.test(stripped)) break;

    if (DELIVERY_DEST_HEADER_RE.test(stripped)) {
      deliveryBlockBudget = 5;
      prevEligibleIdx = -1;
      continue;
    }

    if (deliveryBlockBudget > 0) {
      const exitsBlock =
        /\b\d{1,3}[.,]\d{3}\s*$/.test(stripped) ||
        /\b\d+\.\d{2}\s*$/.test(stripped) ||
        /(?:Rp\.?|\$|RM\.?)\s*\d/i.test(stripped) ||
        /\b(?:diambil\s+dari|item\s+details|rincian\s+pesanan|pembelian)\b/i.test(stripped);
      if (exitsBlock) {
        deliveryBlockBudget = 0;
      } else {
        deliveryBlockBudget--;
        continue;
      }
    }

    if (
      !isAlphaRich(stripped) ||
      HEADER_SKIP_PATTERN.test(stripped) ||
      isSuspiciousMerchantName(stripped) ||
      /^\d+\s*x\b/i.test(stripped) ||
      /(?:Rp\.?|IDR|RM\.?|\$|€|£)\s*\d/i.test(stripped) ||
      /\b(?:detail\s+pesanan|rincian\s+pesananmu?|receipt\s+number|order\s+id|table\s*:)\b/i.test(stripped) ||
      /\d{4}-\d{2}-\d{2}/.test(stripped) ||
      /\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/.test(stripped) ||
      /\b(?:festival\s+city\s+link|all\s+price\s+are\s+inclusive|whatsapp|bumi\s+berkah|gedung|plaza|j[l1]\.|jalan|kota\s+[a-z]+|sulawesi|jawa)\b/i.test(
        stripped,
      ) ||
      /\d{1,3}[.,]\d{3}\s*$/.test(stripped) ||
      /\b\d+\.\d{2}\s*$/.test(stripped)
    ) {
      prevEligibleIdx = -1;
      continue;
    }

    const cleaned = cleanMerchantCandidate(stripped);
    if (cleaned.length < 2 || isSuspiciousMerchantName(cleaned)) {
      prevEligibleIdx = -1;
      continue;
    }

    const low = stripped.toLowerCase();
    const inHeader = isInHeaderSet(low);

    if (BARE_VENUE_NOUN_RE.test(cleaned)) {
      if (prevEligibleIdx === i - 1 && prevEligibleClean) {
        const combined = `${prevEligibleClean} ${cleaned}`.replace(/\s{2,}/g, " ").trim().slice(0, 120);
        let score = 12 - (i - 1) + 20;
        if (prevEligibleInHeader || inHeader) score += 25;
        if (/^[A-Z\s]+,\s*[A-Z]{2,}$/.test(combined) || isNonFoodGeoOrBoilerplate(combined)) score -= 25;
        if ((combined.match(/!/g) ?? []).length >= 2) score -= 20;
        if (score > bestScore) {
          bestScore = score;
          bestLine = combined;
        }
      }
      prevEligibleIdx = -1;
      continue;
    }

    let score = 12 - i;
    if (inHeader) score += 25;
    if (VENUE_NOUN_RE.test(cleaned)) score += 20;
    if (/^[A-Z\s]+,\s*[A-Z]{2,}$/.test(cleaned) || isNonFoodGeoOrBoilerplate(cleaned)) score -= 25;
    if ((cleaned.match(/!/g) ?? []).length >= 2) score -= 20;

    if (score > bestScore) {
      bestScore = score;
      bestLine = cleaned;
    }
    prevEligibleIdx = i;
    prevEligibleClean = cleaned;
    prevEligibleInHeader = inHeader;
  }
  return bestLine;
}

function extractStandalonePricingLine(
  line: string,
  currency: string,
  allowCurrencyOnly = false,
): { quantity: number; unitPrice: number; lineTotal: number } | null {
  const norm = line
    .replace(/(\d)\s*([.,])\s+(\d{3})\b/g, "$1$2$3")
    .replace(/(\d)\s+([.,])\s*(\d{3})\b/g, "$1$2$3")
    .replace(/[’']/g, ",")
    .trim();
  const tol = ["IDR", "JPY", "KRW", "VND"].includes(currency.toUpperCase()) ? 100 : 0.05;
  const cur = "(?:Rp\\.?|IDR|RM\\.?|\\$|€|£)?";

  if (allowCurrencyOnly) {
    const mCurOnly = /^(?:Rp\.?|IDR|RM\.?|S\$|C\$|\$|€|£)\s*(\d[\d.,]*)$/i.exec(norm);
    if (mCurOnly) {
      const total = parseLocaleMoney(mCurOnly[1]!, currency);
      if (Number.isFinite(total) && total > 0) {
        return { quantity: 1, unitPrice: total, lineTotal: total };
      }
    }
  }

  // "1x @24.000 24.000", "1 X 16,000 Rp 16.000", "1 53,636.00 53,636.00"
  const m3 = new RegExp(`^(\\d{1,3})\\s*[xX×]?\\s*[@#]?\\s*${cur}\\s*(\\d[\\d.,]*)\\s+${cur}\\s*(\\d[\\d.,]*)$`, "i").exec(norm);
  if (m3) {
    const qty = Number(m3[1]);
    const unit = parseLocaleMoney(m3[2]!, currency);
    const total = parseLocaleMoney(m3[3]!, currency);
    if (
      qty >= 1 &&
      qty <= 100 &&
      Number.isFinite(unit) &&
      Number.isFinite(total) &&
      (Math.abs(qty * unit - total) <= tol || (qty === 1 && unit === total))
    ) {
      return { quantity: qty, unitPrice: unit, lineTotal: total };
    }
  }

  // "53,636.00 53,636.00" (qty implied 1)
  const m2 = new RegExp(`^${cur}\\s*(\\d[\\d.,]*)\\s+${cur}\\s*(\\d[\\d.,]*)$`, "i").exec(norm);
  if (m2) {
    const unit = parseLocaleMoney(m2[1]!, currency);
    const total = parseLocaleMoney(m2[2]!, currency);
    if (Number.isFinite(unit) && Number.isFinite(total) && Math.abs(unit - total) <= tol) {
      return { quantity: 1, unitPrice: unit, lineTotal: total };
    }
  }

  // "1x @Rp 29.000", "2x 15.000"
  const mQtyUnit = new RegExp(`^(\\d{1,3})\\s*[xX×]\\s*@?\\s*${cur}\\s*(\\d[\\d.,]*)$`, "i").exec(norm);
  if (mQtyUnit) {
    const qty = Number(mQtyUnit[1]);
    const unit = parseLocaleMoney(mQtyUnit[2]!, currency);
    if (qty >= 1 && qty <= 100 && Number.isFinite(unit) && unit >= 0) {
      return { quantity: qty, unitPrice: unit, lineTotal: Math.round(qty * unit * 100) / 100 };
    }
  }

  return null;
}

function isZone1MetadataLine(line: string): boolean {
  return /\b(?:table\s*#?:?\s*\w+|ticket\s*#\s*\w+|item\s+count|waiter\s+\d+|check\s*[:#]\s*\w+|guest\s*#?\s*\d+|party\s+\d+|cust\s+\d+|server\s*:|cashier\s*:|svrck\s*:|,\s*[A-Z]{2}\s+\d{5}\b|\b\d{2,5}\s+[A-Za-z]+\s+(?:avenue|ave|street|st\.?|blvd|boulevard|hwy|highway|rd\.?|road)\b)/i.test(
    line,
  );
}

function isPotentialPendingItemName(line: string): boolean {
  const cleaned = line.replace(/^[>+\-*•·\s]+/, "").trim();
  if (cleaned.length < 2 || cleaned.length > 64) return false;
  if (!/[a-zA-Z]{2,}/.test(cleaned)) return false;
  if (/^(?:home|work|personal|jumlah)\s*:?$/i.test(cleaned)) return false;
  if (/\b\d{1,2}:\d{2}\b|\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b|\b\d{10,}\b/.test(cleaned)) return false;
  if (HEADER_SKIP_PATTERN.test(cleaned) || SUMMARY_CORRUPT_LABEL_RE.test(cleaned)) return false;
  if (isZone1MetadataLine(line) || isNonFoodGeoOrBoilerplate(cleaned)) return false;
  if (/^\d+\s*[xX×]\s+[A-Za-z]/.test(cleaned)) return true;
  if (/\b(?:subtotal|sub[\s-]*total|total|grand\s+total|tax|pb[1il]|ppn|gst|hst|sst|discount|diskon|coupon|voucher|service\s+charge|gratuity|tip|cash|tunai|kembal[il]an?|change|qris|gopay|shopeepay|ovo|dana|balance\s+due|amount\s+due|net\s+sales|taxable|suggested\s+tips)\b/i.test(cleaned)) {
    return false;
  }
  return true;
}

function normalizePaymentMethod(line: string): string | null {
  if (/gopaylater|go\s*pay\s*later/i.test(line)) return "GoPayLater";
  if (/gopay/i.test(line)) return "GoPay";
  if (/\b[g6h]obiz\b/i.test(line)) return "GoBiz";
  if (/all\s*[oq]r/i.test(line)) return "ALL QR";
  if (/qris/i.test(line)) return "QRIS";
  if (/shopeepay/i.test(line)) return "ShopeePay";
  if (/apple\s*pay/i.test(line)) return "Apple Pay";
  if (/credit\s*sales?|credit\s*card|mode\s*livery/i.test(line)) return "Credit Card";
  if (/debit/i.test(line)) return "Debit";
  if (/visa/i.test(line)) return "Visa";
  if (/mastercard/i.test(line)) return "Mastercard";
  if (/tik\s*to[kn]/i.test(line)) return "TikTok";
  if (/ovo/i.test(line)) return "OVO";
  if (/dana/i.test(line)) return "Dana";
  if (/\b(?:cash|tunai)\b/i.test(line)) return "Cash";
  return null;
}

function isRegistrationTaxLine(line: string, amount: number, currency: string): boolean {
  const zeroDec = ["IDR", "JPY", "KRW", "VND"].includes(currency.toUpperCase());
  if (/\bgst\s*[:;]\s*\d{7,}/i.test(line)) return true;
  if (!zeroDec && !/[.,]\d{1,2}\b/.test(line) && amount >= 1_000_000) return true;
  return false;
}

function extractInlineTaxAmount(line: string, currency: string): number | null {
  const explicitPpn = /\bppn\s*[:=]\s*(?:rp\.?\s*)?(\d[\d.,]*)/i.exec(line);
  if (explicitPpn) {
    const parsed = parseLocaleMoney(explicitPpn[1]!, currency);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const withoutPct = line.replace(/\b\d+(?:[.,]\d+)?\s*%/g, " ");
  const m = /\b(?:ppn|p\.?\s*rest|pb[1il]|pajak|tax|vat|hst|gst|sst)\b[^0-9]{0,12}(\d[\d.,]*)/i.exec(withoutPct);
  if (!m) return null;
  const parsed = parseLocaleMoney(m[1]!, currency);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function extractMultiColumnItem(
  line: string,
  currency: string,
): { rawName: string; quantity: number; unitPrice: number; lineTotal: number } | null {
  // Normalize spaces around thousand separators first
  const norm = line
    .replace(/(\d)\s*([.,])\s+(\d{3})\b/g, "$1$2$3")
    .replace(/(\d)\s+([.,])\s*(\d{3})\b/g, "$1$2$3")
    .replace(/[’']/g, ",")
    .replace(/\*+$/, "")
    .replace(/-+$/, "")
    .trim();

  // Pattern A: "<name> <qty> <unit_price> <line_total>" (Indomaret, Alfagift)
  const col4 = /^(.+?)\s+(\d{1,3})\s+((?:Rp\.?|IDR)?\s*\d[\d.,]*)\s+((?:Rp\.?|IDR)?\s*\d[\d.,]*)$/i.exec(norm);
  if (col4) {
    const rawName = col4[1]!.replace(/^[^a-zA-Z0-9]+/, "").trim();
    const qty = Number(col4[2]);
    const unit = parseLocaleMoney(col4[3]!, currency);
    const total = parseLocaleMoney(col4[4]!, currency);
    if (
      rawName.length >= 2 &&
      /[a-zA-Z]{2,}/.test(rawName) &&
      qty >= 1 &&
      qty <= 100 &&
      Number.isFinite(unit) &&
      Number.isFinite(total) &&
      unit > 0 &&
      total > 0 &&
      Math.abs(qty * unit - total) <= (currency === "IDR" ? 100 : 0.05)
    ) {
      return { rawName, quantity: qty, unitPrice: unit, lineTotal: total };
    }
  }

  // Pattern B: Pawoon trailing "<name> x <qty> <price>" (run BEFORE generic 3-col so trailing "x" is stripped cleanly)
  const pawoon = /^(.+?)\s+[xX×]\s*([1-9JIl|]\d?)\s+((?:Rp\.?|IDR)?\s*\d[\d.,]*)$/i.exec(norm);
  if (pawoon) {
    const rawName = pawoon[1]!.replace(/^[^a-zA-Z0-9]+/, "").trim();
    const qtyStr = pawoon[2]!.replace(/[JIl|]/g, "1");
    const qty = Number(qtyStr);
    const total = parseLocaleMoney(pawoon[3]!, currency);
    if (rawName.length >= 3 && qty >= 1 && qty <= 100 && Number.isFinite(total) && total >= 0) {
      return { rawName, quantity: qty, unitPrice: Math.round((total / qty) * 100) / 100, lineTotal: total };
    }
  }

  // Pattern C: "<name> <qty> <line_total>" (Burger King email table, e.g. "MINERAL WATER 2 16,364")
  const col3 = /^(.+?)\s+(\d{1,2})\s+((?:Rp\.?|IDR)?\s*\d[\d.,]*)$/i.exec(norm);
  if (col3) {
    const namePart = col3[1]!.replace(/^[^a-zA-Z0-9]+/, "").trim();
    const qty = Number(col3[2]);
    const total = parseLocaleMoney(col3[3]!, currency);
    const isZeroDec = ["IDR", "JPY", "KRW", "VND"].includes(currency.toUpperCase());
    if (
      namePart.length >= 3 &&
      /[a-zA-Z]{2,}/.test(namePart) &&
      !/\s+[xX×]$/.test(namePart) &&
      !/\b(?:subtotal|total|diskon|ppn|pb[1il]|pajak|tax|delivery|order|tanggal|date|paket\w*\d|qty)\b/i.test(namePart) &&
      qty >= 1 &&
      qty <= 30 &&
      Number.isFinite(total) &&
      (!isZeroDec || total >= 500) &&
      total >= 0
    ) {
      // Guard against "MINERAL WATER 2 16,364" vs "Beli 1 Gratis 1 48,000" where "1" is part of name
      if (!/\bgratis\s*$/i.test(namePart)) {
        return { rawName: namePart, quantity: qty, unitPrice: Math.round((total / qty) * 100) / 100, lineTotal: total };
      }
    }
  }

  return null;
}

function isContinuationLine(line: string): boolean {
  const cleaned = line.replace(/^[^a-zA-Z]+/, "").trim();
  if (cleaned.length < 3 || cleaned.length > 26) return false;
  if (!/^[a-zA-Z][a-zA-Z0-9\s/-]*$/.test(cleaned)) return false;
  if (
    /^(?:subtotal|sudtotal|total|diskon|discount|voucher|promo|pajak|ppn|pb[1il]|tax|ongkos|biaya|parkir|parking|cash|tunai|kembali|gopay|qris|shopeepay|ovo|dana|visa|lunas|terima|closed|tanggal|waktu|order|profile|profil|hubungi|nilai|pesan|kurangi|tanpa|tidak|included|inclusive|harga|metode|status|alamat|diambil|diantar)\b/i.test(
      cleaned,
    )
  ) {
    return false;
  }
  return true;
}

const MODIFIER_START_RE =
  /^(?:(?:\d+\s+)?(?:regular|large|medium|small|tall|grande|venti|iced?|hot|warm|cold|less|more|normal|no|extra|add|upsize|level|pedas|manis|tawar|tanpa|topping|saus|sauce)\b|regular\s*iced|regulariced)/i;

const EXPLICIT_TABLE_HEADER_RE =
  /\b(?:order\s+total[\s-]*order|qty\s+item\s+total|items\s+qty\s+subtotal|rincian\s+pesanan|ringkasan\s+pesanan|pembelian)\b/i;

const SECTION_ANCHOR_RE =
  /\b(?:order\s+total[\s-]*order|qty\s+item\s+total|items\s+qty\s+subtotal|eat\s+in|dine\s+in\s+order|ringkasan\s+pesanan|rincian\s+pesanan|pembelian)\b/i;

export interface ParseOcrResult {
  extraction: ReceiptExtraction;
  provenance: ExtractionProvenance;
}

type TotalCandidateKind = "explicit" | "fuzzy_label" | "math_rescued" | "hero" | "tender";

interface TotalCandidate {
  amount: number;
  priority: number;
  kind: TotalCandidateKind;
  lineIndex: number | null;
}

export function parseReceiptOcrText(rawText: string, fallbackDate: string, hints?: ParseOcrHints): ReceiptExtraction {
  return parseReceiptOcrTextWithProvenance(rawText, fallbackDate, hints).extraction;
}

export function parseReceiptOcrTextWithProvenance(
  rawText: string,
  fallbackDate: string,
  hints?: ParseOcrHints,
): ParseOcrResult {
  const sourceKind = hints?.meanOcrConfidence !== undefined ? "rapid_ocr" : "tesseract_ocr";
  const parsedRows = rawText
    .split(/\r?\n/)
    .map((l, i) => ({
      line: l
        .replace(/\s+/g, " ")
        .replace(/\s*please\s+turn\s+this\s+over\w*/gi, "")
        .replace(/(?:Rp\.?|IDR)\s*\d[\d.,]*(?=(?:Rp\.?|IDR)\s*\d)/gi, "")
        .replace(/(\d)\s*([.,])\s+(\d{3})\b/g, "$1$2$3")
        .replace(/(\d)\s+([.,])\s*(\d{3})\b/g, "$1$2$3")
        .trim(),
      spatial: hints?.spatialRows?.[i] ?? null,
    }))
    .filter((r) => r.line.length > 0);
  const lines = parsedRows.map((r) => r.line);

  const joined = lines.join("\n");
  if (lines.length < 2 || NON_FOOD_HINT.test(joined) || !FOOD_KEYWORDS.test(joined) || looksLikeNonFoodBill(joined)) {
    return {
      extraction: {
        is_food_receipt: false,
        rejection_reason: "Image does not appear to contain a readable food receipt.",
        merchant_name: "",
        platform: "other",
        order_reference: null,
        purchase_local_date: fallbackDate,
        purchase_local_time: null,
        currency: "USD",
        subtotal: 0,
        discount_amount: 0,
        delivery_fee: 0,
        service_fee: 0,
        tax_amount: 0,
        tax_inclusive: false,
        tip_amount: 0,
        total_amount: 0,
        payment_method: null,
        items: [],
        overall_confidence: 0.2,
        extraction_notes: "Rejected by local OCR food-receipt heuristic.",
      },
      provenance: {
        source_kind: sourceKind,
        total_source: "none",
        distinct_total_candidates: 0,
        subtotal_source: "none",
        date_source: "fallback_today",
        pruned_outliers_count: 0,
        pruned_outliers: [],
        tax_inclusive_explicit: false,
        is_summary_only: false,
        used_retry_merge: false,
        mean_ocr_confidence: hints?.meanOcrConfidence ?? null,
        min_critical_box_confidence: null,
      },
    };
  }

  const platform = detectPlatform(joined, {
    isDigitalScreenshot: hints?.isDigitalScreenshot,
    isPdf: hints?.isPdf,
  });
  const currency = detectCurrency(joined);
  const dateInfo = parseDateFromText(joined, fallbackDate, currency);
  const time = parseTimeFromLines(lines);
  const merchantName = detectMerchantName(lines, hints?.headerCandidates);
  let explicitTaxInclusive = TAX_INCLUSIVE_RE.test(joined);
  let taxInclusive = explicitTaxInclusive;

  const pesananIdMatch = /\bpesanan\s*id\s*[:#]?\s*(?:\r?\n\s*)?([A-Z0-9-]{6,28})/i.exec(joined);
  const orderMatch =
    /\b(?:order\s*(?:id|no|number|ref)?|no\.?\s*order(?:\s*\(pengemudi\))?|no\.?\s*nota|transaksi|kode\s+struk|ref\.?)\s*[:#]?\s*([A-Z0-9-]{4,28})/i.exec(
      joined,
    );
  const orderRef = pesananIdMatch?.[1] ?? orderMatch?.[1] ?? null;

  let paymentMethod: string | null = null;
  const fallbackPaymentMatch =
    /\b(GoPayLater|GoPay|GoBiz|ALL\s*[OQ]R|QRIS|OVO|Dana|Tunai|Cash|Visa|Mastercard|Credit\s*Sales?|Credit\s*Card|Debit\s*Card|Apple\s*Pay|ShopeePay|Tik\s*To[kn])\b/i.exec(
      joined,
    );
  if (fallbackPaymentMatch) {
    paymentMethod = normalizePaymentMethod(fallbackPaymentMatch[1]!);
  }

  let subtotal = 0;
  let itemizedDiscount = 0;
  let summaryDiscount = 0;
  let deliveryFee = 0;
  let serviceFee = 0;
  let taxAmount = 0;
  let tipAmount = 0;
  let totalAmount = 0;
  let tenderAmount = 0;
  let sawExplicitSubtotal = false;
  let sawExplicitTotal = false;
  let sawAnyTotalInPass = false;
  let subtotalSource: SubtotalSource = "none";
  let expectNextDiscountAmount = false;
  let expectNextGrandTotal = false;
  let inDeletedSection = false;
  let inItemSection = false;
  let inSummaryZone = false;
  let sawItemSectionHeader = false;
  let skipNextAddressLine = false;
  let activeBundleIdx: number | null = null;
  let lastItemIdx: number | null = null;
  let lastItemLeftX: number | null = null;
  let lastItemTitleX: number | null = null;
  let lastItemContCount = 0;
  let pendingItemName: string | null = null;
  let pendingItemRowIdx = -1;
  let pendingItemLeftX: number | null = null;

  const totalCandidates: TotalCandidate[] = [];
  let items: ReceiptExtraction["items"] = [];
  let itemMetas: ItemSpatialMeta[] = [];
  const pendingUnpricedItems: Array<{ rawName: string; quantity: number; lineIndex: number }> = [];
  const isZeroDec = ["IDR", "JPY", "KRW", "VND"].includes(currency.toUpperCase());

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const rowSpatial = parsedRows[idx]?.spatial ?? null;

    // Skip wrapped street-address continuation line ending in postal code (e.g. Burger King email "Hayam Wuruk, Jakarta, Indonesia, 10130")
    if (skipNextAddressLine) {
      skipNextAddressLine = false;
      if (/\b\d{5}\b/.test(line) && /\b(?:indonesia|jakarta|bandung|surabaya|bekasi|tangerang|depok|medan|makassar|hotel|jl\.?|jalan)\b/i.test(line)) {
        continue;
      }
    }
    if (/\balamat\s+(?:pengiriman|restoran)\b/i.test(line) && !/\b\d{5}\b/.test(line)) {
      skipNextAddressLine = true;
      continue;
    }

    // Handle multi-line "Grand\nTotal 89,500"
    if (expectNextGrandTotal) {
      expectNextGrandTotal = false;
      const gt = extractAmount(line, currency);
      if (gt && gt.amount > 0 && !(isZeroDec && gt.amount < 100)) {
        totalCandidates.push({ amount: gt.amount, priority: 3, kind: "explicit", lineIndex: idx });
        totalAmount = gt.amount;
        sawExplicitTotal = true;
        sawAnyTotalInPass = true;
        inSummaryZone = true;
        pendingItemName = null;
        continue;
      }
    }

    // Track ShopeeFood "Pesanan yang Dihapus" deleted-items block
    if (/pesanan\s+yang\s+dihapus/i.test(line)) {
      inDeletedSection = true;
      lastItemIdx = null;
      pendingItemName = null;
      continue;
    }
    if (inDeletedSection) {
      if (/\b(?:rincian\s+pesanan|pesanan\s+yang\s+diubah|item\s+details|subtotal\s+pesanan)\b/i.test(line)) {
        inDeletedSection = false;
      } else {
        continue;
      }
    }

    // Enter unpriced item section for GoFood ("Pembelian") & Kopi Kenangan ("Aw) Pesanan Total 1 items")
    if (/^(?:[^a-z0-9]{0,5})?(?:pembelian|item\s+details|ringkasan\s+pesanan)\b|\bpesanan\s+total\s+\d+\s+items?\b/i.test(line)) {
      inItemSection = true;
      inSummaryZone = false;
      lastItemIdx = null;
      pendingItemName = null;
      continue;
    }

    // Ignore Pawoon modifiers like "+ Harga (27.500)" or "+ Dada x 1 (0)" (NEVER negative discount!)
    if (/^\+\s*/.test(line)) {
      const modClean = line.replace(/^\+\s*/, "").replace(/\(\s*[\d.,]+\s*\)$/, "").trim();
      if (lastItemIdx !== null && items[lastItemIdx] && modClean.length >= 2 && !/^harga$/i.test(modClean)) {
        items[lastItemIdx]!.modifiers.push(modClean);
      }
      continue;
    }

    // Handle explicit "Grand" split across 2 lines (Burger King email)
    if (/^grand$/i.test(line)) {
      expectNextGrandTotal = true;
      inSummaryZone = true;
      pendingItemName = null;
      continue;
    }

    // ShopeeFood unlabeled total immediately preceding "Sudah termasuk pajak"
    if (/^sudah\s+termasuk\s+pajak$/i.test(line) && !sawAnyTotalInPass && idx > 0) {
      const prevAmt = extractAmount(lines[idx - 1]!, currency);
      if (prevAmt && prevAmt.amount > 0) {
        totalCandidates.push({ amount: prevAmt.amount, priority: 2, kind: "explicit", lineIndex: idx - 1 });
        totalAmount = prevAmt.amount;
        sawExplicitTotal = true;
        sawAnyTotalInPass = true;
        inSummaryZone = true;
      }
      continue;
    }

    // Inline Indomaret "PPN : DPP= 33,545 PPN= 3,355"
    if (/\bdpp\s*=/i.test(line) && /\bppn\s*=/i.test(line)) {
      const taxVal = extractInlineTaxAmount(line, currency);
      if (taxVal) taxAmount = taxVal;
      inSummaryZone = true;
      pendingItemName = null;
      continue;
    }

    // Pure informational inclusive-tax/tip-suggestion footer lines (skip itemization)
    if (
      /\b(?:inclusive\s+tax|tax\s+included|harga\s+yang\s+tertera\s+sudah\s+termasuk|harga\s+sudah\s+termasuk|termasuk\s+ppn|taxable\s*:?|net\s+sales\b|suggested\s+tips?)\b/i.test(
        line,
      ) ||
      /^\d{1,2}%\s*=\s*(?:Rp\.?|\$|RM\.?)?\s*\d/i.test(line)
    ) {
      if (/\b(?:net\s+sales|suggested\s+tips?|taxable)\b/i.test(line)) inSummaryZone = true;
      pendingItemName = null;
      continue;
    }

    // Skip ShopeeFood order-edit/refund header summary lines
    if (/\b(?:jumlah\s+bayar\s+sebelumnya|perubahan\s+harga|tambahan\s+biaya\s+pelanggan|pengembalian\s+dana|estimasi\s+pengembalian|before\s+rounding|ttl\s+makanan|ttl\s+minuman|bayar\s+pakai\s+|id\s+transaksi|pan\s+merchant|pan\s+pelanggan|id\s+terminal|sumber\s+dana|kantong\s+utama|heart\s+point|total\s+tips)\b/i.test(line)) {
      lastItemIdx = null;
      pendingItemName = null;
      continue;
    }

    // Indomaret "ANDA HEMAT : 1,200" (savings note, not deducted again from total if harga jual already net)
    if (/\banda\s+hemat\b/i.test(line)) {
      const saved = extractAmount(line, currency);
      if (saved && saved.amount > 0 && summaryDiscount === 0 && itemizedDiscount === 0) {
        summaryDiscount = saved.amount;
      }
      pendingItemName = null;
      continue;
    }

    // Skip GrabFood billing-section headers cleanly (resetting summary state before items begin)
    if (/^(?:detail\s+tagihan|detail\s+pembayaran\s*:?\s*jumlah:?)$/i.test(line)) {
      if (items.length === 0) inSummaryZone = false;
      pendingItemName = null;
      lastItemIdx = null;
      continue;
    }

    // Multi-line summary extraction
    const extracted = extractAmount(line, currency);

    // 1. Tax FIRST (before Total!) so "Total Tax: $3.84" and "TOTAL INCLUDES 6% GST" never overwrite Total
    if (
      /\b(?:total\s+(?:tax(?:es)?|gst|vat|sst|hst)|sales\s+tax|tax(?:es)?|termasuk\s+pajak|pajak|p\.?\s*rest|pb[1il]|ppn|vat|gst|hst|sst|total\s+includes\s+\d+%?\s*(?:gst|tax|vat|sst))\b/i.test(
        line,
      ) &&
      !/\b(?:tax\s+invoice|take\s*out\s+total)\b/i.test(line) &&
      !/\btotal\s*\(?\s*(?:incl?\.?|including|termasuk)\s*(?:tax|gst|vat|sst|pb[1il]|ppn|pajak)\s*\)?/i.test(line) &&
      !/\b(?:gst|s\.?\s*tax)\s*(?:id|ref|reg|n[o0]\.?|-)\b/i.test(line) &&
      !/\b(?:chk|tbl|tb1|table|check)\b.*\bgst\s+\d+\b/i.test(line) &&
      !(currency === "USD" && /\bgst\s+\d{1,2}\b/i.test(line)) &&
      !/\b(?:qty|desc|deecription|description|price|item)\b.*\btax\b/i.test(line)
    ) {
      activeBundleIdx = null;
      lastItemIdx = null;
      pendingItemName = null;
      if (items.length > 0 || sawExplicitSubtotal) inSummaryZone = true;
      const taxVal = extracted?.amount ?? extractInlineTaxAmount(line, currency);
      if (taxVal && taxVal > 0 && !isRegistrationTaxLine(line, taxVal, currency)) {
        // Post-total GST breakdown tables (e.g. Nando's) are already included in subtotal/total
        if (sawAnyTotalInPass && subtotal > 0 && Math.abs(subtotal - totalAmount) <= (isZeroDec ? 100 : 0.05)) {
          taxInclusive = true;
          if (taxAmount === 0) taxAmount = taxVal;
        } else if (!/\btotal\s+includes\s+\d+%?\s*(?:gst|tax|vat|sst)\b/i.test(line) || taxAmount === 0) {
          taxAmount += taxVal;
        }
      }
      continue;
    }
    if (currency === "CAD" && /^ish\s+\d+\.\d{2}$/i.test(line)) {
      if (extracted) taxAmount += extracted.amount;
      if (items.length > 0 || sawExplicitSubtotal) inSummaryZone = true;
      continue;
    }

    // 2. Subtotal / Sudtotal / Subtotal Pesanan / Harga / Harga Jual / Penang "ITEMS: 12 590,000" / "Counter-Take Out 2.00"
    if (
      /\b(?:sub\s*-?\s*tota\s*[l1\]|)](?=$|[\s:.,;])|sudtotal\b|harga\s+jual\b|counter[\s-]*take\s*out\b)\b/i.test(line) ||
      /^harga\s+(?:rp\.?\s*)?\d/i.test(line) ||
      /^items?\s*:\s*\d+\s+(?:rp\.?|rm\.?|\$)?\s*\d/i.test(line) ||
      /^total\s+items?\s*:?\s*(?:rp\.?|rm\.?|\$)?\s*\d/i.test(line)
    ) {
      activeBundleIdx = null;
      lastItemIdx = null;
      pendingItemName = null;
      inItemSection = false;
      expectNextDiscountAmount = false;
      if (extracted && extracted.amount > 0) {
        if (!/\bi[sS]{2,}go/i.test(line)) {
          const isPostTotalHargaJual = /\bharga\s+jual\b/i.test(line) && sawAnyTotalInPass && items.length > 0;
          const curItemsSum = isPostTotalHargaJual ? items.reduce((acc, it) => acc + it.line_total, 0) : 0;
          const curDisc = isPostTotalHargaJual ? (summaryDiscount > 0 ? summaryDiscount : itemizedDiscount) : 0;
          const itemsAlreadyEqualTotal =
            isPostTotalHargaJual && Math.abs(curItemsSum - curDisc - totalAmount) <= (isZeroDec ? 100 : 0.05);

          // Do not let a post-total running "Sub Total: 69.25" overwrite pre-tax "Sub Total: 63.75" (Grand Lux Cafe)
          if (
            sawExplicitSubtotal &&
            taxAmount > 0 &&
            summaryDiscount === 0 &&
            itemizedDiscount === 0 &&
            Math.abs(subtotal + taxAmount - extracted.amount) <= (isZeroDec ? 100 : 0.05)
          ) {
            totalCandidates.push({ amount: extracted.amount, priority: 2, kind: "math_rescued", lineIndex: idx });
          } else if (!itemsAlreadyEqualTotal) {
            subtotal = extracted.amount;
            sawExplicitSubtotal = true;
            subtotalSource = "explicit";
          }
          inSummaryZone = true;
        }
      }
      continue;
    }

    // 3. Total (BEFORE timestamp skip so Aloha/Micros "06/02 2:44pTOTAL: 39.18" parses cleanly!)
    const isTotalInclTax = /\btotal\s*\(?\s*(?:incl?\.?|including|termasuk)\s*(?:tax|gst|vat|sst|pb[1il]|ppn|pajak)\s*\)?/i.test(line);
    if (
      isTotalInclTax ||
      (/(?:^|[\s\d:/ampAMP.-])(?:(?:grand\s*)?tota[l1\]|)](?:\s+(?:pembayaran|harga|tagihan|bayar|belanja|pesanan|paid|due|rounded|inc\.?\s*tax|\(termasuk\s+pajak\)))?|(?:order\s+)?balance\s+due|amount\s+due|amt\s+due|check\s+total|net\s+total|take\s*out\s+total(?:\s*\([^)]*\))?|tl(?=\s*[:.]?\s*[·•RpRM$]?\s*\d)|grand(?=\s+(?:rp\.?\s*)?\d)|paid(?=\s+(?:rp\.?\s*)?\d)|amount\s*paid|jumlah\s+akhir\s+yang\s+harus\s+dibayar|grand\s+jumlah|total\s+keseluruhan|pies)\b/i.test(
        line,
      ) &&
        !/total\s*(?:order|diskon|discount|tax|taxes|gst|vat|sst|hst|tips?|change|payments?|items?|\d+\s+items?|pendapatan|includes\s+\d+%?)/i.test(line)) ||
      /^jumlah\s+(?:rp\.?\s*)?\d/i.test(line)
    ) {
      activeBundleIdx = null;
      lastItemIdx = null;
      pendingItemName = null;
      inItemSection = false;
      expectNextDiscountAmount = false;
      if (isTotalInclTax) {
        taxInclusive = true;
        explicitTaxInclusive = true;
      }
      if (items.length > 0 || sawExplicitSubtotal) inSummaryZone = true;
      if (extracted && extracted.amount > 0 && !(isZeroDec && extracted.amount < 100)) {
        if (/^total\s+pesanan\b/i.test(line)) {
          subtotal = extracted.amount;
          sawExplicitSubtotal = true;
          subtotalSource = "explicit";
          inSummaryZone = true;
        } else {
          const priority =
            isTotalInclTax ||
            // Multi-section invoices ("Jumlah" per section, then "Grand Jumlah") must take the grand line.
            /\b(?:grand\s*(?:total|jumlah)|total\s+keseluruhan|balance\s+due|amount\s+due|total\s+due|take\s*out\s+total|net\s+total|total\s+pembayaran|total\s+bayar|total\s+belanja)\b/i.test(line)
              ? 3
              : 2;
          totalCandidates.push({ amount: extracted.amount, priority, kind: "explicit", lineIndex: idx });
          totalAmount = extracted.amount;
          sawExplicitTotal = true;
          sawAnyTotalInPass = true;
          if (items.length > 0 || sawExplicitSubtotal) inSummaryZone = true;
        }
      } else if (!extracted && /^(?:grand\s*)?total\s*:?$/i.test(line) && idx > 0) {
        const prevLine = lines[idx - 1]!.trim();
        if (/^(?:Rp\.?|RM\.?|\$|€|£)\s*\d[\d.,]*$/i.test(prevLine)) {
          const prevAmt = parseLocaleMoney(prevLine, currency);
          if (Number.isFinite(prevAmt) && prevAmt > 0 && !(isZeroDec && prevAmt < 100)) {
            totalCandidates.push({ amount: prevAmt, priority: 2, kind: "explicit", lineIndex: idx - 1 });
            totalAmount = prevAmt;
            sawExplicitTotal = true;
            sawAnyTotalInPass = true;
            if (items.length > 0 || sawExplicitSubtotal) inSummaryZone = true;
          }
        }
      }
      continue;
    }

    // 4. Total Diskon (summary discount takes precedence over itemized Disc. lines to prevent double counting)
    if (/\btotal\s+(?:diskon|discount)\b/i.test(line)) {
      activeBundleIdx = null;
      lastItemIdx = null;
      pendingItemName = null;
      if (items.length > 0 || sawExplicitSubtotal) inSummaryZone = true;
      if (extracted && extracted.amount > 0) {
        summaryDiscount = extracted.amount;
      }
      expectNextDiscountAmount = false;
      continue;
    }

    // 5. Individual Discount / Voucher / Promo / Coupon / Points / KOTA HEMAT lines
    if (
      /\b(?:discount|scount|piscoun|diskon|oiskon|disc\.?|coupon(?:\s+discount)?|promo|voucher|savings?|kenangan\s+points?|koin\s+shopee|kota\s+hemat)\b/i.test(
        line,
      ) ||
      (inSummaryZone &&
        /^[A-Z0-9_-]{8,32}\b/.test(line.trim()) &&
        /(?:DISKON|DISCOUNT|PROMO|VOUCHER|HEMAT|CASHBACK)/i.test(line))
    ) {
      activeBundleIdx = null;
      lastItemIdx = null;
      pendingItemName = null;
      if (/\b(?:dapatkan|eksklusif|max\s+(?:idr|tor)|promo\s+fore|raih\s+diskon|diskon\s+s\.d\.|khusus\s+peng|untuk\s+\d+x\s+transaksi|receive\s+a|upon\s+survey|e-coupon|visit\s+www\.|survey\s+code)\b/i.test(line)) {
        continue;
      }
      if (extracted && extracted.amount > 0) {
        if (isZeroDec && extracted.amount < 100) continue;
        itemizedDiscount += extracted.amount;
        expectNextDiscountAmount = false;
      } else if (!sawAnyTotalInPass && /\b(?:discount|scount|diskon|disc\.?|coupon)\b/i.test(line)) {
        expectNextDiscountAmount = true;
      }
      continue;
    }

    // 6. Delivery / Service Charge / Packaging / Parking / Rounding / Tip / Gratuity
    if (
      !extracted?.isNegative &&
      /\b(?:ongkos\s+kirim|biaya\s+pengiriman|biaya\s+pengantaran|biaya\s+penanganan\s+dan\s+pengiriman|delivery\s*fee|ongkir|shipping\s*fee)\b|^delivery\b/i.test(line)
    ) {
      activeBundleIdx = null;
      lastItemIdx = null;
      pendingItemName = null;
      if (extracted) deliveryFee += extracted.amount;
      continue;
    }
    if (
      /\b(?:biaya\s+pemesanan|biaya\s+layanan|biaya\s+kemasan|biaya\s+parkir|biaya\s+penanganan|biaya\s+bungkus|service\s*(?:fee|charge|chg)|surcharge|svc(?:\s*chg)?|platform\s*fee|app\s*fee|order\s*fee|(?:restaurant\s+)?packaging\s*(?:fee|charge)|pembulatan|rounding)\b/i.test(
        line,
      ) ||
      /(?:^|\s)sc\s*:\s*/i.test(line) ||
      ((inSummaryZone || /^(?:service|servis)(?:\s*\d+%?)?\s*:?\s*(?:rp\.?|rm\.?|idr|\$)?\s*\d/i.test(line)) &&
        /\b(?:service|servis)\b/i.test(line) &&
        !/\b(?:food\s+services?|customer\s+service|layanan\s+konsumen)\b/i.test(line)) ||
      (inSummaryZone && extracted && extracted.amount > 0 && /^(?:carry[\s-]*out|take[\s-]*out|take[\s-]*away|to[\s-]*go)\b/i.test(line))
    ) {
      activeBundleIdx = null;
      lastItemIdx = null;
      pendingItemName = null;
      if (items.length > 0 || sawExplicitSubtotal) inSummaryZone = true;
      if (extracted) {
        serviceFee += extracted.isNegative ? -extracted.amount : extracted.amount;
      }
      continue;
    }
    if (/\b(?:tip|tips|gratuity)\b/i.test(line) && !/\bsuggested\s+tips\b/i.test(line)) {
      activeBundleIdx = null;
      lastItemIdx = null;
      pendingItemName = null;
      if (items.length > 0 || sawExplicitSubtotal) inSummaryZone = true;
      if (extracted && extracted.amount > 0) tipAmount += extracted.amount;
      continue;
    }

    // 7. Payment tender lines (capture method + fallback total; never itemize)
    if (
      /\b(?:gopaylater|gopay|[g6h]obiz|ovo|dana|qris|all\s*[oq]r|credit\s*sales?|credit\s*card|mode\s*livery|debit(?:\s+kredit)?|cc\s+(?:bri|bca|mandiri|bni)|visa|mastercard|apple\s*pay|shopeepay|tunai|bayar|cash(?:\s+tender(?:ed)?|\s+payment)?|kembal[il]an?|kemball|change(?:\s+due)?|payment|tender\s*:|total\s+payments?|metode\s*pembayaran|tik\s*to[kn])\b/i.test(
        line,
      )
    ) {
      activeBundleIdx = null;
      lastItemIdx = null;
      pendingItemName = null;
      if (items.length > 0 || sawExplicitSubtotal) inSummaryZone = true;
      const pm = normalizePaymentMethod(line);
      if (pm && !paymentMethod) paymentMethod = pm;
      if (
        extracted &&
        extracted.amount > 0 &&
        !(isZeroDec && extracted.amount < 100) &&
        !/\b(?:kembal[il]an?|kemball|change(?:\s+due)?)\b/i.test(line)
      ) {
        tenderAmount = Math.max(tenderAmount, extracted.amount);
      }
      continue;
    }

    // Track explicit Zone-2 item-table header transitions before metadata skips (Zone-1 fence)
    if (!sawItemSectionHeader && SECTION_ANCHOR_RE.test(line)) {
      const isExplicitTableHeader = EXPLICIT_TABLE_HEADER_RE.test(line);
      sawItemSectionHeader = true;
      if (isExplicitTableHeader && items.length > 0) {
        const keepItems: ReceiptExtraction["items"] = [];
        const keepMetas: ItemSpatialMeta[] = [];
        for (let k = 0; k < items.length; k++) {
          const it = items[k]!;
          const m = itemMetas[k]!;
          const srcLine = lines[m.lineIndex] ?? "";
          const hasExplicitQtyPrefix = /^\d+\s*[xX×]\s+/.test(srcLine);
          if (it.category === "other" && !hasExplicitQtyPrefix) continue;
          keepItems.push(it);
          keepMetas.push(m);
        }
        items = keepItems;
        itemMetas = keepMetas;
        lastItemIdx = items.length > 0 ? items.length - 1 : null;
      }
    }

    // Skip OCR-mangled colon metadata lines (e.g. "Kastr: Calwahning Aini") and non-item divider headers
    if (
      isFuzzyMetadataLabel(line) ||
      /\bitem\s+y(?:an)?g\s+tidak\b|\b(?:d?ine|ie)\s+in\s+order\b|\border\s+total[\s-]*order\s*:?/i.test(line)
    ) {
      lastItemIdx = null;
      activeBundleIdx = null;
      pendingItemName = null;
      pendingItemRowIdx = -1;
      pendingItemLeftX = null;
      continue;
    }

    // Skip non-item metadata, phone, barcode, date/timestamp, WiFi, & UI chrome lines
    if (
      /\b\d{1,2}:\d{2}(?::\d{2})?\b/.test(line) ||
      /\b\d{1,2}\/\d{1,2}\/(?:20)?\d{2}\b/.test(line) ||
      /\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/.test(line) ||
      /\b\d{11,}\b/.test(line) ||
      /^[A-Za-z][A-Za-z\s.-]{1,24},\s*\d{5}$/.test(line) ||
      /\b(?:tel[i#:p]?|phone|fax|npwp|whatsapp|store#|trans#|ks#|order\s*(?:id|no|number|#)|no\.?\s*nota|total\s*order|bumi\s*berkah|gedung|plaza|download|terima\s*kasih|nama\s*kasir|kasir\s*:|server\s*:|ignore\s+previous|system\s*:|exactitude|checked\s+for\s+accuracy|bag\s*\/\s*sac|commande|prepared\s+by|welcome\s+to|instagram|password\s*wifi|layanan\s+konsumen|app\s*store|play\s*store|connect\s+with\s+us|closed\s+[a-z]{3,9}\s+\d|alamat\s+pengiriman|alamat\s+restoran|diambil\s+dari|diantar\s*[*•]|hubungi\s+grab|nilai\s*&?\s*tip|pesan\s+ini\s+lagi|nggak\s+minta|tanpa\s+alat|siap\s+dijemput|driver\s+sebentar|maks\s+kirim|status\s+order|ref\.?\s*s-|gst\s+(?:id|ref|reg)|co\.?\s*reg|certified\s+since|item\s+count|ticket\s*#)\b/i.test(
        line,
      )
    ) {
      pendingItemName = null;
      continue;
    }

    // 8. Standalone negative or deferred discount amount
    if (extracted && (extracted.isNegative || (!sawAnyTotalInPass && expectNextDiscountAmount && !isAlphaRich(extracted.prefixText)))) {
      if (extracted.amount > 0) {
        if (/^[-−]\s*(?:rp|idr)/i.test(line) && items.length === 0 && !sawAnyTotalInPass && extracted.amount >= 1000) {
          totalCandidates.push({ amount: extracted.amount, priority: 1, kind: "hero", lineIndex: idx });
          totalAmount = extracted.amount;
          sawAnyTotalInPass = true;
        } else {
          itemizedDiscount += extracted.amount;
        }
      }
      expectNextDiscountAmount = false;
      activeBundleIdx = null;
      lastItemIdx = null;
      pendingItemName = null;
      continue;
    }

    // Skip OCR-mangled summary labels or known non-food header/status/geo lines via Indonesian receipt domain bank
    const fuzzyLabelCandidate = extracted ? extracted.prefixText : line;
    const bankLabel = classifySummaryLabel(fuzzyLabelCandidate);
    if (
      SUMMARY_CORRUPT_LABEL_RE.test(line) ||
      HEADER_SKIP_PATTERN.test(line) ||
      bankLabel === "tender" ||
      bankLabel === "info" ||
      (extracted &&
        (bankLabel === "subtotal" || bankLabel === "total" || bankLabel === "tax" || bankLabel === "discount" || bankLabel === "tip"))
    ) {
      if (extracted && extracted.amount > 0 && !(isZeroDec && extracted.amount < 100)) {
        if (bankLabel === "subtotal" && !sawExplicitSubtotal) {
          subtotal = extracted.amount;
          sawExplicitSubtotal = true;
          subtotalSource = "explicit";
          inSummaryZone = true;
        } else if (bankLabel === "total" && !sawAnyTotalInPass) {
          totalCandidates.push({ amount: extracted.amount, priority: 1, kind: "fuzzy_label", lineIndex: idx });
          totalAmount = extracted.amount;
          sawAnyTotalInPass = true;
          if (items.length > 0 || sawExplicitSubtotal) inSummaryZone = true;
        } else if (bankLabel === "tax" && taxAmount === 0 && !isRegistrationTaxLine(line, extracted.amount, currency)) {
          taxAmount = extracted.amount;
          inSummaryZone = true;
        } else if (bankLabel === "discount" && summaryDiscount === 0) {
          summaryDiscount = extracted.amount;
          inSummaryZone = true;
        } else if (bankLabel === "tip") {
          tipAmount += extracted.amount;
          inSummaryZone = true;
        } else if (bankLabel === "tender") {
          tenderAmount = Math.max(tenderAmount, extracted.amount);
          inSummaryZone = true;
        }
      }
      lastItemIdx = null;
      pendingItemName = null;
      continue;
    }

    // Zone 3 Gate: recover short OCR-garbled total lines (e.g. "oe 89,500") matching computed total, otherwise never itemize
    if (inSummaryZone) {
      if (extracted && extracted.amount > 0 && sawExplicitSubtotal && !sawAnyTotalInPass) {
        const shortLabel = extracted.prefixText.replace(/^[^a-zA-Z0-9]+/, "").trim();
        if (shortLabel.length >= 1 && shortLabel.length <= 3) {
          const discSoFar = summaryDiscount > 0 ? summaryDiscount : itemizedDiscount;
          const expectedTot = subtotal - discSoFar + deliveryFee + Math.max(0, serviceFee) + (taxInclusive ? 0 : taxAmount) + tipAmount;
          if (Math.abs(expectedTot - extracted.amount) <= (isZeroDec ? 100 : 0.05)) {
            totalCandidates.push({ amount: extracted.amount, priority: 1, kind: "math_rescued", lineIndex: idx });
            totalAmount = extracted.amount;
            sawAnyTotalInPass = true;
          }
        }
      }
      lastItemIdx = null;
      pendingItemName = null;
      continue;
    }

    if (isZone1MetadataLine(line)) {
      pendingItemName = null;
      continue;
    }
    if (isNonFoodGeoOrBoilerplate(line) && !/burger|chicken|ayam|bebek|kopi|coffee|tea|teh|nasi|mie|bakso|pizza|udon|ramen|risol|cireng|bakwan/i.test(line)) {
      lastItemIdx = null;
      pendingItemName = null;
      continue;
    }

    // 8b. 2-line POS pricing completion (Moka Dapur Cianjur, Fore Coffee, Kasir Pintar Chicken Planet, CORD, wrapped GrabFood item)
    if (pendingItemName) {
      const pricing = extractStandalonePricingLine(line, currency, true);
      if (pricing) {
        if (pricing.lineTotal === 0 && /^[>+-]\s*/.test(pendingItemName) && lastItemIdx !== null && items[lastItemIdx]) {
          items[lastItemIdx]!.modifiers.push(pendingItemName.replace(/^[>+\-\s]+/, "").trim());
        } else {
          const rawPending = pendingItemName.replace(/^[>+\-*•·\s]+/, "").trim();
          const qtyPrefix = pricing.quantity === 1 ? /^(\d{1,3})\s*[xX×]\s+(.+)$/.exec(rawPending) : null;
          const qty = qtyPrefix ? Number(qtyPrefix[1]) : pricing.quantity;
          const cleanName = (qtyPrefix ? qtyPrefix[2]! : rawPending).trim();
          const unitPrice = qtyPrefix ? Math.round((pricing.lineTotal / qty) * 100) / 100 : pricing.unitPrice;
          if (cleanName.length >= 2 && !(isZeroDec && pricing.lineTotal > 0 && pricing.lineTotal < 100)) {
            const enriched = enrichFoodItem(cleanName);
            items.push({
              raw_name: cleanName,
              canonical_name: enriched.canonical_name,
              category: enriched.category,
              food_tags: enriched.food_tags,
              quantity: qty,
              unit_price: unitPrice,
              line_total: pricing.lineTotal,
              modifiers: [],
              confidence: pricing.lineTotal === 0 ? 0.78 : 0.86,
            });
            itemMetas.push({
              lineIndex: idx,
              leftX: pendingItemLeftX ?? rowSpatial?.leftX ?? null,
              aboveItemAnchor: !sawItemSectionHeader,
              hasColonLabel: isFuzzyMetadataLabel(cleanName),
            });
            lastItemIdx = items.length - 1;
            lastItemLeftX = pendingItemLeftX ?? rowSpatial?.leftX ?? null;
            lastItemTitleX = pendingItemLeftX ?? rowSpatial?.leftX ?? null;
            lastItemContCount = 0;
            activeBundleIdx = BUNDLE_PATTERN.test(cleanName) || /\s[&+]\s/.test(cleanName) ? lastItemIdx : null;
          }
        }
        pendingItemName = null;
        pendingItemRowIdx = -1;
        pendingItemLeftX = null;
        continue;
      }
    }

    // 9. Multi-column item patterns first (Indomaret/Alfagift 4-col, BK 3-col, Pawoon trailing "x 1")
    const multi = extractMultiColumnItem(line, currency);
    if (multi) {
      const enriched = enrichFoodItem(multi.rawName);
      items.push({
        raw_name: multi.rawName,
        canonical_name: enriched.canonical_name,
        category: enriched.category,
        food_tags: enriched.food_tags,
        quantity: multi.quantity,
        unit_price: multi.unitPrice,
        line_total: multi.lineTotal,
        modifiers: [],
        confidence: 0.85,
      });
      itemMetas.push({
        lineIndex: idx,
        leftX: rowSpatial?.leftX ?? null,
        aboveItemAnchor: !sawItemSectionHeader,
        hasColonLabel: isFuzzyMetadataLabel(multi.rawName),
      });
      lastItemIdx = items.length - 1;
      lastItemLeftX = rowSpatial?.leftX ?? null;
      lastItemTitleX = rowSpatial?.leftX ?? null;
      lastItemContCount = 0;
      activeBundleIdx = BUNDLE_PATTERN.test(multi.rawName) || /\s[&+]\s/.test(multi.rawName) ? lastItemIdx : null;
      pendingItemName = null;
      pendingItemRowIdx = -1;
      pendingItemLeftX = null;
      expectNextDiscountAmount = false;
      continue;
    }

    // 10. Lines with no extracted price (or bare trailing qty < 100 inside GoFood/Kopi Kenangan unpriced item sections)
    const isUnpricedTrailingQty =
      inItemSection &&
      extracted !== null &&
      currency === "IDR" &&
      extracted.amount > 0 &&
      extracted.amount < 100 &&
      !/\b(?:rp|idr)\b/i.test(line);
    if (!extracted || isUnpricedTrailingQty) {
      // Unpriced item inside GoFood Pembelian / Kopi Kenangan Pesanan section (with or without trailing qty)
      const unpricedQty = /^(?:[A-Za-z]{1,2}\s+)?(\d+)\s*[xX×]\s+([A-Za-z].{2,60})$/.exec(line);
      const unpricedTrailing = /^([A-Za-z][A-Za-z0-9\s-]{3,55})\s+(\d{1,2})$/.exec(line);
      if (inItemSection && (unpricedQty || unpricedTrailing)) {
        const qty = Number(unpricedQty ? unpricedQty[1] : unpricedTrailing![2]);
        const name = (unpricedQty ? unpricedQty[2]! : unpricedTrailing![1]!).trim();
        if (qty >= 1 && qty <= 20 && !HEADER_SKIP_PATTERN.test(name) && !SUMMARY_CORRUPT_LABEL_RE.test(name)) {
          pendingUnpricedItems.push({ rawName: name, quantity: qty, lineIndex: idx });
          continue;
        }
      }
      if (
        inItemSection &&
        !extracted &&
        !/\b(?:tanpa\s+alat|detail\s+pembayaran|catatan|alamat|nggak\s+minta|download|bantuan)\b/i.test(line) &&
        !HEADER_SKIP_PATTERN.test(line) &&
        !SUMMARY_CORRUPT_LABEL_RE.test(line) &&
        !isNonFoodGeoOrBoilerplate(line) &&
        /[a-zA-Z]{3,}/.test(line)
      ) {
        pendingUnpricedItems.push({ rawName: line.trim(), quantity: 1, lineIndex: idx });
        continue;
      }

      // If next line is a standalone 2-line POS or currency-only pricing row (e.g. "1x @4.000 4.000" or "Rp 46200"), queue this line as an item
      if (!inItemSection && !inSummaryZone && idx + 1 < lines.length && extractStandalonePricingLine(lines[idx + 1]!, currency, true) && isPotentialPendingItemName(line)) {
        pendingItemName = line.trim();
        pendingItemRowIdx = idx;
        pendingItemLeftX = rowSpatial?.leftX ?? null;
        continue;
      }

      // 2D indentation-aware modifier & combo sub-line routing (with outdent/gap guard)
      if (lastItemIdx !== null && items[lastItemIdx]) {
        const medH = hints?.medianHeight ?? 0;
        const isOutdented = Boolean(
          rowSpatial && medH > 0 && lastItemLeftX !== null && rowSpatial.leftX < lastItemLeftX - medH * 0.8,
        );
        const hasLargeGap = Boolean(rowSpatial && medH > 0 && rowSpatial.yGapFromPrev > medH * 0.65);
        if (isOutdented || hasLargeGap) {
          lastItemIdx = null;
          activeBundleIdx = null;
        } else {
          const targetItem = items[lastItemIdx]!;
          const isIndentedSubline = Boolean(
            rowSpatial && medH > 0 && lastItemTitleX !== null && rowSpatial.leftX >= lastItemTitleX + medH * 0.55,
          );
          const isModifierLine =
            isIndentedSubline ||
            (activeBundleIdx !== null && (BUNDLE_MODIFIER_FOOD.test(line) || MODIFIER_START_RE.test(line))) ||
            (activeBundleIdx !== null && targetItem.modifiers.length > 0 && isContinuationLine(line) && !pendingItemName);

          if (
            isModifierLine &&
            !HEADER_SKIP_PATTERN.test(line) &&
            !isFuzzyMetadataLabel(line) &&
            !isNonFoodGeoOrBoilerplate(line)
          ) {
            const cleanedMod = line
              .replace(/^[^a-zA-Z0-9]+\s*/, "")
              .replace(/^[1I]\s+(?=[A-Za-z])/, "")
              .trim();
            if (cleanedMod.length >= 3) {
              const startsNewMod =
                MODIFIER_START_RE.test(cleanedMod) ||
                /^\d+\s+[A-Za-z]/.test(line) ||
                targetItem.modifiers.length === 0;
              if (startsNewMod && targetItem.modifiers.length < 8) {
                targetItem.modifiers.push(cleanedMod);
              } else if (targetItem.modifiers.length > 0) {
                const prevIdx = targetItem.modifiers.length - 1;
                targetItem.modifiers[prevIdx] = `${targetItem.modifiers[prevIdx]} ${cleanedMod}`.trim();
              }
              if (targetItem.category === "other" || targetItem.category === "combo") {
                const enriched = enrichFoodItem(`${targetItem.raw_name} ${targetItem.modifiers.join(" ")}`);
                targetItem.canonical_name = enriched.canonical_name;
                targetItem.category = enriched.category;
                targetItem.food_tags = enriched.food_tags;
              }
            }
            continue;
          }
        }
      }

      // Append wrapped 2-line food name continuations (capped at 1 line so modifiers never snowball into raw_name)
      if (lastItemIdx !== null && items[lastItemIdx] && isContinuationLine(line) && !pendingItemName && lastItemContCount < 1) {
        const prev = items[lastItemIdx]!;
        const nextRaw = `${prev.raw_name} ${line.replace(/^[^a-zA-Z0-9]+/, "").trim()}`.trim();
        const enriched = enrichFoodItem(nextRaw);
        prev.raw_name = nextRaw;
        prev.canonical_name = enriched.canonical_name;
        prev.category = enriched.category;
        prev.food_tags = enriched.food_tags;
        lastItemContCount++;
        continue;
      }

      // Queue unpriced item name for possible 2-line POS pricing or wrapped "&" combo merge on the next line
      if (!inItemSection && !inSummaryZone && isPotentialPendingItemName(line)) {
        pendingItemName = line.trim();
        pendingItemRowIdx = idx;
        pendingItemLeftX = rowSpatial?.leftX ?? null;
      }
      continue;
    }

    // Wrapped multi-line item header merge (e.g. "1x 1 ButterscotchS Latte &" + "1 Buttercream Latte Rp 66.000")
    const medHForMerge = hints?.medianHeight ?? 0;
    const canMergePendingHeader =
      Boolean(pendingItemName) &&
      pendingItemRowIdx === idx - 1 &&
      (/(?:[&+]|,\s*|\b(?:with|w\/|and|dan))$/i.test(pendingItemName!) || /^\d+\s*[xX×]\s+\S/.test(pendingItemName!)) &&
      (!rowSpatial || !medHForMerge || rowSpatial.yGapFromPrev <= medHForMerge * 0.85);
    const mergedLeftX = canMergePendingHeader ? (pendingItemLeftX ?? rowSpatial?.leftX ?? null) : (rowSpatial?.leftX ?? null);
    const mergedTitleX = rowSpatial?.leftX ?? mergedLeftX;
    const mergedPrefixText = canMergePendingHeader ? `${pendingItemName!} ${extracted.prefixText}`.trim() : extracted.prefixText;

    pendingItemName = null;
    pendingItemRowIdx = -1;
    pendingItemLeftX = null;

    // 11. Standard "<qty>x <item name> <price>" line (with strikethrough old+new price cleanup)
    let prefixClean = mergedPrefixText
      .replace(/^[^a-zA-Z0-9$]+/, "")
      .replace(/^(?:IDR|USD|CAD|SGD|EUR|GBP|MYR|CHF|INR|RM\.?|Rp\.?|Rb\.?|Ro\.?|Re\.?|Ao\.?|S\$|C\$|€|£)\s*/i, "")
      .replace(/^\d{2}\s+(?=\d{1,2}\s+\S)/, "") // Strip leading 2-digit POS line index (e.g. "01 1 $FiveLU 12.49")
      .trim();

    // Handle strikethrough old price immediately before final price (e.g. "Biaya Pengiriman Rp18.500 Rp13.500")
    prefixClean = prefixClean.replace(/\s+(?:Rp\.?|IDR|\$)\s*\d[\d.,]*$/i, "").trim();

    if (!prefixClean || prefixClean.length < 2 || !/[a-zA-Z]{2,}/.test(prefixClean)) {
      continue;
    }

    const amt = extracted.amount;
    // Zone 1 guard: for decimal currencies, reject bare integers >= 100 without decimals/IDR-thousands or currency symbol (ZIP codes/order/table IDs)
    if (!isZeroDec && amt >= 100 && !/[.,]\d{2,3}\b/.test(extracted.rawToken) && !/(?:[$€£]|RM)/i.test(extracted.rawToken)) {
      continue;
    }

    // Normalize leading qty and strip 1-3 char OCR icon noise before "<qty>x " (e.g. "ee 1x ", "hes 3x ", "py «1X «")
    let normalizedPrefix = prefixClean
      .replace(/^[A-Za-z@%&*«».,'"-]{1,3}\s+([«»*"']*\s*\d+\s*[xX×]\s+)/, "$1")
      .replace(/^[«»*"'\s]+/, "")
      .replace(/^[Il|@%&*]\s*([xX×])\s+/, "1x ")
      .replace(/^[Il|]\s*[xX×]\s+/, "1x ");
    if (!/[&+]/.test(prefixClean)) {
      normalizedPrefix = normalizedPrefix.replace(/^(\d+)\s*[xX×]\s+\1\s+/, "$1x ");
    }
    const sizeQtyMatch = /^(\d+)\s*(M)\s+(.+)$/.exec(normalizedPrefix);
    const qtyMatch = /^(\d+(?:\.\d+)?)\s*[xX×]?\s+[«»*"'\s]*(.+)$/.exec(normalizedPrefix);

    const hasExplicitQty = Boolean(sizeQtyMatch || /^\d+\s*[xX×]\s+/.test(normalizedPrefix));
    // Reject header bare-integer server/guest rows (e.g. "4 NANDOS3 76 SYAFIQ 2") before any priced item is seen
    if (!isZeroDec && items.length === 0 && !hasExplicitQty && !/[.,]\d{2,3}\b/.test(extracted.rawToken) && !/(?:[$€£]|RM)/i.test(extracted.rawToken)) {
      continue;
    }
    // ShopeeFood continuation line with crossed-out original price (e.g. "Barendo Rp30.000" right below "1x Nasi Goreng Padang Telor Rp24.000")
    if (
      platform === "shopeefood" &&
      inItemSection &&
      !hasExplicitQty &&
      lastItemIdx !== null &&
      items[lastItemIdx] &&
      /^[A-Za-z][a-zA-Z\s]{2,20}$/.test(prefixClean)
    ) {
      const prev = items[lastItemIdx]!;
      const nextRaw = `${prev.raw_name} ${prefixClean}`.trim();
      const enrichedCont = enrichFoodItem(nextRaw);
      prev.raw_name = nextRaw;
      prev.canonical_name = enrichedCont.canonical_name;
      prev.category = enrichedCont.category;
      prev.food_tags = enrichedCont.food_tags;
      continue;
    }
    const qty = sizeQtyMatch ? Number(sizeQtyMatch[1]) : qtyMatch ? Number(qtyMatch[1]) : 1;
    let rawName = (sizeQtyMatch ? `${sizeQtyMatch[2]} ${sizeQtyMatch[3]}` : qtyMatch ? (qtyMatch[2] ?? "") : normalizedPrefix)
      .replace(/\s+[xX×]\s*\d+$/, "")
      .trim();

    // Reject garbage prefixes, addresses, or tiny noise amounts unless explicit 0-priced bundle item
    if (!rawName || rawName.length < 2 || !/[a-zA-Z]{2,}/.test(rawName) || rawName.includes("\\")) continue;
    if (/\b(?:lt\s*\d+|unit\s+[a-z0-9]+|rt\s*\d+|rw\s*\d+|blv?d|j[l1]\.|street|km\.\d+|kec\.|kab\.)\b/i.test(rawName)) continue;
    if (SUMMARY_CORRUPT_LABEL_RE.test(rawName) || HEADER_SKIP_PATTERN.test(rawName)) continue;
    if (amt === 0 && !hasExplicitQty) continue;
    if (isZeroDec && amt > 0 && amt < 100) continue;
    // Skip 1-3 char consonant-only OCR artifacts matching totalAmount (e.g. Burger King "Grand Total" -> "yng 89,500")
    if (rawName.length <= 3 && !/[aeiou]/i.test(rawName) && totalAmount > 0 && amt === totalAmount) continue;

    // Also strip trailing "Rp24.000" if OCR duplicated an old price inside name
    rawName = rawName.replace(/\s+(?:Rp\.?|IDR)\s*\d[\d.,]*$/i, "").trim();

    const enriched = enrichFoodItem(rawName);
    items.push({
      raw_name: rawName,
      canonical_name: enriched.canonical_name,
      category: enriched.category,
      food_tags: enriched.food_tags,
      quantity: qty > 0 && qty <= 100 ? qty : 1,
      unit_price: Math.round((amt / (qty > 0 && qty <= 100 ? qty : 1)) * 100) / 100,
      line_total: amt,
      modifiers: [],
      confidence: amt === 0 ? 0.78 : 0.84,
    });
    itemMetas.push({
      lineIndex: idx,
      leftX: mergedLeftX,
      aboveItemAnchor: !sawItemSectionHeader,
      hasColonLabel: isFuzzyMetadataLabel(rawName),
    });
    lastItemIdx = items.length - 1;
    lastItemLeftX = mergedLeftX;
    lastItemTitleX = mergedTitleX;
    lastItemContCount = 0;
    activeBundleIdx = BUNDLE_PATTERN.test(rawName) || /\s[&+]\s/.test(rawName) ? lastItemIdx : null;
    expectNextDiscountAmount = false;
  }

  // Reconcile pending unpriced items (GoFood Belikopi, Kopi Kenangan Pickup)
  if (items.length === 0 && pendingUnpricedItems.length > 0) {
    const subtotalBase = sawExplicitSubtotal ? subtotal : totalAmount > 0 ? totalAmount : 0;
    const totalQty = pendingUnpricedItems.reduce((a, p) => a + p.quantity, 0);
    for (const p of pendingUnpricedItems) {
      const share =
        pendingUnpricedItems.length === 1
          ? subtotalBase
          : subtotalBase > 0 && totalQty > 0
            ? Math.round((subtotalBase * (p.quantity / totalQty)) * 100) / 100
            : 0;
      const enriched = enrichFoodItem(p.rawName);
      items.push({
        raw_name: p.rawName,
        canonical_name: enriched.canonical_name,
        category: enriched.category,
        food_tags: enriched.food_tags,
        quantity: p.quantity,
        unit_price: Math.round((share / p.quantity) * 100) / 100,
        line_total: share,
        modifiers: [],
        confidence: pendingUnpricedItems.length === 1 && subtotalBase > 0 ? 0.85 : 0.7,
      });
      itemMetas.push({
        lineIndex: p.lineIndex,
        leftX: parsedRows[p.lineIndex]?.spatial?.leftX ?? null,
        aboveItemAnchor: false,
        hasColonLabel: isFuzzyMetadataLabel(p.rawName),
      });
    }
  }

  // Deterministic running-sum subtotal solver (catches OCR-mangled subtotals like "Sub Tutai 181,818")
  const rawItemsSumBeforeSolver = Math.round(items.reduce((acc, i) => acc + i.line_total, 0) * 100) / 100;
  const runningSumFix = reclassifyRunningSumSubtotal(items, itemMetas, currency, hints?.medianHeight);
  if (runningSumFix.reclassified && runningSumFix.subtotalAmount !== null && (!sawExplicitSubtotal || subtotal === rawItemsSumBeforeSolver)) {
    items = runningSumFix.remainingItems;
    itemMetas = runningSumFix.remainingMetas;
    subtotal = runningSumFix.subtotalAmount;
    sawExplicitSubtotal = true;
    subtotalSource = "reclassified_running_sum";
  }

  // Non-negative net rounding/service fee clamp
  serviceFee = Math.max(0, Math.round(serviceFee * 100) / 100);
  const discount = summaryDiscount > 0 ? summaryDiscount : itemizedDiscount;
  let itemsSum = Math.round(items.reduce((acc, i) => acc + i.line_total, 0) * 100) / 100;

  if (!sawExplicitSubtotal && itemsSum > 0) {
    subtotal = itemsSum;
    subtotalSource = "inferred_from_items";
  }

  // Add hero totals (priority 1) and tender fallback (priority 0) when no explicit labeled Total exists
  if (hints?.heroAmounts && hints.heroAmounts.length > 0) {
    for (const rawHero of hints.heroAmounts) {
      const cleanedHero = rawHero.replace(/^[-−]\s*/, "").trim();
      const parsedHero = parseLocaleMoney(cleanedHero, currency);
      if (Number.isFinite(parsedHero) && parsedHero > 0 && !(isZeroDec && parsedHero < 1000)) {
        totalCandidates.push({ amount: parsedHero, priority: 1, kind: "hero", lineIndex: null });
      }
    }
  }
  if (totalCandidates.length === 0 && tenderAmount > 0) {
    totalCandidates.push({ amount: tenderAmount, priority: 0, kind: "tender", lineIndex: null });
  }

  // Arithmetic total selector: prefer highest-priority positive candidate that satisfies accounting reconciliation
  const tol = isZeroDec ? 100 : 0.05;
  const countDistinctAmounts = (cands: TotalCandidate[]): number => {
    const uniq: number[] = [];
    for (const c of cands) {
      if (!uniq.some((u) => Math.abs(u - c.amount) <= tol)) uniq.push(c.amount);
    }
    return uniq.length;
  };
  const distinctTotalCandidates = countDistinctAmounts(totalCandidates);
  const distinctExplicitCandidates = countDistinctAmounts(totalCandidates.filter((c) => c.kind === "explicit"));
  let totalSource: TotalSource = "none";
  let winningTotalLineIndex: number | null = null;
  sawExplicitTotal = false;

  if (totalCandidates.length > 0) {
    const reconcilesWith = (cand: number): boolean => {
      if (cand <= 0) return false;
      const fees = serviceFee + deliveryFee + tipAmount;
      const sub = subtotal > 0 ? subtotal : itemsSum;
      return (
        Math.abs(sub - discount + fees + taxAmount - cand) <= tol ||
        ((taxAmount > 0 || taxInclusive) && Math.abs(sub - discount + fees - cand) <= tol) ||
        (discount > 0 && Math.abs(sub + fees + taxAmount - cand) <= tol) ||
        (discount > 0 && (taxAmount > 0 || taxInclusive) && Math.abs(sub + fees - cand) <= tol)
      );
    };
    let best = totalCandidates[totalCandidates.length - 1]!;
    let bestReconciles = reconcilesWith(best.amount);
    for (let i = totalCandidates.length - 1; i >= 0; i--) {
      const c = totalCandidates[i]!;
      const cRec = reconcilesWith(c.amount);
      if ((cRec && !bestReconciles) || (cRec === bestReconciles && c.priority > best.priority)) {
        best = c;
        bestReconciles = cRec;
      }
    }

    let pureBest = totalCandidates[totalCandidates.length - 1]!;
    for (let i = totalCandidates.length - 1; i >= 0; i--) {
      const c = totalCandidates[i]!;
      if (c.priority > pureBest.priority) {
        pureBest = c;
      }
    }
    const mathOverrideOccurred = Math.abs(best.amount - pureBest.amount) > tol;

    totalAmount = best.amount;
    winningTotalLineIndex = best.lineIndex;
    sawExplicitTotal = best.kind === "explicit";

    if (totalAmount <= 0) {
      totalSource = "none";
    } else if (best.kind === "tender") {
      totalSource = "tender_fallback";
    } else if (best.kind === "hero") {
      totalSource = "hero_fallback";
    } else if (best.kind === "math_rescued") {
      totalSource = "math_rescued";
    } else if (best.kind === "fuzzy_label") {
      totalSource = "fuzzy_label";
    } else {
      totalSource =
        distinctExplicitCandidates === 1 && !mathOverrideOccurred
          ? "unique_explicit"
          : "tie_broken_by_math";
    }
  } else if (subtotal > 0) {
    totalAmount = Math.max(
      0,
      Math.round((subtotal - discount + deliveryFee + serviceFee + (taxInclusive ? 0 : taxAmount) + tipAmount) * 100) / 100,
    );
    totalSource = totalAmount > 0 ? "synthesized" : "none";
  }

  // Upgrade ambiguous "USD" cropped Indonesian receipts (e.g. CORD-v2 missing "Rp") to IDR via domain bank
  const finalCurrency = inferIndonesianCurrency(currency, { merchant_name: merchantName, total_amount: totalAmount, subtotal, items }, joined);

  // Deterministic accounting outlier pruner (drops strictly suspect metadata/non-food lines that break reconciliation)
  const prunedOutcome = pruneAccountingOutlierItems(
    {
      is_food_receipt: items.length > 0,
      rejection_reason: null,
      merchant_name: merchantName.slice(0, 120),
      platform,
      order_reference: orderRef,
      purchase_local_date: dateInfo.date,
      purchase_local_time: time,
      currency: finalCurrency,
      subtotal,
      discount_amount: discount,
      delivery_fee: deliveryFee,
      service_fee: serviceFee,
      tax_amount: taxAmount,
      tax_inclusive: taxInclusive,
      tip_amount: tipAmount,
      total_amount: totalAmount,
      payment_method: paymentMethod,
      items,
      overall_confidence: 0.9,
      extraction_notes: null,
    },
    itemMetas,
    new Date(),
    "Asia/Jakarta",
  );
  let survivingMetas = itemMetas;
  if (prunedOutcome.pruned.length > 0) {
    const remainingToDrop = prunedOutcome.pruned.map((p) => ({ ...p, used: false }));
    const keptMetas: ItemSpatialMeta[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;
      const dropMatch = remainingToDrop.find(
        (d) => !d.used && d.raw_name === it.raw_name && d.line_total === it.line_total,
      );
      if (dropMatch) {
        dropMatch.used = true;
      } else if (itemMetas[i]) {
        keptMetas.push(itemMetas[i]!);
      }
    }
    survivingMetas = keptMetas;
    items = prunedOutcome.items;
    itemsSum = Math.round(items.reduce((acc, i) => acc + i.line_total, 0) * 100) / 100;
    if (!sawExplicitSubtotal && itemsSum > 0) {
      subtotal = itemsSum;
      subtotalSource = "inferred_from_items";
    }
  }

  // Summary-only food payment confirmations (GoPayLater Domino's, McD GoPay/MyOrder email, Mie Gacoan QRIS, HokBen QRIS)
  let isSummaryOnly = false;
  if (
    items.length === 0 &&
    totalAmount > 0 &&
    (isKnownMerchant(merchantName) ||
      Boolean(matchKnownIndonesianMerchant(merchantName)) ||
      ["gofood", "grabfood", "shopeefood", "ubereats", "doordash"].includes(platform))
  ) {
    isSummaryOnly = true;
    const summaryLabel = `${merchantName || "Food"} Order`;
    const enriched = enrichFoodItem(merchantName);
    items.push({
      raw_name: summaryLabel,
      canonical_name: enriched.category === "other" ? "food order" : enriched.canonical_name,
      category: enriched.category,
      food_tags: [...new Set([...enriched.food_tags, "order", "summary"])],
      quantity: 1,
      unit_price: totalAmount,
      line_total: totalAmount,
      modifiers: [],
      confidence: 0.7,
    });
    if (!sawExplicitSubtotal) {
      subtotal = totalAmount;
      subtotalSource = "inferred_from_items";
    }
  }

  const dateSource: DateSource = !dateInfo.found
    ? "fallback_today"
    : dateInfo.inferredYear
      ? "inferred_year"
      : "explicit_full";

  // Find critical spatial row confidence scores (total row, date row, surviving item rows)
  let dateRowIndex: number | null = null;
  if (dateInfo.found) {
    for (let rIdx = 0; rIdx < parsedRows.length; rIdx++) {
      const rLine = parsedRows[rIdx]!.line;
      if (
        /\b(?:date|tgl|tanggal|waktu|closed|reg)\b/i.test(rLine) &&
        !/\b(?:certified\s+since|est\.?|since|exp(?:iry|ires)?|valid\s+thru)\b/i.test(rLine) &&
        matchDateInSegment(rLine, fallbackDate, currency)
      ) {
        dateRowIndex = rIdx;
        break;
      }
    }
    if (dateRowIndex === null) {
      for (let rIdx = 0; rIdx < parsedRows.length; rIdx++) {
        const rLine = parsedRows[rIdx]!.line;
        if (
          !/\b(?:certified\s+since|exp(?:iry|ires)?|valid\s+thru)\b/i.test(rLine) &&
          matchDateInSegment(rLine, fallbackDate, currency)
        ) {
          dateRowIndex = rIdx;
          break;
        }
      }
    }
  }

  let minCriticalBoxConfidence: number | null = null;
  if (hints?.spatialRows && hints.spatialRows.length > 0) {
    const criticalRowIndices = new Set<number>();
    if (winningTotalLineIndex !== null) criticalRowIndices.add(winningTotalLineIndex);
    if (dateRowIndex !== null) criticalRowIndices.add(dateRowIndex);
    for (const m of survivingMetas) {
      if (m.lineIndex >= 0) criticalRowIndices.add(m.lineIndex);
    }
    const criticalScores: number[] = [];
    for (const rIdx of criticalRowIndices) {
      const sc = parsedRows[rIdx]?.spatial?.score;
      if (typeof sc === "number" && Number.isFinite(sc)) {
        criticalScores.push(sc);
      }
    }
    if (criticalScores.length > 0) {
      minCriticalBoxConfidence = Math.round(Math.min(...criticalScores) * 1000) / 1000;
    }
  }

  const hadSolverRescue =
    totalSource !== "unique_explicit" ||
    prunedOutcome.pruned.length > 0 ||
    subtotalSource === "reclassified_running_sum" ||
    isSummaryOnly ||
    dateSource !== "explicit_full" ||
    !sawExplicitTotal;

  const computedConfidence =
    hints?.meanOcrConfidence !== undefined
      ? (() => {
          const signal =
            minCriticalBoxConfidence !== null
              ? Math.min(hints.meanOcrConfidence, minCriticalBoxConfidence)
              : hints.meanOcrConfidence;
          if (!hadSolverRescue && items.length > 0 && totalAmount > 0) {
            return Math.round(Math.min(0.97, Math.max(0.25, signal)) * 100) / 100;
          }
          return Math.round(Math.min(0.78, Math.max(0.25, signal * 0.85)) * 100) / 100;
        })()
      : !hadSolverRescue && items.length > 0 && totalAmount > 0
        ? 0.78
        : isSummaryOnly
          ? 0.72
          : 0.68;

  const extraction: ReceiptExtraction = {
    is_food_receipt: items.length > 0,
    rejection_reason: items.length > 0 ? null : "Could not extract any food line items from receipt image.",
    merchant_name: merchantName.slice(0, 120),
    platform,
    order_reference: orderRef,
    purchase_local_date: dateInfo.date,
    purchase_local_time: time,
    currency: finalCurrency,
    subtotal,
    discount_amount: discount,
    delivery_fee: deliveryFee,
    service_fee: serviceFee,
    tax_amount: taxAmount,
    tax_inclusive: taxInclusive,
    tip_amount: tipAmount,
    total_amount: totalAmount,
    payment_method: paymentMethod,
    items,
    overall_confidence: computedConfidence,
    extraction_notes: [
      hints?.meanOcrConfidence !== undefined
        ? "Extracted via RapidOCR PP-OCRv5 2D spatial + Indonesian domain bank v3."
        : "Extracted via local Tesseract OCR + Indonesian domain bank v3.",
      !dateInfo.found ? "Date missing; defaulted to upload date." : "",
      dateInfo.inferredYear ? "Year inferred from most recent past date." : "",
      prunedOutcome.pruned.length > 0
        ? `Pruned ${prunedOutcome.pruned.length} non-food accounting outlier(s).`
        : "",
      isSummaryOnly ? "Summary-only payment receipt (no itemized dishes)." : "",
    ]
      .filter(Boolean)
      .join(" "),
  };

  return {
    extraction,
    provenance: {
      source_kind: sourceKind,
      total_source: totalSource,
      distinct_total_candidates: distinctTotalCandidates,
      subtotal_source: subtotalSource,
      date_source: dateSource,
      pruned_outliers_count: prunedOutcome.pruned.length,
      pruned_outliers: prunedOutcome.pruned,
      tax_inclusive_explicit: explicitTaxInclusive,
      is_summary_only: isSummaryOnly,
      used_retry_merge: false,
      mean_ocr_confidence: hints?.meanOcrConfidence ?? null,
      min_critical_box_confidence: minCriticalBoxConfidence,
    },
  };
}

