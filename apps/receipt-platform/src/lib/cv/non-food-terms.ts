import type { FoodDocType } from "./food-evidence";

// Trade words that never appear on food bills. Kept to unambiguous terms: a false hit here can reject real food.
// Avoid bare generic words (parkir, bar, oil, gas, salt, cream, paper, plastik, bag, ticket, pass, pen, box, cup, glass, card, charge, service, delivery, shipping, vitamin, kiloan, dress, tiki, resep, solar, barber, maxim, jne, tang, palu, paku, semen, gallon).
export const REJECTABLE_TERMS: ReadonlyArray<readonly [FoodDocType, RegExp]> = [
  [
    "automotive",
    /\b(?:bengk[e3]l|suku\s+cadang|spare\s*parts?|radiator|bumper|fender|knalpot|kampas\s+rem|ganti\s+oli|oli\s+mesin|busi|velg|no\.?\s*rangka|no\.?\s*mesin|no\.?\s*polisi|ketok|pengecatan|body\s+reapir|body\s+repair|tune\s*up|aki\s+mobil|autozone|jiffy\s+lube|auto2000|planet\s+ban|shop\s*&\s*drive|ahass|oil\s+change|brake\s+pads?|wiper\s+blade|tire\s+rotation|air\s+filter|spark\s+plug|wheel\s+alignment|spooring|balancing|cuci\s+mobil|cuci\s+motor|tambal\s+ban|servi[cs]e\s+(?:mobil|motor|berkala))\b/gi,
  ],
  [
    "pharmacy",
    /\b(?:apot[ie]k|pharmacy|farmasi|k-?24|kimia\s+farma|guardian|watsons|century\s+pharma|halodoc|cvs(?:\s+pharmacy)?|walgreens|rite\s+aid|resep\s+(?:dokter|obat|medis|farmasi)|prescription|paracetamol|parasetamol|amoxicillin|ibuprofen|tylenol|advil|panadol|bodrex|promag|antangin|tolak\s+angin|band-?aid|obat\s+(?:batuk|demam|maag|tetes|luar|keras|flu)|obat|tetes\s+mata|minyak\s+kayu\s+putih|minyak\s+ikan|betadine|hansaplast|salep|sirup\s+obat|suplemen|kapsul|kaplet|tablet\s+\d+\s*mg|vitamin\s+[a-e]\s*\d+)\b/gi,
  ],
  [
    "transport",
    /\b(?:grab\s*car|grab\s*bike|go\s*-?\s*car|go\s*-?\s*ride|maxim\s+(?:ride|bike|car|ojek|taxi)|indrive|uber\s*x|uber\s+comfort|uber\s+black|lyft|bluebird|taksi|taxi|detail\s+perjalanan|tarif\s+perjalanan|biaya\s+perjalanan|trip\s+fare|ride\s+fare|penjemputan|titik\s+jemput|pickup\s+location|drop-?off|tujuan\s+pengantaran|jarak\s+tempuh|tiket\s+kereta|tiket\s+pesawat|boarding\s+pass|kereta\s+api|commuter\s+line|transjakarta|mrt\s+jakarta|whoosh|garuda\s+indonesia|lion\s+air|citilink|airasia)\b/gi,
  ],
  [
    "fuel",
    /\b(?:pertalite|pertamax|pertamina\s+dex|dexlite|bensin|biosolar|solar\s+\d+(?:[.,]\d+)?\s*l|spbu|shell\s+super|shell\s+v-?power|v-?power|unleaded|regular\s+gas|premium\s+gas|diesel\s+fuel|fuel\s+pump|pump\s*#?\s*\d+|chevron|exxon|mobil\s+1)\b/gi,
  ],
  [
    "retail_fashion",
    /\b(?:uniqlo|zara|h\s*&\s*m|pull\s*&\s*bear|sports?\s+station|charles\s*&\s*keith|nike|adidas|skechers|old\s+navy|kaos|kemeja|celana|jaket|sepatu|sandal|hoodie|kaus\s+kaki|baju|t-?shirt|jeans|sneakers|socks|sweater|cardigan|blazer|scarf|(?:midi|maxi|mini|summer|evening|cotton|floral|knit|linen|silk|party)\s+dress|dress\s+(?:shirt|pants|shoes)|tas\s+ransel|dompet\s+kulit|ikat\s+pinggang|pakaian|apparel)\b/gi,
  ],
  [
    "electronics",
    /\b(?:erafone|ibox|digimap|best\s+buy|apple\s+store|micro\s+center|electronic\s+city|apple\s+watch|iphone\s+\d+|charger|kabel|headset|earphone|earbuds|airpods|power\s*bank|usb-?c|usb|hdmi|lightning\s+cable|adapter|adaptor|keyboard|mousepad|wireless\s+mouse|monitor|ssd|flashdisk|memory\s+card|sd\s+card|pasta\s+thermal|thermal\s+paste|screen\s+protector|laptop|smartphone|tempered\s+glass|casing\s+hp|softcase)\b/gi,
  ],
  [
    "telco_credit",
    /\b(?:pulsa|isi\s+ulang\s+pulsa|paket\s+data|paket\s+telpon|kuota\s+internet|voucher\s+data|telkomsel|indosat|smartfren|xl\s+axiata|tri\s+indonesia|by\.?u|axis|at\s*&\s*t|verizon|t-?mobile|voucher\s+game|top\s*up\s+game|prepaid\s+top\s*up|monthly\s+plan)\b/gi,
  ],
  [
    "utility",
    /\b(?:token\s+listrik|tagihan\s+listrik|tagihan\s+air|tagihan\s+internet|tagihan\s+tv|pdam|bpjs|iuran\s+bpjs|pln|pbb|indihome|biznet|myrepublic|first\s+media|telkom|electricity\s+bill|water\s+bill|internet\s+bill|gas\s+bill|utility\s+bill)\b/gi,
  ],
  [
    "household",
    /\b(?:laundry|(?:laundry|cuci|setrika)\s+kiloan|cuci\s+setrika|dry\s+clean(?:ing)?|dish\s+soap|laundry\s+detergent|paper\s+towels?|toilet\s+paper|toothpaste|toothbrush|mouthwash|body\s+wash|hand\s+soap|facial\s+wash|sabun\s+cuci|sabun\s+mandi|sabun|pasta\s+gigi|sikat\s+gigi|shampoo|sampo|tisu|tissue|deterjen|detergent|pelembut\s+pakaian|pembersih\s+lantai|karbol|pel\s+lantai|sapu|spons\s+cuci|pewangi|pembalut|popok|diapers?|pampers|rokok|korek\s+api|gas\s+elpiji|lpg|baterai|batteries|alkaline|obat\s+nyamuk|kantong\s+sampah|trash\s+bags?|bin\s+liner|aqua\s*fresh\s+(?:toothpaste|mouthwash|pasta|sikat))\b/gi,
  ],
  [
    "stationery",
    /\b(?:gramedia|stationer\w*|st[:.\s]*tionery|foto\s*kopi|photocopy|jilid\s+spiral|alat\s+tulis|atk|pulpen|bolpoin|pensil|buku\s+tulis|kertas\s+(?:a4|f4|hvs)|copy\s+paper|ballpoint|stapler|binder|folder|tinta\s+printer|ink\s+cartridge|toner|office\s+depot|staples)\b/gi,
  ],
  [
    "hardware",
    /\b(?:ace\s+hardware|mitra\s*10|depo\s+bangunan|mr\.?\s*diy|ikea|home\s+depot|lowe'?s|toko\s+bangunan|obeng|tang\s+(?:kombinasi|potong|buaya|jepit|lancip)|palu\s+(?:besi|karet|kambing)|paku\s+(?:beton|kayu|payung)|baut|mur\s+baut|cat\s+tembok|kuas\s+cat|paint|lampu\s+led|bohlam|light\s+bulb|stop\s+kontak|kabel\s+roll|extension\s+cord|drywall|screws|hammer|kunci\s+inggris|gembok|pipa\s+pvc|semen\s+\d+\s*kg|keramik)\b/gi,
  ],
  [
    "healthcare",
    /\b(?:rumah\s+sakit|rsud|klinik|puskesmas|konsultasi\s+dokter|biaya\s+dokter|dokter\s+(?:umum|gigi|spesialis)|laboratorium|tes\s+darah|rontgen|x-?ray|poli\s+(?:umum|gigi|paru|anak|mata|tht)|rawat\s+(?:jalan|inap)|biaya\s+tindakan|biaya\s+administrasi\s+rs|hospital|medical\s+clinic|dental\s+clinic|co-?pay|blood\s+test|allergy\s+panel)\b/gi,
  ],
  [
    "entertainment",
    /\b(?:cinema\s+xxi|cinepolis|cgv\s+cinemas?|bioskop|tiket\s+nonton|movie\s+ticket|amc\s+theatres?|regal\s+cinema|tiket\s+masuk\s+(?:konser|wisata|wahana)|tiket\s+konser)\b/gi,
  ],
  [
    "logistics",
    /\b(?:jne\s+(?:express|yes|reg|oke|cargo|ekspedisi|kurir)|j\s*&\s*t|sicepat|anteraja|pos\s+indonesia|tiki\s+(?:express|cargo|ekspedisi|kurir)|ninja\s+xpress|resi\s+pengiriman|no\.?\s*resi|berat\s+paket|ongkir\s+paket|fedex|ups\s+store|usps|shipping\s+label|parcel\s+delivery)\b/gi,
  ],
  [
    "personal_care",
    /\b(?:barbershop|barber\s+shop|potong\s+rambut|cukur\s+rambut|haircut|salon\s+(?:kecantikan|rambut)|creambath|manicure|pedicure|skincare|sunscreen|moisturizer|facial\s+serum|body\s+scrub|lip\s+balm|lotion|lipstick|eyeliner|mascara|bedak\s+(?:tabur|padat|salicyl)|parfum|eau\s+de\s+parfum|deodorant|deodoran|tea\s+tree\s+oil|sephora|sociolla|gym\s+membership|fitness\s+first|celebrity\s+fitness)\b/gi,
  ],
  [
    "parking_toll",
    /\b(?:secure\s+parking|parking\s+garage|tiket\s+parkir|parking\s+(?:ticket|fee|pass)|gerbang\s+tol|jasa\s+marga|e-?toll|tarif\s+tol|kartu\s+tol|toll\s+road)\b/gi,
  ],
];

// Unambiguous non-food merchant / brand patterns used when deciding document-level identity.
// Note: IKEA is intentionally omitted here because IKEA Bistro/Restaurant sells meatballs & meals.
const STRONG_NON_FOOD_MERCHANTS: ReadonlyArray<readonly [FoodDocType, RegExp]> = [
  ["automotive", /\b(?:bengk[e3]l|ahass|auto2000|autozone|jiffy\s+lube|planet\s+ban|shop\s*&\s*drive)\b/i],
  ["pharmacy", /\b(?:apot[ie]k|kimia\s+farma|pharmacy|cvs|walgreens|rite\s+aid|guardian|watsons|century\s+pharma)\b/i],
  ["transport", /\b(?:grab\s*car|grab\s*bike|go\s*-?\s*car|go\s*-?\s*ride|bluebird|uber\s*x|uber\s+comfort|uber\s+black|lyft|maxim\s+(?:ride|bike|car|ojek|taxi)|indrive)\b/i],
  ["fuel", /\b(?:spbu|shell\s+station|chevron|exxon)\b/i],
  ["retail_fashion", /\b(?:uniqlo|zara|h\s*&\s*m|pull\s*&\s*bear|sports?\s+station|nike\s+store|adidas|old\s+navy)\b/i],
  ["electronics", /\b(?:erafone|ibox|digimap|best\s+buy|apple\s+store|micro\s+center|electronic\s+city|toko\s+komputer)\b/i],
  ["telco_credit", /\b(?:konter\s+pulsa|counter\s+hp|t-?mobile\s+store|verizon\s+wireless)\b/i],
  ["utility", /\b(?:indihome|biznet|myrepublic|first\s+media|city\s+utilities|pdam)\b/i],
  ["household", /\b(?:laundry|dry\s+clean(?:ing)?)\b/i],
  ["stationery", /\b(?:gramedia|stationer\w*|st[:.\s]*tionery|foto\s*kopi|photocopy|toko\s+atk|staples|office\s+depot)\b/i],
  ["hardware", /\b(?:ace\s+hardware|mitra\s*10|depo\s+bangunan|mr\.?\s*diy|home\s+depot|lowe'?s|toko\s+bangunan)\b/i],
  ["healthcare", /\b(?:rumah\s+sakit|rsud|klinik|puskesmas|laboratorium\s+prodia|hospital|medical\s+clinic|dental\s+clinic)\b/i],
  ["entertainment", /\b(?:cinema\s+xxi|cgv\s+cinemas?|cinepolis|bioskop|amc\s+theatres?|regal\s+cinema)\b/i],
  ["logistics", /\b(?:jne\s+(?:express|yes|reg|oke|cargo|ekspedisi|kurir)|j\s*&\s*t|sicepat|anteraja|pos\s+indonesia|fedex|ups\s+store|usps)\b/i],
  ["personal_care", /\b(?:barbershop|barber\s+shop|salon\s+(?:kecantikan|rambut)|sociolla|sephora|skincare\s+official|fitness\s+first|celebrity\s+fitness)\b/i],
  ["parking_toll", /\b(?:secure\s+parking|parking\s+garage|jasa\s+marga|toll\s+road)\b/i],
];

// Multi-word phrases that are unambiguously non-food even on a single-line bill at a generic vendor (e.g. Alfamart, Event Loket).
export const STRONG_SINGLE_NON_FOOD_TERMS: ReadonlyArray<readonly [FoodDocType, RegExp]> = [
  ["utility", /\b(?:iuran\s+bpjs|bpjs\s+kesehatan|token\s+listrik|tagihan\s+(?:listrik|air|internet|tv))\b/gi],
  ["entertainment", /\b(?:tiket\s+(?:masuk\s+)?konser|tiket\s+nonton|movie\s+ticket)\b/gi],
  ["telco_credit", /\b(?:isi\s+ulang\s+pulsa|pulsa\s+(?:telkomsel|indosat|smartfren|xl|tri|axis))\b/gi],
  ["automotive", /\b(?:no\.?\s*rangka|no\.?\s*mesin|ganti\s+oli\s+mesin)\b/gi],
  ["pharmacy", /\b(?:resep\s+dokter)\b/gi],
];

export const termsIn = (re: RegExp, text: string): string[] =>
  [...new Set((text.match(re) ?? []).map((m) => m.toLowerCase().replace(/\s+/g, " ")))];

/** Returns the unambiguous non-food document type for a merchant/header name, or null. */
export function matchNonFoodMerchant(merchantOrHeader: string): FoodDocType | null {
  const s = merchantOrHeader.trim();
  if (!s) return null;
  for (const [docType, re] of STRONG_NON_FOOD_MERCHANTS) {
    if (re.test(s)) return docType;
  }
  return null;
}

/** True when an item name is a known non-food product. Checked before the food dictionary ("Pasta Gigi" is not pasta). */
export function isNonFoodItemName(name: string): boolean {
  // Popular Indonesian vitamin-C beverage ("You C1000 Vitamin C 1000") is a drink, not pharmacy medicine.
  if (/\byou\s*-?\s*c\s*1000\b/i.test(name)) return false;
  return REJECTABLE_TERMS.some(([, re]) => termsIn(re, name).length > 0);
}
