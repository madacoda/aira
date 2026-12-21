import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import sharp from "sharp";

const CORPUS_DIR = process.env.CORPUS_DIR ?? resolve(import.meta.dir, "../../../strategies/files/receipts");
const OCR_SERVICE_URL = (process.env.OCR_SERVICE_URL ?? "http://127.0.0.1:8001").replace(/\/+$/, "");
const USER_AGENT = "aira-receipt-collector/1.0";
const CONCURRENCY = 4;
const MIN_BYTES = 8 * 1024;
const MAX_CORD = 60;
const MAX_SROIE = 60;
const MAX_WILD = 50;

const IMAGE_EXT_RE = /\.(jpe?g|png|webp)$/i;

type FoodCategory =
  | "burger"
  | "chicken_duck"
  | "rice_padang"
  | "noodle_bakso"
  | "coffee_tea_boba"
  | "bakery_dessert"
  | "japanese_korean"
  | "pizza_pasta"
  | "seafood_sate"
  | "other_id_food"
  | "other_food"
  | "existing";

interface ManifestEntry {
  filename: string;
  source: string;
  source_id?: string;
  sha256: string;
  bytes: number;
  width: number;
  height: number;
  format: string;
  language: string;
  category: FoodCategory;
  detected_merchant?: string | null;
  ground_truth: Record<string, unknown> | null;
}

interface SourceStats {
  source: string;
  label: string;
  url: string;
  license: string;
  filter_summary: string;
  prefix: string;
  scanned: number;
  candidates: number;
  collected: number;
  deduped: number;
  rejected_filter: number;
  rejected_quality: number;
  failed: number;
}

interface HfSplit {
  dataset: string;
  config: string;
  split: string;
}

interface HfRow {
  row_idx: number;
  row: Record<string, unknown>;
}

interface HfImageField {
  src: string;
  width: number;
  height: number;
}

const FOOD_TEXT_RE =
  /\b(burger|hamburger|cheeseburger|whopper|big mac|pizza|pizzeria|pasta|spaghetti|lasagna|cafe|coffee|kopi|espresso|latte|americano|cappuccino|mocha|matcha|tea|teh|boba|bubble|milk tea|chai|diner|grill|steak|steakhouse|restaurant|restoran|resto|kitchen|bistro|eatery|warung|rumah makan|taco|burrito|quesadilla|nachos|cantina|taqueria|chicken|ayam|duck|bebek|wing|wings|kfc|mcdonald|mcd|wendy|subway|starbucks|panda express|sushi|ramen|udon|bento|katsu|teriyaki|yakiniku|noodle|noodles|mie|bakmi|mee|bakso|soto|sate|satay|padang|nasi|rendang|martabak|seblak|dimsum|dim sum|bbq|barbecue|bakery|patisserie|bread|roti|cake|kue|donut|doughnut|bagel|pastry|croissant|gelato|ice cream|dessert|pancake|waffle|deli|sandwich|shawarma|kebab|pho|thai|mexican|italian|chinese|indian|seafood|crab|kepiting|shrimp|udang|fish|ikan|salmon|fries|fry|goreng|bakar|kuah|sambal|soup|salad|bowl|rice|curry|kopitiam|mamak|food|beverage|drink|juice|jus|smoothie|shake|milk|susu|brew|bar|pub|tavern|hokben|solaria|mixue|fore|kenangan|janji jiwa|gacoan|geprek|richeese|chateraise|mako|breadtalk|chatime|jco|carl'?s jr|in-n-out|five guys|shake shack|chipotle|panera|ihop|denny|olive garden|outback|buffalo|applebee|nando|secret recipe|oldtown|marrybrown|domino|wingstop|banh mi|steamboat|vegetarian|roastery|toast|kantin|canteen|snack|risol|pempek|siomay|batagor|rawon|gudeg|pecel|bubur)\b/i;

const ID_THERMAL_FOOD_RE =
  /\b(resto|restoran|restaurant|cafe|coffee|kopi|warung|rumah makan|bakmi|mie|nasi|ayam|bebek|sate|soto|bakso|martabak|dimsum|dim sum|sushi|ramen|udon|pizza|burger|kfc|mcdonald|mcd|hokben|solaria|mixue|fore|kenangan|janji jiwa|gacoan|geprek|seblak|boba|teh botol|milk tea|green tea|thai tea|iced tea|juice|jus|roti|bakery|cake|kue|donat|donut|latte|americano|cappuccino|mocha|matcha|espresso|goreng|bakar|kuah|panggang|sambal|makan|minum|dine\s*in|take\s*away|takeaway|gofood|grabfood|shopeefood|starbucks|richeese|burger king|pizza hut|j\.?co|breadtalk|mako|chatime|haus|tomoro|padang|sunda|seafood|steamboat|grill|bento|katsu|teriyaki|indomie|sari roti|biskuit|snack|pempek|siomay|batagor|rawon|gudeg|pecel|bubur|risol|catering|kantin|minuman|makanan|makan siang|makan malam|sarapan|food|beverage|drink|chicken|beef|fish|noodle|rice|fries|salad|soup|pancake|toast|waffle|croissant|gelato|ice cream)\b/i;

const ID_THERMAL_REJECT_RE =
  /\b(pertamina|spbu|pertalite|pertamax|dexlite|bio\s*solar|solar|apotek|apotik|kimia farma|guardian|century|fotocopy|foto copy|print|pulsa|token\s*pln|pln|pdam|parkir|parking|laundry|bengkel|service motor|oli|ban|atm|tarik tunai|setor tunai|transfer|tagihan|bpjs|listrik|baju|celana|sepatu|sandal|elektronik|toko bangunan|material|hardware|bangunan|salon|barber|klinik|rumah sakit|hospital|hotel|penginapan|travel|tiket|pesawat|kereta|ekspedisi|jne|j&t|sicepat|ninja|pos indonesia|alat tulis|atk|gramedia|bintang pelajar|ace hardware|informa|mr\.?\s*diy|ikea)\b/i;

const EN_NON_FOOD_RE =
  /\b(ikea|walmart|costco|target|home depot|lowe'?s|best buy|cvs|walgreens|rite aid|pharmacy|drugstore|shell|chevron|exxon|mobil|bp\b|gas station|fuel|petrol|smoke|vape|tobacco|liquor|wine & spirits|hardware|office depot|staples|fedex|ups\b|usps|hotel|motel|inn\b|resort|parking|auto\b|automotive|tire|tyre|salon|barber|dry clean|cleaners|laundry|clothing|apparel|fashion|shoe|shoes|nike|adidas|zara|h&m|uniqlo|electronics|apple store|pet\s|petco|petsmart|hospital|clinic|dental|optometry|insurance|bank|atm)\b/i;

const SROIE_FOOD_RE =
  /\b(GERBANG ALAF|QSR STORES|BERJAYA STARBUCKS|COSMO RESTAURANTS|RESTORAN|RESTAURANT|KEDAI MAKAN|KOPITIAM|CAFE|COFFEE|BAKERY|CAKE|ROTI|PATISSERIE|TEA|SUSHI|NOODLE|MEE|CHICKEN|BURGER|PIZZA|FOOD|KITCHEN|BISTRO|MAMAK|BANH MI|THAI|DIM SUM|NANDO|KFC|MCDONALD|SECRET RECIPE|OLDTOWN|OLD TOWN|MARRYBROWN|TEXAS CHICKEN|DOMINO|SUBWAY|BENTO|RAMEN|UDON|STEAMBOAT|VEGETARIAN|SATE|SATAY|GRILL|WESTERN|STARBUCKS|PASTRY|BAKERS|CUISINE|EATERY|DELIGHTS|DINING|SEAFOOD|DUMPLING|LOK LOK|KOPITIAM)\b/i;

const SROIE_REJECT_RE =
  /\b(BOOK|STATIONER\w*|HARDWARE|DIY|D\.I\.Y|PETROL|SHELL|PETRONAS|CALTEX|BHP|PHARMACY|WATSON|GUARDIAN|CLINIC|HOSPITAL|TIMBER|PAINT|ELECTRIC|ELECTRONIC|PACKAGING|PLASTIC|PRINTING|COMPUTER|LIGHTING|MOTOR|TYRE|TIRE|AUTO|GIFT|DECO|CLOTHING|FASHION|SHOE|OPTI|GOLD|JEWEL|HOTEL|HYPERMARKET|SUPERMARKET|AEON|GIANT|TESCO|ECONSAVE|SPEEDMART|99 SPEED|TRADING HARDWARE|MARKETING SDN|ENTERPRISE HARDWARE|TRADING & HARDWARE|PAPER|OFFICE|TOOLS|GLASS|ALUMINIUM|FURNITURE|CURTAIN|CARPET|TEXTILE|BATTERY|SPARE PART|CAR WASH|WORKSHOP|SERVICE CENTRE|ENTERPRISE|MR\.?\s*D\.I\.Y|POPULAR)\b/i;

const ID_NON_FOOD_MERCHANT_RE = /\b(informa|ace hardware|ace grand indonesia|ikea|gramedia|guardian|watson|apotek)\b/i;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function slugify(input: string, fallback = "receipt"): string {
  const cleaned = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
    .replace(/-+$/g, "");
  return cleaned || fallback;
}

function normalizeKey(input: string): string {
  return input
    .toLowerCase()
    .replace(/\bsdn\.?\s*bhd\.?\b/g, "")
    .replace(/\bpt\.?\b/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function extFromFormat(format: string | undefined): string | null {
  if (format === "jpeg") return ".jpg";
  if (format === "png") return ".png";
  if (format === "webp") return ".webp";
  return null;
}

function uniqueFilename(baseWithoutExt: string, ext: string, used: Set<string>): string {
  let candidate = `${baseWithoutExt}${ext}`;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${baseWithoutExt}-${n}${ext}`;
    n++;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function classifyFoodCategory(text: string, isIndonesian: boolean): FoodCategory {
  const t = text.toLowerCase();
  if (/\b(burger|hamburger|cheeseburger|whopper|big mac|five guys|shake shack|in-n-out|carl'?s jr|mooyah)\b/.test(t)) {
    return "burger";
  }
  if (/\b(ayam|bebek|chicken|duck|kfc|nando|wing|wings|geprek|richeese|popeyes|wingstop)\b/.test(t)) {
    return "chicken_duck";
  }
  if (/\b(nasi|padang|rendang|soto|rawon|gudeg|pecel|bubur|rice|sederhana)\b/.test(t)) {
    return "rice_padang";
  }
  if (/\b(mie|bakmi|mee|bakso|ramen|udon|noodle|noodles|gacoan|indomie|pho|laksa|bihun|kwetiau)\b/.test(t)) {
    return "noodle_bakso";
  }
  if (/\b(kopi|coffee|espresso|latte|americano|cappuccino|mocha|matcha|tea|teh|boba|bubble|starbucks|kenangan|fore|janji jiwa|chatime|mixue|haus|tomoro|djournal|juice|jus|smoothie|milk tea)\b/.test(t)) {
    return "coffee_tea_boba";
  }
  if (/\b(roti|bakery|patisserie|bread|cake|kue|donut|doughnut|croissant|pastry|bagel|mako|breadtalk|j\.?co|dessert|gelato|ice cream|pancake|waffle|toast|chateraise|secret recipe)\b/.test(t)) {
    return "bakery_dessert";
  }
  if (/\b(sushi|bento|katsu|teriyaki|yakiniku|hokben|korean|kimchi|bibimbap|ramyun|gyoza|dimsum|dim sum|takoyaki)\b/.test(t)) {
    return "japanese_korean";
  }
  if (/\b(pizza|pizzeria|pasta|spaghetti|lasagna|fettuccine|penne|domino|pizza hut|italian|bolognese|carbonara)\b/.test(t)) {
    return "pizza_pasta";
  }
  if (/\b(seafood|crab|kepiting|shrimp|udang|fish|ikan|salmon|sate|satay|squid|cumi|sotong|oyster|lobster)\b/.test(t)) {
    return "seafood_sate";
  }
  return isIndonesian ? "other_id_food" : "other_food";
}

function safeJsonParse(raw: unknown): unknown {
  if (raw == null) return null;
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function unwrapDoubleJson(raw: unknown): Record<string, unknown> | null {
  let curr: unknown = raw;
  for (let i = 0; i < 3; i++) {
    if (typeof curr === "string") {
      const parsed = safeJsonParse(curr);
      if (parsed === null) break;
      curr = parsed;
    } else if (curr && typeof curr === "object" && !Array.isArray(curr)) {
      return curr as Record<string, unknown>;
    } else {
      return null;
    }
  }
  return curr && typeof curr === "object" && !Array.isArray(curr) ? (curr as Record<string, unknown>) : null;
}

async function fetchWithRetry(url: string, init: RequestInit = {}, maxAttempts = 4): Promise<Response> {
  const backoff = [1000, 2000, 4000, 8000];
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const headers = new Headers(init.headers);
      if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);
      const res = await fetch(url, { ...init, headers, signal: controller.signal });
      if (res.ok) return res;
      if (res.status === 429 || res.status >= 500) {
        const retryAfterRaw = res.headers.get("retry-after");
        const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : NaN;
        const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? Math.min(retryAfterSec * 1000, 15_000) : backoff[attempt] ?? 8000;
        lastErr = new Error(`HTTP ${res.status} for ${url}`);
        if (attempt < maxAttempts - 1) {
          await sleep(waitMs);
          continue;
        }
      }
      throw new Error(`HTTP ${res.status} for ${url}`);
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts - 1) {
        await sleep(backoff[attempt] ?? 8000);
        continue;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Failed fetching ${url}`);
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetchWithRetry(url);
  return (await res.json()) as T;
}

async function fetchBuffer(url: string): Promise<Buffer> {
  const res = await fetchWithRetry(url);
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

async function runWithConcurrency<T>(items: T[], limit: number, fn: (item: T, idx: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx]!;
      await fn(item, idx);
    }
  });
  await Promise.all(workers);
}

async function validateImage(buf: Buffer, minW: number, minH: number): Promise<{ width: number; height: number; format: string; ext: string } | null> {
  if (buf.byteLength < MIN_BYTES) return null;
  try {
    const meta = await sharp(buf).metadata();
    const ext = extFromFormat(meta.format);
    if (!ext || !meta.width || !meta.height || !meta.format) return null;
    if (meta.width < minW || meta.height < minH) return null;
    return { width: meta.width, height: meta.height, format: meta.format, ext };
  } catch {
    return null;
  }
}

async function fetchHfAllRows(dataset: string, config: string, split: string, maxRows = 1500): Promise<HfRow[]> {
  const rows: HfRow[] = [];
  let offset = 0;
  const pageSize = 100;
  while (offset < maxRows) {
    const url = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(dataset)}&config=${encodeURIComponent(config)}&split=${encodeURIComponent(split)}&offset=${offset}&length=${pageSize}`;
    const data = await fetchJson<{ rows: HfRow[]; num_rows_total?: number }>(url);
    const batch = data.rows ?? [];
    if (batch.length === 0) break;
    rows.push(...batch);
    offset += batch.length;
    if (data.num_rows_total !== undefined && offset >= data.num_rows_total) break;
    if (batch.length < pageSize) break;
    await sleep(350);
  }
  return rows;
}

async function getHfSplits(dataset: string): Promise<HfSplit[]> {
  const data = await fetchJson<{ splits: HfSplit[] }>(`https://datasets-server.huggingface.co/splits?dataset=${encodeURIComponent(dataset)}`);
  return data.splits ?? [];
}

interface OcrBoxResp {
  text: string;
  score: number;
}

async function callSidecarOcr(buf: Buffer): Promise<OcrBoxResp[]> {
  const res = await fetchWithRetry(
    `${OCR_SERVICE_URL}/ocr`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        image_base64: buf.toString("base64"),
        enhance: false,
        is_digital_screenshot: null,
      }),
    },
    3,
  );
  const json = (await res.json()) as { boxes?: OcrBoxResp[] };
  return (json.boxes ?? []).filter((b) => typeof b.text === "string" && b.text.trim().length > 0);
}

function pickThermalMerchantHint(boxes: OcrBoxResp[]): string {
  for (const b of boxes.slice(0, 8)) {
    const t = b.text.trim();
    if (t.length < 3) continue;
    if (/^[\d\s\-/:.,+()]+$/.test(t)) continue;
    if (/^(jl\.?|jalan|telp|tlp|no\.?|tgl|tanggal|kasir|struk|nota|receipt|invoice|selamat|terima)/i.test(t)) continue;
    return t;
  }
  return "thermal";
}

function isImageField(v: unknown): v is HfImageField {
  return Boolean(v && typeof v === "object" && "src" in v && typeof (v as HfImageField).src === "string");
}

function extractNumericPrice(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v !== "string") return null;
  const digits = v.replace(/[^\d]/g, "");
  if (!digits) return null;
  const n = Number(digits);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function saveCandidate(
  ctx: {
    seenHashes: Set<string>;
    usedFilenames: Set<string>;
    entries: ManifestEntry[];
  },
  buf: Buffer,
  minW: number,
  minH: number,
  baseName: string,
  meta: Omit<ManifestEntry, "filename" | "sha256" | "bytes" | "width" | "height" | "format">,
  stats: SourceStats,
): Promise<boolean> {
  const valid = await validateImage(buf, minW, minH);
  if (!valid) {
    stats.rejected_quality++;
    return false;
  }
  const hash = sha256(buf);
  if (ctx.seenHashes.has(hash)) {
    stats.deduped++;
    return false;
  }
  const filename = uniqueFilename(baseName, valid.ext, ctx.usedFilenames);
  await writeFile(join(CORPUS_DIR, filename), buf);
  ctx.seenHashes.add(hash);
  ctx.entries.push({
    filename,
    ...meta,
    sha256: hash,
    bytes: buf.byteLength,
    width: valid.width,
    height: valid.height,
    format: valid.format,
  });
  stats.collected++;
  return true;
}

async function main() {
  await mkdir(CORPUS_DIR, { recursive: true });
  console.log(`Corpus dir: ${CORPUS_DIR}`);
  console.log(`OCR sidecar: ${OCR_SERVICE_URL}`);

  // Check OCR sidecar availability up front
  const health = await fetchJson<{ status: string; engine?: string }>(`${OCR_SERVICE_URL}/health`);
  if (health.status !== "ok") {
    throw new Error(`OCR sidecar not healthy: ${JSON.stringify(health)}`);
  }
  console.log(`OCR sidecar OK (${health.engine ?? "unknown"})`);

  // 1. Index existing corpus (NEVER delete, overwrite, or rename)
  const onlyArg = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
  const enabledSources = onlyArg
    ? new Set(onlyArg.split(",").map((s) => s.trim()))
    : new Set(["1", "2", "3", "4", "5", "6"]);

  const priorByFilename = new Map<string, ManifestEntry>();
  const priorStatsBySource = new Map<string, SourceStats>();
  let priorExistingCount: number | null = null;
  if (onlyArg) {
    try {
      const priorRaw = JSON.parse(await readFile(join(CORPUS_DIR, "manifest.json"), "utf8")) as {
        existing_preserved?: number;
        files?: ManifestEntry[];
        source_stats?: SourceStats[];
      };
      if (typeof priorRaw.existing_preserved === "number") priorExistingCount = priorRaw.existing_preserved;
      for (const f of priorRaw.files ?? []) priorByFilename.set(f.filename, f);
      for (const s of priorRaw.source_stats ?? []) priorStatsBySource.set(s.source, s);
    } catch {
      // No prior manifest to merge
    }
  }

  const seenHashes = new Set<string>();
  const usedFilenames = new Set<string>();
  const entries: ManifestEntry[] = [];
  const existingFiles = (await readdir(CORPUS_DIR)).sort();
  let existingCount = 0;

  for (const name of existingFiles) {
    if (!IMAGE_EXT_RE.test(name)) continue;
    const full = join(CORPUS_DIR, name);
    const st = await stat(full);
    if (!st.isFile()) continue;
    usedFilenames.add(name.toLowerCase());
    const buf = await readFile(full);
    const hash = sha256(buf);
    seenHashes.add(hash);
    const prior = priorByFilename.get(name);
    if (prior) {
      entries.push({ ...prior, sha256: hash, bytes: buf.byteLength });
      if (prior.source === "existing_corpus") existingCount++;
      continue;
    }
    const meta = await sharp(buf).metadata();
    entries.push({
      filename: name,
      source: "existing_corpus",
      sha256: hash,
      bytes: buf.byteLength,
      width: meta.width ?? 0,
      height: meta.height ?? 0,
      format: meta.format ?? extname(name).slice(1).toLowerCase(),
      language: name.startsWith("id-") || name.startsWith("images") || name.startsWith("ogI28") ? "id" : "en",
      category: "existing",
      ground_truth: null,
    });
    existingCount++;
  }
  if (priorExistingCount !== null) existingCount = priorExistingCount;
  console.log(`Indexed ${entries.length} existing receipt images (${existingCount} original preserved untouched).`);

  const ctx = { seenHashes, usedFilenames, entries };
  const allStats: SourceStats[] = [];

  // ---------------------------------------------------------------------------
  // SOURCE 1: mousserlane/id_receipt_dataset
  // ---------------------------------------------------------------------------
  if (enabledSources.has("1")) {
    const stats: SourceStats = {
      source: "mousserlane/id_receipt_dataset",
      label: "HF mousserlane/id_receipt_dataset",
      url: "https://huggingface.co/datasets/mousserlane/id_receipt_dataset",
      license: "Public HF dataset",
      filter_summary: "All unique F&B receipts (exclude non-food INFORMA/ACE), >=400x600",
      prefix: "id-full-",
      scanned: 0,
      candidates: 0,
      collected: 0,
      deduped: 0,
      rejected_filter: 0,
      rejected_quality: 0,
      failed: 0,
    };
    console.log(`\n[1/6] Collecting ${stats.source}...`);
    try {
      const seenSrc = new Set<string>();
      const candidates: Array<{ src: string; slug: string; sourceId: string; merchant: string; gt: Record<string, unknown>; category: FoodCategory }> = [];
      for (const sp of await getHfSplits(stats.source)) {
        const rows = await fetchHfAllRows(stats.source, sp.config, sp.split, 200);
        for (const r of rows) {
          stats.scanned++;
          const img = r.row.image;
          if (!isImageField(img)) {
            stats.rejected_quality++;
            continue;
          }
          if (seenSrc.has(img.src)) {
            stats.deduped++;
            continue;
          }
          seenSrc.add(img.src);
          const parsed = unwrapDoubleJson(r.row.ground_truth);
          const gtParse = (parsed?.gt_parse && typeof parsed.gt_parse === "object" ? parsed.gt_parse : parsed) as Record<string, unknown> | null;
          const header = gtParse?.header && typeof gtParse.header === "object" ? (gtParse.header as Record<string, unknown>) : null;
          const merchant = String(header?.restaurant_name ?? gtParse?.restaurant_name ?? "").trim();
          const date = String(header?.date ?? gtParse?.date ?? "").trim();
          const items = Array.isArray(gtParse?.items) ? gtParse.items : [];
          if (merchant && ID_NON_FOOD_MERCHANT_RE.test(merchant)) {
            stats.rejected_filter++;
            continue;
          }
          const itemsText = JSON.stringify(items);
          if (!merchant && !FOOD_TEXT_RE.test(itemsText)) {
            stats.rejected_filter++;
            continue;
          }
          if (merchant && /informa|ace\b/i.test(merchant)) {
            stats.rejected_filter++;
            continue;
          }
          const effectiveMerchant = merchant || (itemsText.toLowerCase().includes("indomi") ? "minimarket-indomie" : `id-receipt-${sp.split}-${r.row_idx}`);
          const slug = slugify(effectiveMerchant, `id-${r.row_idx}`);
          candidates.push({
            src: img.src,
            slug,
            sourceId: `${sp.split}:${r.row_idx}`,
            merchant: effectiveMerchant,
            gt: { merchant: merchant || null, date: date || null, items, raw_gt_parse: gtParse },
            category: classifyFoodCategory(`${effectiveMerchant} ${itemsText}`, true),
          });
        }
      }
      stats.candidates = candidates.length;
      await runWithConcurrency(candidates, CONCURRENCY, async (c) => {
        try {
          const buf = await fetchBuffer(c.src);
          await saveCandidate(
            ctx,
            buf,
            400,
            600,
            `id-full-${c.slug}`,
            {
              source: stats.source,
              source_id: c.sourceId,
              language: "id",
              category: c.category,
              detected_merchant: c.merchant,
              ground_truth: c.gt,
            },
            stats,
          );
        } catch (err) {
          stats.failed++;
          console.warn(`  [S1] fail ${c.sourceId}: ${String(err)}`);
        }
      });
    } catch (err) {
      console.error(`  [S1] ERROR: ${String(err)}`);
    }
    allStats.push(stats);
    console.log(`  -> S1 collected=${stats.collected} deduped=${stats.deduped} filtered=${stats.rejected_filter} quality=${stats.rejected_quality} failed=${stats.failed}`);
  } else if (priorStatsBySource.has("mousserlane/id_receipt_dataset")) {
    allStats.push(priorStatsBySource.get("mousserlane/id_receipt_dataset")!);
  }

  // ---------------------------------------------------------------------------
  // SOURCE 2: GitHub Ibnu/Nota-Dataset (Nota Thermal (Struk Modern)/)
  // ---------------------------------------------------------------------------
  if (enabledSources.has("2")) {
    const stats: SourceStats = {
      source: "github:Ibnu/Nota-Dataset",
      label: "GitHub Ibnu/Nota-Dataset (Thermal 2026)",
      url: "https://github.com/Ibnuuuuuuuuuuuuuuuuuuuuuuuuuuuu/Nota-Dataset",
      license: "Public academic GitHub repo",
      filter_summary: "Nota Thermal (Struk Modern)/ only; OCR >= 6 boxes; Indonesian F&B positive + non-food reject",
      prefix: "id-thermal2026-",
      scanned: 0,
      candidates: 0,
      collected: 0,
      deduped: 0,
      rejected_filter: 0,
      rejected_quality: 0,
      failed: 0,
    };
    console.log(`\n[2/6] Collecting ${stats.source}...`);
    try {
      const tree = await fetchJson<{ tree: Array<{ path: string; type: string }> }>(
        "https://api.github.com/repos/Ibnuuuuuuuuuuuuuuuuuuuuuuuuuuuu/Nota-Dataset/git/trees/master?recursive=1",
      );
      const thermalPaths = (tree.tree ?? [])
        .filter((n) => n.type === "blob" && n.path.startsWith("Nota Thermal (Struk Modern)/") && IMAGE_EXT_RE.test(n.path))
        .map((n) => n.path)
        .sort();
      stats.candidates = thermalPaths.length;
      console.log(`  Found ${thermalPaths.length} thermal images to screen via RapidOCR.`);

      // Download with concurrency 4, OCR sequentially via sidecar lock to avoid piling memory
      await runWithConcurrency(thermalPaths, 2, async (repoPath, idx) => {
        stats.scanned++;
        const encoded = repoPath.split("/").map(encodeURIComponent).join("/");
        const rawUrl = `https://raw.githubusercontent.com/Ibnuuuuuuuuuuuuuuuuuuuuuuuuuuuu/Nota-Dataset/master/${encoded}`;
        try {
          const buf = await fetchBuffer(rawUrl);
          const valid = await validateImage(buf, 400, 500);
          if (!valid) {
            stats.rejected_quality++;
            return;
          }
          if (ctx.seenHashes.has(sha256(buf))) {
            stats.deduped++;
            return;
          }
          const boxes = await callSidecarOcr(buf);
          if (boxes.length < 6) {
            stats.rejected_quality++;
            return;
          }
          const joined = boxes.map((b) => b.text).join(" ");
          if (ID_THERMAL_REJECT_RE.test(joined) || !ID_THERMAL_FOOD_RE.test(joined)) {
            stats.rejected_filter++;
            return;
          }
          const merchantHint = pickThermalMerchantHint(boxes);
          const slug = slugify(merchantHint, "thermal");
          const padIdx = String(idx + 1).padStart(2, "0");
          await saveCandidate(
            ctx,
            buf,
            400,
            500,
            `id-thermal2026-${slug}-${padIdx}`,
            {
              source: stats.source,
              source_id: repoPath,
              language: "id",
              category: classifyFoodCategory(`${merchantHint} ${joined}`, true),
              detected_merchant: merchantHint,
              ground_truth: null,
            },
            stats,
          );
        } catch (err) {
          stats.failed++;
          console.warn(`  [S2] fail ${repoPath}: ${String(err)}`);
        }
      });
    } catch (err) {
      console.error(`  [S2] ERROR: ${String(err)}`);
    }
    allStats.push(stats);
    console.log(`  -> S2 collected=${stats.collected} deduped=${stats.deduped} filtered=${stats.rejected_filter} quality=${stats.rejected_quality} failed=${stats.failed}`);
  } else if (priorStatsBySource.has("github:Ibnu/Nota-Dataset")) {
    allStats.push(priorStatsBySource.get("github:Ibnu/Nota-Dataset")!);
  }

  // ---------------------------------------------------------------------------
  // SOURCE 3: mychen76/receipt_cord_ocr_v2 (CORD v2)
  // ---------------------------------------------------------------------------
  if (enabledSources.has("3")) {
    const stats: SourceStats = {
      source: "mychen76/receipt_cord_ocr_v2",
      label: "HF mychen76/receipt_cord_ocr_v2 (CORD v2)",
      url: "https://huggingface.co/datasets/mychen76/receipt_cord_ocr_v2",
      license: "CC-BY-4.0 (CORD v2)",
      filter_summary: "width>=800, height>=1000, >=2 valid line items, diversified round-robin cap 60",
      prefix: "id-cord-gt-",
      scanned: 0,
      candidates: 0,
      collected: 0,
      deduped: 0,
      rejected_filter: 0,
      rejected_quality: 0,
      failed: 0,
    };
    console.log(`\n[3/6] Collecting ${stats.source}...`);
    try {
      const buckets = new Map<FoodCategory, Array<{ src: string; id: string; slug: string; category: FoodCategory; gt: Record<string, unknown> }>>();
      const nonItemRe = /^(sub\s*total|subtotal|total|grand total|tax|pb1|ppn|service|svc|cash|tunai|change|kembalian|discount|disc|rounding|pembulatan|charge|card|debit|credit|qris|gopay|ovo)$/i;

      for (const sp of await getHfSplits(stats.source)) {
        const rows = await fetchHfAllRows(stats.source, sp.config, sp.split, 1200);
        for (const r of rows) {
          stats.scanned++;
          const img = r.row.image;
          if (!isImageField(img) || img.width < 800 || img.height < 1000) {
            stats.rejected_quality++;
            continue;
          }
          const outer = unwrapDoubleJson(r.row.parsed_data);
          const inner = unwrapDoubleJson(outer?.json ?? outer);
          const rawLineItems = inner?.line_items;
          const itemsArr = Array.isArray(rawLineItems)
            ? rawLineItems
            : rawLineItems && typeof rawLineItems === "object"
              ? [rawLineItems]
              : [];

          const validItems: Array<{ name: string; price: number; qty?: string | number }> = [];
          for (const it of itemsArr) {
            if (!it || typeof it !== "object") continue;
            const rec = it as Record<string, unknown>;
            const name = String(rec.item_name ?? rec.name ?? "").trim();
            const price = extractNumericPrice(rec.item_value ?? rec.item_price ?? rec.price ?? rec.value);
            if (!name || name.length < 2 || nonItemRe.test(name) || price === null) continue;
            validItems.push({ name, price, qty: (rec.item_quantity ?? rec.qty) as string | number | undefined });
          }

          if (validItems.length < 2) {
            stats.rejected_filter++;
            continue;
          }
          const combinedText = validItems.map((i) => i.name).join(" ");
          const category = classifyFoodCategory(combinedText, true);
          const slug = slugify(validItems[0]!.name, `cord-${r.row_idx}`);
          const list = buckets.get(category) ?? [];
          list.push({
            src: img.src,
            id: String(r.row.id ?? `${sp.split}-${r.row_idx}`),
            slug,
            category,
            gt: {
              dataset_id: r.row.id ?? null,
              split: sp.split,
              line_items: validItems,
              total: inner?.total ?? null,
            },
          });
          buckets.set(category, list);
        }
      }

      // Round-robin flatten across categories for diversity
      const bucketOrder = Array.from(buckets.keys()).sort();
      const ordered: Array<{ src: string; id: string; slug: string; category: FoodCategory; gt: Record<string, unknown> }> = [];
      let round = 0;
      let added = true;
      while (added) {
        added = false;
        for (const cat of bucketOrder) {
          const list = buckets.get(cat)!;
          if (round < list.length) {
            ordered.push(list[round]!);
            added = true;
          }
        }
        round++;
      }
      stats.candidates = ordered.length;
      console.log(`  CORD candidates=${ordered.length} across ${bucketOrder.length} categories; saving up to ${MAX_CORD}.`);

      for (const c of ordered) {
        if (stats.collected >= MAX_CORD) break;
        try {
          const buf = await fetchBuffer(c.src);
          const idxStr = String(stats.collected + 1).padStart(2, "0");
          await saveCandidate(
            ctx,
            buf,
            800,
            1000,
            `id-cord-gt-${idxStr}-${c.slug}`,
            {
              source: stats.source,
              source_id: c.id,
              language: "id",
              category: c.category,
              detected_merchant: null,
              ground_truth: c.gt,
            },
            stats,
          );
        } catch (err) {
          stats.failed++;
          console.warn(`  [S3] fail ${c.id}: ${String(err)}`);
        }
      }
    } catch (err) {
      console.error(`  [S3] ERROR: ${String(err)}`);
    }
    allStats.push(stats);
    console.log(`  -> S3 collected=${stats.collected} deduped=${stats.deduped} filtered=${stats.rejected_filter} quality=${stats.rejected_quality} failed=${stats.failed}`);
  } else if (priorStatsBySource.has("mychen76/receipt_cord_ocr_v2")) {
    allStats.push(priorStatsBySource.get("mychen76/receipt_cord_ocr_v2")!);
  }

  // ---------------------------------------------------------------------------
  // SOURCE 4: docjay131/receipts-ocr-dataset (ExpressExpense SRD + JSON GT)
  // ---------------------------------------------------------------------------
  if (enabledSources.has("4")) {
    const stats: SourceStats = {
      source: "docjay131/receipts-ocr-dataset",
      label: "HF docjay131/receipts-ocr-dataset (SRD)",
      url: "https://huggingface.co/datasets/docjay131/receipts-ocr-dataset",
      license: "MIT (ExpressExpense SRD derivative)",
      filter_summary: "width>=500, height>=650, positive food/restaurant match, exclude non-food retail",
      prefix: "en-srd-",
      scanned: 0,
      candidates: 0,
      collected: 0,
      deduped: 0,
      rejected_filter: 0,
      rejected_quality: 0,
      failed: 0,
    };
    console.log(`\n[4/6] Collecting ${stats.source}...`);
    try {
      const candidates: Array<{ src: string; rowIdx: number; merchant: string; slug: string; category: FoodCategory; gt: Record<string, unknown> }> = [];
      for (const sp of await getHfSplits(stats.source)) {
        const rows = await fetchHfAllRows(stats.source, sp.config, sp.split, 500);
        for (const r of rows) {
          stats.scanned++;
          const img = r.row.image;
          if (!isImageField(img) || img.width < 500 || img.height < 650) {
            stats.rejected_quality++;
            continue;
          }
          const rawText = String(r.row.text ?? "");
          const parsed = safeJsonParse(rawText) as Record<string, unknown> | null;
          const merchant = String(
            parsed?.merchantName ?? (rawText.match(/"merchantName"\s*:\s*"([^"]+)"/)?.[1] ?? ""),
          ).trim();
          const date = parsed?.date ?? (rawText.match(/"date"\s*:\s*"([^"]+)"/)?.[1] ?? null);
          const total = parsed?.total ?? parsed?.totalAmount ?? null;
          const combined = `${merchant} ${rawText}`;
          if ((merchant && EN_NON_FOOD_RE.test(merchant)) || !FOOD_TEXT_RE.test(combined)) {
            stats.rejected_filter++;
            continue;
          }
          const slug = slugify(merchant || `srd-${r.row_idx}`, `srd-${r.row_idx}`);
          candidates.push({
            src: img.src,
            rowIdx: r.row_idx,
            merchant: merchant || slug,
            slug,
            category: classifyFoodCategory(combined, false),
            gt: parsed ?? { merchantName: merchant || null, date, total, raw_text: rawText.slice(0, 1500) },
          });
        }
      }
      stats.candidates = candidates.length;
      console.log(`  SRD candidates=${candidates.length}`);

      await runWithConcurrency(candidates, CONCURRENCY, async (c) => {
        try {
          const buf = await fetchBuffer(c.src);
          const idxStr = String(c.rowIdx).padStart(3, "0");
          await saveCandidate(
            ctx,
            buf,
            500,
            650,
            `en-srd-${idxStr}-${c.slug}`,
            {
              source: stats.source,
              source_id: `train:${c.rowIdx}`,
              language: "en",
              category: c.category,
              detected_merchant: c.merchant,
              ground_truth: c.gt,
            },
            stats,
          );
        } catch (err) {
          stats.failed++;
          console.warn(`  [S4] fail ${c.rowIdx}: ${String(err)}`);
        }
      });
    } catch (err) {
      console.error(`  [S4] ERROR: ${String(err)}`);
    }
    allStats.push(stats);
    console.log(`  -> S4 collected=${stats.collected} deduped=${stats.deduped} filtered=${stats.rejected_filter} quality=${stats.rejected_quality} failed=${stats.failed}`);
  } else if (priorStatsBySource.has("docjay131/receipts-ocr-dataset")) {
    allStats.push(priorStatsBySource.get("docjay131/receipts-ocr-dataset")!);
  }

  // ---------------------------------------------------------------------------
  // SOURCE 5: jsdnrs/ICDAR2019-SROIE (train + test)
  // ---------------------------------------------------------------------------
  if (enabledSources.has("5")) {
    const stats: SourceStats = {
      source: "jsdnrs/ICDAR2019-SROIE",
      label: "HF jsdnrs/ICDAR2019-SROIE",
      url: "https://huggingface.co/datasets/jsdnrs/ICDAR2019-SROIE",
      license: "ICDAR 2019 public benchmark",
      filter_summary: "width>=400, height>=700, SE Asian F&B company match, exclude non-food, cap 3/company, max 60",
      prefix: "sea-sroie-",
      scanned: 0,
      candidates: 0,
      collected: 0,
      deduped: 0,
      rejected_filter: 0,
      rejected_quality: 0,
      failed: 0,
    };
    console.log(`\n[5/6] Collecting ${stats.source}...`);
    try {
      const companyCount = new Map<string, number>();
      const candidates: Array<{ src: string; key: string; split: string; rowIdx: number; company: string; slug: string; category: FoodCategory; gt: Record<string, unknown> }> = [];
      for (const sp of await getHfSplits(stats.source)) {
        const rows = await fetchHfAllRows(stats.source, sp.config, sp.split, 1000);
        for (const r of rows) {
          stats.scanned++;
          const img = r.row.image;
          if (!isImageField(img) || img.width < 400 || img.height < 700) {
            stats.rejected_quality++;
            continue;
          }
          const ent = (r.row.entities && typeof r.row.entities === "object" ? r.row.entities : {}) as Record<string, unknown>;
          const company = String(ent.company ?? "").trim();
          if (!company || !SROIE_FOOD_RE.test(company) || SROIE_REJECT_RE.test(company)) {
            stats.rejected_filter++;
            continue;
          }
          const norm = normalizeKey(company);
          const used = companyCount.get(norm) ?? 0;
          if (used >= 3) {
            stats.rejected_filter++;
            continue;
          }
          companyCount.set(norm, used + 1);
          const words = Array.isArray(r.row.words) ? r.row.words.slice(0, 60) : [];
          candidates.push({
            src: img.src,
            key: String(r.row.key ?? `${sp.split}-${r.row_idx}`),
            split: sp.split,
            rowIdx: r.row_idx,
            company,
            slug: slugify(company, `sroie-${r.row_idx}`),
            category: classifyFoodCategory(`${company} ${words.join(" ")}`, false),
            gt: {
              key: r.row.key ?? null,
              company,
              date: ent.date ?? null,
              address: ent.address ?? null,
              total: ent.total ?? null,
            },
          });
        }
      }
      stats.candidates = candidates.length;
      console.log(`  SROIE candidates=${candidates.length}; saving up to ${MAX_SROIE}.`);

      for (const c of candidates) {
        if (stats.collected >= MAX_SROIE) break;
        try {
          const buf = await fetchBuffer(c.src);
          const idxStr = String(stats.collected + 1).padStart(2, "0");
          await saveCandidate(
            ctx,
            buf,
            400,
            700,
            `sea-sroie-${idxStr}-${c.slug}`,
            {
              source: stats.source,
              source_id: `${c.split}:${c.key}`,
              language: "en",
              category: c.category,
              detected_merchant: c.company,
              ground_truth: c.gt,
            },
            stats,
          );
        } catch (err) {
          stats.failed++;
          console.warn(`  [S5] fail ${c.key}: ${String(err)}`);
        }
      }
    } catch (err) {
      console.error(`  [S5] ERROR: ${String(err)}`);
    }
    allStats.push(stats);
    console.log(`  -> S5 collected=${stats.collected} deduped=${stats.deduped} filtered=${stats.rejected_filter} quality=${stats.rejected_quality} failed=${stats.failed}`);
  } else if (priorStatsBySource.has("jsdnrs/ICDAR2019-SROIE")) {
    allStats.push(priorStatsBySource.get("jsdnrs/ICDAR2019-SROIE")!);
  }

  // ---------------------------------------------------------------------------
  // SOURCE 6: podbilabs/wildreceipt-donut
  // ---------------------------------------------------------------------------
  if (enabledSources.has("6")) {
    const stats: SourceStats = {
      source: "podbilabs/wildreceipt-donut",
      label: "HF podbilabs/wildreceipt-donut",
      url: "https://huggingface.co/datasets/podbilabs/wildreceipt-donut",
      license: "WildReceipt research dataset",
      filter_summary: "width>=700, height>=900, Store+Date+Total+Prod_item non-empty, F&B match, cap 2/store, max 50",
      prefix: "en-wild-",
      scanned: 0,
      candidates: 0,
      collected: 0,
      deduped: 0,
      rejected_filter: 0,
      rejected_quality: 0,
      failed: 0,
    };
    console.log(`\n[6/6] Collecting ${stats.source}...`);
    try {
      const storeCount = new Map<string, number>();
      const candidates: Array<{ src: string; split: string; rowIdx: number; store: string; slug: string; category: FoodCategory; gt: Record<string, unknown> }> = [];
      for (const sp of await getHfSplits(stats.source)) {
        const rows = await fetchHfAllRows(stats.source, sp.config, sp.split, 2000);
        for (const r of rows) {
          stats.scanned++;
          const img = r.row.image;
          if (!isImageField(img) || img.width < 700 || img.height < 900) {
            stats.rejected_quality++;
            continue;
          }
          const parsed = unwrapDoubleJson(r.row.ground_truth);
          const gt = (parsed?.gt_parse && typeof parsed.gt_parse === "object" ? parsed.gt_parse : parsed) as Record<string, unknown> | null;
          if (!gt) {
            stats.rejected_filter++;
            continue;
          }
          const store = String(gt.Store_name_value ?? "").trim();
          const date = String(gt.Date_value ?? "").trim();
          const total = String(gt.Total_value ?? "").trim();
          const prodList = Array.isArray(gt.Prod_list) ? gt.Prod_list : [];
          const prodItemsFromList = prodList
            .map((p) => (p && typeof p === "object" ? String((p as Record<string, unknown>).Prod_item_value ?? "").trim() : ""))
            .filter((s) => s.length > 0);
          const prodItemDirect = gt.Prod_item_value;
          const hasProdItem =
            prodItemsFromList.length > 0 ||
            (Array.isArray(prodItemDirect)
              ? prodItemDirect.length > 0
              : typeof prodItemDirect === "string"
                ? prodItemDirect.trim().length > 0
                : Boolean(prodItemDirect));

          if (!store || !date || !total || !hasProdItem) {
            stats.rejected_filter++;
            continue;
          }
          const combined = `${store} ${prodItemsFromList.join(" ")} ${JSON.stringify(prodItemDirect ?? "")}`;
          if (EN_NON_FOOD_RE.test(store) || !FOOD_TEXT_RE.test(combined)) {
            stats.rejected_filter++;
            continue;
          }
          const norm = normalizeKey(store);
          const used = storeCount.get(norm) ?? 0;
          if (used >= 2) {
            stats.rejected_filter++;
            continue;
          }
          storeCount.set(norm, used + 1);
          candidates.push({
            src: img.src,
            split: sp.split,
            rowIdx: r.row_idx,
            store,
            slug: slugify(store, `wild-${r.row_idx}`),
            category: classifyFoodCategory(combined, false),
            gt,
          });
        }
      }
      stats.candidates = candidates.length;
      console.log(`  WildReceipt candidates=${candidates.length}; saving up to ${MAX_WILD}.`);

      for (const c of candidates) {
        if (stats.collected >= MAX_WILD) break;
        try {
          const buf = await fetchBuffer(c.src);
          const idxStr = String(stats.collected + 1).padStart(2, "0");
          await saveCandidate(
            ctx,
            buf,
            700,
            900,
            `en-wild-${idxStr}-${c.slug}`,
            {
              source: stats.source,
              source_id: `${c.split}:${c.rowIdx}`,
              language: "en",
              category: c.category,
              detected_merchant: c.store,
              ground_truth: c.gt,
            },
            stats,
          );
        } catch (err) {
          stats.failed++;
          console.warn(`  [S6] fail ${c.split}:${c.rowIdx}: ${String(err)}`);
        }
      }
    } catch (err) {
      console.error(`  [S6] ERROR: ${String(err)}`);
    }
    allStats.push(stats);
    console.log(`  -> S6 collected=${stats.collected} deduped=${stats.deduped} filtered=${stats.rejected_filter} quality=${stats.rejected_quality} failed=${stats.failed}`);
  } else if (priorStatsBySource.has("podbilabs/wildreceipt-donut")) {
    allStats.push(priorStatsBySource.get("podbilabs/wildreceipt-donut")!);
  }

  // Build summaries & write manifest.json + SOURCES.md
  const bySource: Record<string, number> = {};
  const byLanguage: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  for (const e of entries) {
    bySource[e.source] = (bySource[e.source] ?? 0) + 1;
    byLanguage[e.language] = (byLanguage[e.language] ?? 0) + 1;
    byCategory[e.category] = (byCategory[e.category] ?? 0) + 1;
  }

  const newlyCollected = entries.length - existingCount;
  const manifest = {
    generated_at: new Date().toISOString(),
    corpus_dir: CORPUS_DIR,
    total_files: entries.length,
    existing_preserved: existingCount,
    newly_collected: newlyCollected,
    summary: {
      by_source: bySource,
      by_language: byLanguage,
      by_category: byCategory,
    },
    source_stats: allStats,
    files: entries,
  };

  await writeFile(join(CORPUS_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

  const mdLines = [
    "# Receipt Corpus Sources",
    "",
    `Generated: ${manifest.generated_at}`,
    `Total images: **${entries.length}** (${existingCount} original preserved + **${newlyCollected} newly collected**).`,
    "",
    "## Collected Sources",
    "",
    "| Source | License | Prefix | Filtering Rule | Scanned | Collected | Deduped | Filtered | Quality Reject | Failed |",
    "| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...allStats.map(
      (s) =>
        `| [${s.label}](${s.url}) | ${s.license} | \`${s.prefix}\` | ${s.filter_summary} | ${s.scanned} | **${s.collected}** | ${s.deduped} | ${s.rejected_filter} | ${s.rejected_quality} | ${s.failed} |`,
    ),
    "",
    "## Language Breakdown",
    "",
    ...Object.entries(byLanguage)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `- \`${k}\`: ${v}`),
    "",
    "## Category Breakdown",
    "",
    ...Object.entries(byCategory)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `- \`${k}\`: ${v}`),
    "",
    "## Re-run Collection",
    "",
    "```powershell",
    "cd apps\\receipt-platform",
    "$env:OCR_SERVICE_URL=\"http://127.0.0.1:8001\"",
    "bun run receipts:collect",
    "```",
    "",
    "> Deduplication is enforced by SHA-256 across both existing and newly downloaded images. Existing receipts are never overwritten, renamed, or deleted.",
    "",
  ];
  await writeFile(join(CORPUS_DIR, "SOURCES.md"), mdLines.join("\n"), "utf8");

  console.log(`\n=== DONE ===`);
  console.log(`Existing preserved: ${existingCount}`);
  console.log(`Newly collected:    ${newlyCollected}`);
  console.log(`Total in corpus:    ${entries.length}`);
  console.log(`Manifest:           ${join(CORPUS_DIR, "manifest.json")}`);
  console.log(`Sources doc:        ${join(CORPUS_DIR, "SOURCES.md")}`);
}

main().catch((err) => {
  console.error("Collector failed:", err);
  process.exit(1);
});
