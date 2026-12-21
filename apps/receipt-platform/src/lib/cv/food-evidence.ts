import { FOOD_CONCEPTS } from "./food-taxonomy";
import { isNonFoodItemName, matchNonFoodMerchant, REJECTABLE_TERMS, STRONG_SINGLE_NON_FOOD_TERMS, termsIn } from "./non-food-terms";

export { isNonFoodItemName, matchNonFoodMerchant };

/** How sure we are that a receipt is food: decided from words on it, never guessed. */
export type FoodEvidence = "food" | "unsure" | "not_food";

export type FoodDocType =
  | "food_receipt"
  | "grocery_mixed"
  | "automotive"
  | "pharmacy"
  | "transport"
  | "fuel"
  | "retail_fashion"
  | "electronics"
  | "telco_credit"
  | "utility"
  | "household"
  | "stationery"
  | "hardware"
  | "healthcare"
  | "entertainment"
  | "logistics"
  | "personal_care"
  | "parking_toll"
  | "hotel"
  | "transfer_proof"
  | "unknown";

/** Bump on every rule change so stored decisions and dashboards can be compared per version. */
export const FOOD_CLASSIFIER_VERSION = 3;

const NON_REJECTABLE_DOC_TYPES = new Set<string>(["food_receipt", "grocery_mixed", "hotel", "transfer_proof", "unknown"]);
const KNOWN_NON_FOOD_DOC_TYPES = new Set<FoodDocType>([
  "automotive",
  "pharmacy",
  "transport",
  "fuel",
  "retail_fashion",
  "electronics",
  "telco_credit",
  "utility",
  "household",
  "stationery",
  "hardware",
  "healthcare",
  "entertainment",
  "logistics",
  "personal_care",
  "parking_toll",
]);

// Ambiguous documents: never rejected, always reviewed by a person.
const HARD_HOTEL_RE = /\b(?:room\s+charge|room\s+rate|check-?in|check-?out|kamar\s+\d+|folio\s+no|lodging|airbnb)\b/i;
const SOFT_HOTEL_RE = /\b(?:hotel|marriott|hilton|hyatt)\b/i;
const DELIVERY_CONTEXT_RE = /\b(?:deliver\s+to|delivery\s+fee|alamat\s+pengiriman|lokasi\s+pengantaran|ongkos\s+kirim|ongkir)\b/i;
const STRONG_TRANSFER_RE =
  /\b(?:transfer\s+berhasil|bukti\s+transfer|transaksi\s+berhasil|pembayaran\s+berhasil|m-?transfer|kirim\s+uang\s+berhasil|bi-?fast|virtual\s+account|rekening\s+tujuan|bank\s+tujuan|penerima\s*:|livin'?|brimo|bni\s+mobile|venmo|zelle)\b/i;
const SOFT_TRANSFER_RE = /\b(?:no\.?\s*ref(?:erensi)?|ref\.?\s*id)\b/i;

// Note: bare "menu" is intentionally excluded so "Menu Service Berkala" on workshop invoices never triggers food.
const FOOD_PLACE_RE =
  /\b(?:restaurants?|restoran|resto|caf[eé]|warung|warteg|kedai|kantin|dapur|depot|pujasera|catering|katering|kitchen|bakery|bakers|patisserie|confectionery|cake\s+house|noodle\s+house|coffee\s+house|tea\s+house|roastery|kopitiam|kopitam|bistro|diner|grill|tavern|pub|steakhouse|pizzeria|taqueria|trattoria|eatery|deli|cr[eê]perie|gelateria|food\s+court|seafood|grabfood|gofood|shopeefood|mcdelivery|ubereats|doordash|makanan|minuman|food\s+n\s+beverage|food\s+services|japanese\s+cuisine|thai\s+express|chickenland|roasted\s+delights|yogurtland|kfc|mcdonald'?s|burger\s+king|carl'?s\s+jr|chili'?s|nando'?s|wendy'?s|five\s+guys|in-?n-?out|shake\s+shack|panda\s+express|starbucks|dunkin'?|subway|hokben|solaria|richeese|gacoan|yoshinoya|marugame|trader\s+joe'?s|whole\s+foods|winco\s+foods|food\s+lion|all\s+about\s+food|wings\s*&\s*things|japanese\s+steak|buffet|masakan\s+padang|rm\s+padang)\b/i;

// Packaged groceries and meal words the dish taxonomy doesn't cover.
// Keep "gudeg" OUT so unknown-dish tests (U11, U20, food-gate-pg, chat-tdd-scenarios) stay valid.
const GROCERY_FOOD_RE =
  /\b(?:indomie|mie\s+instan|roti|susu|telur|beras|gula|minyak\s+goreng|air\s+mineral|biskuit|cokelat|coklat|keripik|snack|yoghurt|yogurt|sosis|nugget|buah|apel|jeruk|sayur|daging|keju|mentega|selai|sereal|permen|wafer|breakfast|sarapan|lunch|dinner|makan\s+siang|makan\s+malam|ayam|sapi|kambing|dendeng|rames|empal|rawon|coto|konro|opor|semur|tongseng|gulai|lontong|ketupat|kangkung|lalapan|sambal|tempe|tofu|edamame|gyoza|takoyaki|katsu|yakiniku|shabu|bento|onigiri|bibimbap|bibimbab|soondubu|sundubu|jap\s*chae|gochujang|makoli|makgeolli|kimchi|bulgogi|tteokbokki|kimbap|gimbap|beef|pork|chicken|ckn|mutton|lamb|turkey|steak|ribs|wings?|brisket|bacon|ham|sausage|salami|meatballs?|kottbullar|poutine|dim\s*sum|arabica|v60|you\s*-?\s*c\s*1000|salmon|tuna|shrimp|prawn|oysters?|clams?|mussels?|scallops?|lobster|rice|biryani|curry|kari|dosa|kaldosa|samosa|naan|paneer|dal|masala|tandoori|empanada|chicharron|albondigas|mole|guacamole|waffles?|pancakes?|omelette?|eggs?|toast|bread|buns?|sandwich|wrap|panini|hot\s*dog|cheese|butter|chili|chile|beans|corn|potato(?:es)?|tomato(?:es)?|carrots?|cucumbers?|mushrooms?|spinach|broccoli|sprouts|olives|apples?|bananas?|mango|mangga|nanas|pineapple|strawberry|pisang|choco|chocolate|cookies?|muffin|cupcake|pie|pudding|puding|crepe|tiramisu|macaron|sorbet|milk|smoothie|milkshake|frappe|cold\s+brew|macchiato|chai|kombucha|beer|wine|ale|lager|vodka|tequila|whiskey|mojito|margarita|cocktail|michelada|cider|sake|soju|beverage|meals?|entree|appetizer|dessert|eggroll|dipper|kue|oden|hakau)\b/i;

const FOOD_PLATFORMS = new Set(["grabfood", "gofood", "shopeefood", "ubereats", "doordash"]);
const NON_FOOD_CATEGORIES = new Set(["other", "non_food"]);

// Lines whose words describe location, routing, notes, promos, or a recipient rather than what was purchased.
const CONTEXT_ONLY_LINE_RE =
  /^\s*(?:jl|jln|jalan)\.?\b|\b(?:alamat|address|komplek|kec\.|kab\.|kel\.|penjemputan|titik\s+jemput|tujuan|pickup\s*(?:location|address|point|:)|drop-?off|lokasi\s+jemput|bill\s+to|ship\s+to|deliver\s+to|sender|pengirim|kepada|customer|pelanggan|pasien|patient|nama|kasir|penerima|note|catatan)\s*[:.]?|\b(?:free|gratis)\b.*\b(?:while\s+waiting|sambil\s+menunggu|teh|kopi|coffee|tea)\b|\b(?:food\s+court\s+(?:entrance|exit|gate|level|floor|parking))\b|\b\d{1,5}\s+[A-Za-z][A-Za-z0-9.\s]{1,30}\b(?:street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd\.?|drive|dr\.?|lane|ln\.?)\b/i;
// Homonym phrases whose sub-words look like food/drink but never mean a meal.
const HOMONYM_LINE_RE =
  /\b(?:foto\s*kopi|tea\s+tree(?:\s+oil)?|pasta\s+(?:gigi|thermal)|minyak\s+ikan|rontgen\s+dada|poli\s+paru|aqua\s*fresh\s+(?:toothpaste|mouthwash|pasta|sikat)|obat\s+.*\brasa\b|menu\s+service|deli\s+tools|allergy\s+panel|apple\s+(?:watch|iphone|ipad|macbook|airpods|care|pencil|store)|chocolate\s+brown\s+paint|wine\s+red)\b/i;
// Retail item descriptors (scents/colors/gadgets/apparel/cosmetics) paired with non-food products.
const NON_FOOD_ITEM_PREFIX_RE =
  /\b(?:sabun|shampoo|sampo|deterjen|detergent|kaos|kemeja|celana|jaket|sepatu|baju|sandal|hoodie|cardigan|blazer|scarf|t-?shirt|jeans|obat|sirup\s+obat|lip\s+balm|body\s+scrub|lotion|sunscreen|moisturizer|paint|folder|hammer|iphone|apple\s+watch|allergy\s+(?:panel|test|screen))\b/i;

/**
 * Strip address, ride-routing, recipient, and known non-food/homonym lines before scanning raw OCR text
 * for positive food evidence. Prevents "Jl. Raya Kebon Jeruk", "Penjemputan: Cafe Kopi Kenangan",
 * "Kaos Coklat", or "Foto Kopi A4" from flipping a clear non-food bill into food.
 */
export function stripNonFoodContextLines(rawText: string, nonFoodItemNames: readonly string[] = []): string {
  const nonFoodSet = new Set(nonFoodItemNames.map((n) => n.trim().toLowerCase()).filter((n) => n.length >= 3));
  return rawText
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (CONTEXT_ONLY_LINE_RE.test(trimmed)) return false;
      if (HOMONYM_LINE_RE.test(trimmed)) return false;
      if (NON_FOOD_ITEM_PREFIX_RE.test(trimmed)) return false;
      if (isNonFoodItemName(trimmed)) return false;
      const lower = trimmed.toLowerCase();
      for (const nf of nonFoodSet) {
        if (lower.includes(nf)) return false;
      }
      return true;
    })
    .join("\n");
}

function isFoodText(text: string): boolean {
  if (!text.trim()) return false;
  return GROCERY_FOOD_RE.test(text) || FOOD_CONCEPTS.some((c) => c.patterns.some((p) => p.test(text)));
}

export interface FoodGateInput {
  merchant_name: string;
  platform?: string | null;
  total_amount?: number;
  /** Optional VLM-supplied document type hint (P1.3); can tighten the gate, never bypass local rules. */
  doc_type?: string | null;
  items: ReadonlyArray<{ raw_name: string; category?: string | null; line_total?: number; is_food?: boolean | null }>;
  /** Full OCR text, when available: only used to find evidence, never stored by the classifier. */
  rawText?: string | null;
}

export interface FoodClassification {
  tier: FoodEvidence;
  docType: FoodDocType;
  /** Short machine codes, safe to log and show: no receipt text beyond matched trade words. */
  reasons: string[];
  /** Per item: true = food, false = known non-food, null = unknown (counted as food, footnoted). */
  itemIsFood: Array<boolean | null>;
  /** Known non-food lines plus their share of fees, as part of total_amount. 0 when nothing is excluded. */
  nonFoodAmount: number;
  /** True when a person must look before this can count (ambiguous document type). */
  needsReview: boolean;
  version: number;
}

/**
 * Grade a receipt (v3, field-aware). Rules, in order:
 * 1. hotel bill → unsure + review (mixes room and meals);
 * 2. transfer/payment proof without food lines → unsure + review;
 * 3. every extracted item is non-food (with 0 food lines) → not_food (rejected);
 * 4. VLM explicit non-food doc_type (with 0 food lines and no food merchant) → not_food (rejected);
 * 5. food evidence from items, merchant/platform, or sanitized non-context lines → food
 *    (mixed basket when non-food lines are also present; known non-food lines excluded via nonFoodAmount);
 * 6. ≥2 distinct trade words, or unambiguous non-food merchant + ≥1 trade word (or empty items) → not_food;
 * 7. otherwise unsure: counted, with a footnote, never rejected.
 */
export function classifyReceipt(input: FoodGateInput): FoodClassification {
  const names = input.items.map((i) => i.raw_name);
  const vlmDoc = input.doc_type?.trim().toLowerCase() ?? "";
  const hasNonFoodVlmDoc = Boolean(vlmDoc && !NON_REJECTABLE_DOC_TYPES.has(vlmDoc) && KNOWN_NON_FOOD_DOC_TYPES.has(vlmDoc as FoodDocType));
  const itemLexicalFood = input.items.map((i) => !isNonFoodItemName(i.raw_name) && !HOMONYM_LINE_RE.test(i.raw_name) && !NON_FOOD_ITEM_PREFIX_RE.test(i.raw_name) && isFoodText(i.raw_name));
  const lexicalFoodLines = itemLexicalFood.filter(Boolean).length;
  const itemIsFood = input.items.map((i, idx): boolean | null => {
    if (i.is_food === false || i.category === "non_food" || isNonFoodItemName(i.raw_name)) return false;
    // Ignore VLM category hints when the VLM itself also declared a non-food doc_type (e.g. Jasa Las tagged entree on automotive).
    if (itemLexicalFood[idx] || (!hasNonFoodVlmDoc && i.category && !NON_FOOD_CATEGORIES.has(i.category))) return true;
    return null;
  });
  const foodLines = itemIsFood.filter((f) => f === true).length;
  const nonFoodLines = itemIsFood.filter((f) => f === false).length;
  const unknownLines = itemIsFood.length - foodLines - nonFoodLines;
  const nonFoodItemNames = input.items.filter((_, idx) => itemIsFood[idx] === false).map((i) => i.raw_name);
  const lineCounts = [`food_lines:${foodLines}`, `non_food_lines:${nonFoodLines}`, `unknown_lines:${unknownLines}`];

  const fullText = [input.merchant_name, ...names, input.rawText ?? ""].join("\n");
  const base = { itemIsFood, version: FOOD_CLASSIFIER_VERSION };

  const lineSum = input.items.reduce((s, i) => s + (i.line_total ?? 0), 0);
  const nonFoodLineSum = input.items.reduce((s, i, idx) => s + (itemIsFood[idx] === false ? (i.line_total ?? 0) : 0), 0);
  const total = input.total_amount ?? lineSum;
  // Fees and discounts are split by each line's share, so food + non-food always adds back to the total.
  const nonFoodAmount = lineSum > 0 ? Math.round(((total * nonFoodLineSum) / lineSum) * 100) / 100 : 0;

  const merchantForFoodPlace = input.merchant_name.replace(/\b(?:home|office)\s+depot\b/gi, "");
  const foodMerchant = FOOD_PLACE_RE.test(merchantForFoodPlace) || FOOD_PLATFORMS.has(input.platform ?? "");

  const rawHeaderLines = input.rawText
    ? input.rawText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !CONTEXT_ONLY_LINE_RE.test(l))
        .slice(0, 4)
        .join(" ")
    : "";
  const hasDeliveryContext = DELIVERY_CONTEXT_RE.test(fullText);
  const isHotelBill =
    HARD_HOTEL_RE.test(fullText) ||
    (!foodMerchant &&
      !hasDeliveryContext &&
      (SOFT_HOTEL_RE.test(input.merchant_name) || (lexicalFoodLines === 0 && SOFT_HOTEL_RE.test(fullText)) || SOFT_HOTEL_RE.test(rawHeaderLines)));
  if (isHotelBill) {
    return { ...base, tier: "unsure", docType: "hotel", reasons: ["doc:hotel", ...lineCounts], nonFoodAmount, needsReview: true };
  }

  // A payment screen to "Warung X" (even with 1 recipient/memo line that looks like food) is not proof of what was bought.
  // Soft receipt ref labels (Ref. ID / No. Ref) only hold when there are no food lines and no food merchant.
  const isTransferProof =
    !FOOD_PLATFORMS.has(input.platform ?? "") &&
    ((lexicalFoodLines < 2 && STRONG_TRANSFER_RE.test(fullText)) ||
      (lexicalFoodLines === 0 && !foodMerchant && SOFT_TRANSFER_RE.test(fullText)));
  if (isTransferProof) {
    return { ...base, tier: "unsure", docType: "transfer_proof", reasons: ["doc:transfer_proof", ...lineCounts], nonFoodAmount: 0, needsReview: true };
  }

  // Score non-food trade terms on full text (before stripping), so merchant/header/line signals are all seen.
  const scored = REJECTABLE_TERMS.map(([type, re]) => ({ type, terms: termsIn(re, fullText) })).sort(
    (a, b) => b.terms.length - a.terms.length,
  );
  const allTerms = [...new Set(scored.flatMap((s) => s.terms))];
  // Drop address/routing lines and priced/summary/parking lines before slicing header lines,
  // keeping business headers (e.g. line 3 "ST:TIONERY SDN. BHD") while ignoring body notes like "Parkir Bengkel".
  const HEADER_BODY_SKIP_RE = /\b(?:total|subtotal|parkir|parking|cash|tunai|jumlah)\b|\b\d{1,3}(?:[.,]\d{3})+\b|\$\s*\d+/i;
  const rawHeader = input.rawText
    ? input.rawText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !CONTEXT_ONLY_LINE_RE.test(l) && !HEADER_BODY_SKIP_RE.test(l))
        .slice(0, 4)
        .join(" ")
    : "";
  const nonFoodMerchant = matchNonFoodMerchant(input.merchant_name) ?? matchNonFoodMerchant(rawHeader);

  const pickNonFoodDocType = (): FoodDocType => {
    if (nonFoodMerchant && (scored[0]?.terms.length ?? 0) <= 1) return nonFoodMerchant;
    if (scored[0] && scored[0].terms.length > 0) return scored[0].type;
    if (nonFoodMerchant) return nonFoodMerchant;
    return "household";
  };

  // All extracted lines are known non-food (decision §6.2): reject immediately regardless of colors/scents/text.
  const allLinesNonFood = input.items.length > 0 && foodLines === 0 && nonFoodLines === input.items.length;
  if (allLinesNonFood) {
    const docType = pickNonFoodDocType();
    return {
      ...base,
      tier: "not_food",
      docType,
      reasons: [`doc:${docType}`, ...(allTerms.length ? [`terms:${allTerms.slice(0, 6).join(",")}`] : []), ...lineCounts],
      nonFoodAmount,
      needsReview: false,
    };
  }

  // P1.3 VLM parity: an explicit non-food doc_type from a vision model rejects when there are no lexical food items or food merchant.
  if (hasNonFoodVlmDoc && lexicalFoodLines === 0 && !foodMerchant) {
    const docType = vlmDoc as FoodDocType;
    return {
      ...base,
      tier: "not_food",
      docType,
      reasons: [`doc:${docType}`, `vlm_doc:${docType}`, ...(allTerms.length ? [`terms:${allTerms.slice(0, 6).join(",")}`] : []), ...lineCounts],
      nonFoodAmount,
      needsReview: false,
    };
  }

  // Sanitize rawText before checking positive food evidence (blocks address/pickup/color/scent/homonym bypasses).
  const sanitizedRaw = input.rawText ? stripNonFoodContextLines(input.rawText, nonFoodItemNames) : "";
  const safeItemNames = input.items
    .filter((i, idx) => itemIsFood[idx] !== false && !HOMONYM_LINE_RE.test(i.raw_name) && !NON_FOOD_ITEM_PREFIX_RE.test(i.raw_name))
    .map((i) => i.raw_name);
  const safeMerchant = nonFoodMerchant && !foodMerchant ? "" : input.merchant_name;
  // When the merchant is unambiguously non-food and not a food place, require item-level food evidence rather than rawText color/brand words.
  const sanitizedText =
    nonFoodMerchant && !foodMerchant && input.items.length > 0
      ? safeItemNames.join("\n")
      : [safeMerchant, ...safeItemNames, sanitizedRaw].filter(Boolean).join("\n");

  const sanitizedFoodPlace = foodMerchant || (nonFoodMerchant ? false : FOOD_PLACE_RE.test(sanitizedText));
  const hasSanitizedFoodWords = isFoodText(sanitizedText);

  if (foodLines > 0 || sanitizedFoodPlace || hasSanitizedFoodWords) {
    const reasons = [sanitizedFoodPlace ? "food_place" : "food_words", ...lineCounts];
    return {
      ...base,
      tier: "food",
      docType: nonFoodLines > 0 ? "grocery_mixed" : "food_receipt",
      reasons,
      nonFoodAmount,
      needsReview: false,
    };
  }

  const strongSingleHit = STRONG_SINGLE_NON_FOOD_TERMS.map(([type, re]) => ({ type, terms: termsIn(re, fullText) })).find(
    (s) => s.terms.length > 0,
  );
  // Avoid rejecting café tropes ("Bengkel Perut" + unknown dish "Gudeg Komplit") when the only trade word came from the merchant name.
  const onlyMerchantHitWithUnknownItems =
    input.items.length > 0 && nonFoodLines === 0 && allTerms.length === 1 && !strongSingleHit;
  if (
    !onlyMerchantHitWithUnknownItems &&
    (allTerms.length >= 2 || strongSingleHit || (nonFoodMerchant !== null && (allTerms.length >= 1 || input.items.length === 0)))
  ) {
    const docType = strongSingleHit ? strongSingleHit.type : pickNonFoodDocType();
    const loggedTerms = allTerms.length ? allTerms : (strongSingleHit?.terms ?? []);
    return {
      ...base,
      tier: "not_food",
      docType,
      reasons: [`doc:${docType}`, ...(loggedTerms.length ? [`terms:${loggedTerms.slice(0, 6).join(",")}`] : ["merchant_match"]), ...lineCounts],
      // Only known non-food lines: if a person approves it anyway, the rest still counts as their food spend.
      nonFoodAmount,
      needsReview: false,
    };
  }

  return { ...base, tier: "unsure", docType: "unknown", reasons: ["no_food_evidence", ...lineCounts], nonFoodAmount, needsReview: false };
}

/** True when the text alone is a non-food bill: used by the OCR parser before it extracts items. */
export function looksLikeNonFoodBill(text: string): boolean {
  return classifyReceipt({ merchant_name: "", items: [], rawText: text }).tier === "not_food";
}

/** Tier only, for read paths that have merchant + items but no stored decision. */
export function classifyFoodEvidence(
  merchantName: string,
  items: ReadonlyArray<{ raw_name: string; category?: string | null }>,
): FoodEvidence {
  return classifyReceipt({ merchant_name: merchantName, items }).tier;
}

const DOC_LABELS: Record<FoodDocType, string> = {
  food_receipt: "food receipt",
  grocery_mixed: "grocery receipt",
  automotive: "car or motorbike workshop invoice",
  pharmacy: "pharmacy receipt",
  transport: "ride or transport receipt",
  fuel: "fuel receipt",
  retail_fashion: "clothing receipt",
  electronics: "electronics receipt",
  telco_credit: "phone credit receipt",
  utility: "utility bill",
  household: "household goods receipt",
  stationery: "stationery or printing receipt",
  hardware: "hardware or home improvement receipt",
  healthcare: "medical or clinic bill",
  entertainment: "movie or event ticket",
  logistics: "shipping or courier receipt",
  personal_care: "salon or personal care receipt",
  parking_toll: "parking or toll receipt",
  hotel: "hotel bill",
  transfer_proof: "payment or transfer proof",
  unknown: "receipt",
};

/** Message stored as failure_reason and shown to the user when an upload is rejected. */
export function rejectionMessage(docType: FoodDocType): string {
  return `Only food receipts are supported. This looks like a ${DOC_LABELS[docType]}, so it was not saved and the image was deleted.`;
}
