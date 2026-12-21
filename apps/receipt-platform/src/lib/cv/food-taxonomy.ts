import type { FoodCategory } from "../ports";
import { expandIndonesianFoodShorthand } from "./id-receipt-bank";
import { isNonFoodItemName } from "./non-food-terms";

export interface FoodConceptDefinition {
  readonly canonical: string;
  readonly category: FoodCategory;
  readonly embeddingSlot: number; // 0..31 -> reserved dims 0..127 (4 dims per concept)
  readonly embeddingWeight: number;
  readonly patterns: readonly RegExp[];
  readonly tags: readonly string[];
}

/**
 * Single source of truth for bilingual (Indonesian + English) food normalization,
 * category assignment, cross-lingual search tags, and offline 768d ontology embeddings.
 */
export const FOOD_CONCEPTS: readonly FoodConceptDefinition[] = [
  {
    canonical: "hamburger",
    category: "entree",
    embeddingSlot: 0,
    embeddingWeight: 4.5,
    patterns: [
      /\bhamburger\b/i,
      /\bhamb\b/i,
      /\bburger\b/i,
      /\bbig\s*mac\b/i,
      /\bwhopper\b/i,
      /\bquarter\s*pounder\b/i,
      /\bcheeseburger\b/i,
      /\bdouble[\s-]*double\b/i,
      /\bsmash\s*burger\b/i,
      /\bpatty\s*melt\b/i,
      /\bmcdouble\b/i,
      /\bsteakburger\b/i,
      /\bdouble\s*shack\b/i,
    ],
    tags: ["hamburger", "burger", "beef", "beef patty", "roti burger", "fast food"],
  },
  {
    canonical: "fried chicken",
    category: "entree",
    embeddingSlot: 1,
    embeddingWeight: 4.2,
    patterns: [
      /\bfried\s*chicken\b/i,
      /\bayam\s*(?:goreng|geprek|crispy|krispi|kampung|bakar|kecap)\b/i,
      /\bgeprek\b/i,
      /\bchicken\s*(?:wings?|bites?|strips?|sandwich|pop|tender|cola)\b/i,
      /\bcrispy\s*chicken\b/i,
      /\bxxl\s*chicken\b/i,
      /(?:mc\s*)?nugg?e\s*ts?\b/i,
      /\bmcchicken\b/i,
      /\bmcckn\b/i,
      /\bwinger\b/i,
      /\b(?:dada|paha)\s*(?:atas|bawah|mentok|ayam)?\b/i,
      /\bcola\s*chicken\b/i,
    ],
    tags: ["fried chicken", "chicken", "ayam", "ayam goreng", "ayam geprek", "crispy", "wings", "nuggets", "mcnuggets", "mcchicken", "dada", "paha"],
  },
  {
    canonical: "duck",
    category: "entree",
    embeddingSlot: 2,
    embeddingWeight: 4.2,
    patterns: [/\bbebek\b/i, /\bduck\b/i, /\broast\s*duck\b/i, /\bleher\s*bebek\b/i, /\bkepala\s*bebek\b/i],
    tags: ["duck", "bebek", "bebek goreng", "bebek carok", "bebek madura", "leher bebek", "unggas"],
  },
  {
    canonical: "noodles",
    category: "entree",
    embeddingSlot: 3,
    embeddingWeight: 4.0,
    patterns: [
      /\bramen\b/i,
      /\budon\b/i,
      /\bnoodles?\b/i,
      /\bmie\b/i,
      /\bomelet\s*mie\b/i,
      /\bbakmi\b/i,
      /\bkwetiau\b/i,
      /\bbihun\b/i,
      /\bseblak\b/i,
      /\bsoba\b/i,
      /\bpho\b/i,
      /\bgacoan\b/i,
    ],
    tags: ["noodles", "ramen", "udon", "mie", "bakmi", "mie goreng", "omelet mie", "gacoan", "soup"],
  },
  {
    canonical: "fried rice",
    category: "entree",
    embeddingSlot: 4,
    embeddingWeight: 4.2,
    patterns: [/\bnasi\s*goreng\b/i, /\bnasi\s*gr\b/i, /\bnasgor\b/i, /\bfried\s*rice\b/i],
    tags: ["fried rice", "nasi goreng", "nasgor", "rice", "nasi"],
  },
  {
    canonical: "rice dish",
    category: "entree",
    embeddingSlot: 5,
    embeddingWeight: 4.0,
    patterns: [
      /\bnasi\s*(?:padang|putih|tambah|ayam|bebek|daun\s*jeruk|kuning|uduk|liwet|bistik|katsu|campur)\b/i,
      /\bns\s+bistik\b/i,
      /\bayam\s*pop\b/i,
      /\brendang\b/i,
      /\bkikil\b/i,
      /\bparu\b/i,
      /\bterong\b/i,
      /\bfu\s*yung\s*hai\b/i,
      /\bkailan\s*saus\s*tiram\b/i,
      /\bcapcay\b/i,
      /\bkepala\s*kakap\b/i,
      /\bhati\s*amp?ela\b/i,
      /\brice\s*bowl\b/i,
      /\bteriyaki\b/i,
      /\bdonburi\b/i,
      /\bbistik\b/i,
      /\btel[uo]r\s*(?:dadar|barendo)\b/i,
    ],
    tags: ["rice", "nasi", "nasi padang", "padang", "rendang", "kikil", "ayam pop", "rice bowl", "teriyaki", "donburi", "lauk", "bistik"],
  },
  {
    canonical: "pizza",
    category: "entree",
    embeddingSlot: 6,
    embeddingWeight: 4.2,
    patterns: [/\bpizza\b/i, /\bpepperoni\b/i, /\bmargherita\b/i, /\bcalzone\b/i],
    tags: ["pizza", "italian", "cheese", "keju"],
  },
  {
    canonical: "fries",
    category: "side",
    embeddingSlot: 7,
    embeddingWeight: 4.0,
    patterns: [/\b(?:french|cheesy)?\s*fries\b/i, /\bkentang\s*goreng\b/i, /\bwedges\b/i],
    tags: ["fries", "french fries", "cheesy fries", "kentang goreng", "potato", "side"],
  },
  {
    canonical: "satay",
    category: "entree",
    embeddingSlot: 8,
    embeddingWeight: 4.2,
    patterns: [/\bsate\b/i, /\bsatay\b/i],
    tags: ["satay", "sate", "sate padang", "sate ayam", "skewer", "grilled"],
  },
  {
    canonical: "soup",
    category: "entree",
    embeddingSlot: 9,
    embeddingWeight: 4.0,
    patterns: [/\bbakso\b/i, /\bbaso\s*kuah\b/i, /\bsoto\b/i, /\brawon\b/i, /\bbubur\s*ayam\b/i, /\bbubur\b/i, /\bsoup\b/i, /\bsup\b/i],
    tags: ["soup", "bakso", "meatball", "soto", "bubur", "bubur ayam", "porridge", "kuah"],
  },
  {
    canonical: "seafood",
    category: "entree",
    embeddingSlot: 10,
    embeddingWeight: 4.0,
    patterns: [/\bkepiting\b/i, /\bcrab\b/i, /\bikan\b/i, /\bbawal\b/i, /\blele\b/i, /\bnila\b/i, /\budang\b/i, /\bcumi\b/i, /\bseafood\b/i, /\bfish\b/i, /\bshrimp\b/i, /\bsquid\b/i, /\bebi\b/i],
    tags: ["seafood", "crab", "kepiting", "fish", "ikan", "bawal", "lele", "nila", "shrimp", "udang", "ebi", "squid", "cumi"],
  },
  {
    canonical: "indonesian snack",
    category: "snack",
    embeddingSlot: 11,
    embeddingWeight: 3.9,
    patterns: [
      /\brisol(?:es)?\b/i,
      /\bcireng\b/i,
      /\bbakwan\b/i,
      /\bpempek\b/i,
      /\bkol\s*goreng\b/i,
      /\bpisang\s*goreng\b/i,
      /\bngemil\b/i,
      /\btahu\b/i,
      /\btempe\b/i,
      /\bkerupuk\b/i,
      /\bstik\s*keju\b/i,
      /\bdimsum\b/i,
      /\bsiomay\b/i,
      /\bshumai\b/i,
      /\bpangsit\b/i,
      /\btempura\b/i,
      /\bbaso\s*tahu\b/i,
      /\btofu\s*roll\b/i,
    ],
    tags: ["snack", "gorengan", "risol", "cireng", "bakwan", "pisang goreng", "tahu", "tempe", "kerupuk", "stik keju", "dimsum", "siomay", "pangsit", "tempura"],
  },
  {
    canonical: "pastry",
    category: "dessert",
    embeddingSlot: 12,
    embeddingWeight: 3.9,
    patterns: [/\broti\b/i, /\bropang\b/i, /\bcroissant\b/i, /\bbagel\b/i, /\bkaya\s*toast\b/i, /\bmartabak\b/i, /\bdonut\b/i, /\bdonat\b/i, /\bglazy\b/i, /\bcake\b/i, /\btart\b/i, /\bcroquette\b/i, /\bcrackers?\b/i, /\bpastry\b/i, /\bbrownie\b/i, /\bcheesecake\b/i],
    tags: ["pastry", "bakery", "bread", "roti", "ropang", "donut", "donat", "cake", "kue", "tart", "crackers", "dessert"],
  },
  {
    canonical: "salad",
    category: "side",
    embeddingSlot: 13,
    embeddingWeight: 4.0,
    patterns: [/\bsalad\s*buah\b/i, /\bsalad\b/i, /\bcaesar\b/i, /\bpoke\s*bowl\b/i, /\blalapan\b/i],
    tags: ["salad", "salad buah", "fruit salad", "veggie", "sayur"],
  },
  {
    canonical: "ice cream",
    category: "dessert",
    embeddingSlot: 14,
    embeddingWeight: 4.2,
    patterns: [/\bmcflurry\b/i, /\bsundae\b/i, /\bes\s*krim\b/i, /\bice\s*cream\b/i, /\bgelato\b/i, /\bsoft\s*serve\b/i],
    tags: ["ice cream", "es krim", "mcflurry", "sundae", "gelato", "dessert", "sweet"],
  },
  {
    canonical: "coffee",
    category: "beverage",
    embeddingSlot: 15,
    embeddingWeight: 4.2,
    patterns: [
      /\bcoffee\b/i,
      /\bkopi\b/i,
      /\blatte\b/i,
      /\bcappucc?ino\b/i,
      /\bcpucino\b/i,
      /\bespresso\b/i,
      /\bamericano\b/i,
      /\bmocha\b/i,
      /\btcoccino\b/i,
      /\bkenangan\s+(?:latte|mantan|seliter)\b/i,
      /\bseliter\s+kenangan\b/i,
      /\bgula\s*aren\b/i,
    ],
    tags: ["coffee", "kopi", "latte", "cappuccino", "es kopi susu", "kopi susu", "americano", "espresso", "drink", "beverage", "minuman"],
  },
  {
    canonical: "tea",
    category: "beverage",
    embeddingSlot: 16,
    embeddingWeight: 4.0,
    patterns: [/\btea\b/i, /\bteh\b/i, /\bocha\b/i, /\bmatcha\b/i, /\bboba\b/i, /\bthai\s*tea\b/i, /\bmilk\s*tea\b/i],
    tags: ["tea", "teh", "teh manis", "ocha", "matcha", "boba", "thai tea", "drink", "beverage", "minuman"],
  },
  {
    canonical: "soda",
    category: "beverage",
    embeddingSlot: 17,
    embeddingWeight: 4.0,
    patterns: [/\bcoke\b/i, /\bcoca[\s-]*cola\b/i, /\bsprite\b/i, /\bfanta\b/i, /\bpepsi\b/i, /\bsoda\b/i, /\bsoft\s*drink\b/i],
    tags: ["soda", "coke", "cola", "soft drink", "drink", "beverage", "minuman"],
  },
  {
    canonical: "chocolate drink",
    category: "beverage",
    embeddingSlot: 18,
    embeddingWeight: 4.0,
    patterns: [/\bmilo\b/i, /\bhot\s*chocolate\b/i, /\biced?\s*chocolate\b/i, /\bmilk\s*sc\s*chocolate\b/i, /\bmilk\s*sc\s*strawberry\b/i, /\bcocoa\b/i, /\bcoklat\b/i, /\bcokelat\b/i],
    tags: ["milo", "chocolate", "coklat", "chocolate drink", "minuman coklat", "milkshake", "beverage"],
  },
  {
    canonical: "juice",
    category: "beverage",
    embeddingSlot: 19,
    embeddingWeight: 4.0,
    patterns: [/\bfruitopia\b/i, /\bjuice\b/i, /\bjus\b/i, /\bbuavita\b/i, /\balpukat\b/i, /\borange\b/i, /\bjeruk\b/i, /\blemonade\b/i, /\bsmoothie\b/i, /\bpink\s*lava\b/i],
    tags: ["juice", "jus", "fruitopia", "buavita", "orange", "jeruk", "alpukat", "fruit drink", "minuman", "beverage"],
  },
  {
    canonical: "mineral water",
    category: "beverage",
    embeddingSlot: 20,
    embeddingWeight: 4.0,
    patterns: [/\baqua\b/i, /\bagua\b/i, /\bmineral\s*water\b/i, /\bair\s*mineral\b/i, /\bes\s*batu\b/i],
    tags: ["water", "mineral water", "air mineral", "aqua", "ice", "es batu", "beverage"],
  },
  {
    canonical: "sushi",
    category: "entree",
    embeddingSlot: 21,
    embeddingWeight: 4.2,
    patterns: [/\bsushi\b/i, /\bsashimi\b/i, /\bmaki\b/i, /\bnigiri\b/i, /\bsalmon\s*roll\b/i],
    tags: ["sushi", "sashimi", "maki", "japanese", "jepang"],
  },
  {
    canonical: "mexican",
    category: "entree",
    embeddingSlot: 22,
    embeddingWeight: 4.0,
    patterns: [/\btaco\b/i, /\bburrito\b/i, /\bquesadilla\b/i, /\bnachos\b/i],
    tags: ["mexican", "taco", "burrito", "quesadilla", "nachos"],
  },
  {
    canonical: "korean bbq",
    category: "entree",
    embeddingSlot: 23,
    embeddingWeight: 4.2,
    patterns: [/\bsamgyopsal\b/i, /\bsul\s*lung\s*tang\b/i, /\bbulgogi\b/i, /\bkorean\s*bbq\b/i, /\bkimchi\b/i, /\bbibimbap\b/i],
    tags: ["korean", "korean bbq", "samgyopsal", "bulgogi", "kimchi", "bbq"],
  },
  {
    canonical: "pasta",
    category: "entree",
    embeddingSlot: 24,
    embeddingWeight: 4.2,
    patterns: [/\bpasta\b/i, /\bspaghetti\b/i, /\bcarbonara\b/i, /\bbolognese\b/i, /\blasagn[ae]\b/i, /\bfettuccine\b/i],
    tags: ["pasta", "spaghetti", "carbonara", "bolognese", "italian"],
  },
  {
    canonical: "sauce",
    category: "condiment",
    embeddingSlot: 25,
    embeddingWeight: 3.8,
    patterns: [/\bsauce\b/i, /\bsaus\b/i, /\bketchup\b/i, /\bmayo\b/i, /\bsambal\b/i, /\bacar\b/i],
    tags: ["sauce", "saus", "sambal", "acar", "condiment", "spicy", "pedas"],
  },
];

export function enrichFoodItem(rawName: string): {
  canonical_name: string;
  category: FoodCategory;
  food_tags: string[];
} {
  // Expand Indonesian POS shorthand solely for concept/tag lookup; callers preserve word-for-word raw_name
  const expanded = expandIndonesianFoodShorthand(rawName);
  const candidate = expanded !== rawName ? `${rawName} ${expanded}` : rawName;
  // Known non-food products first: "Pasta Gigi" (toothpaste) must never become pasta.
  if (isNonFoodItemName(candidate)) {
    return { canonical_name: rawName.toLowerCase().trim() || "non-food item", category: "non_food", food_tags: [] };
  }
  // Check combos/bundles carefully: e.g. "Risol Carbonara" should match snack or pasta (order matters: snack precedes pasta)
  for (const concept of FOOD_CONCEPTS) {
    if (concept.patterns.some((p) => p.test(candidate))) {
      return {
        canonical_name: concept.canonical,
        category: concept.category,
        food_tags: [...concept.tags],
      };
    }
  }
  // Distinguish non-food utility lines like eco bags or take-away charges
  if (/\b(?:paper\s*bag|plastik|take\s*away\s*charge|kemasan|shopping\s*bag|kantong)\b/i.test(candidate)) {
    return {
      canonical_name: "packaging",
      category: "other",
      food_tags: ["packaging", "bag", "kemasan", "plastik"],
    };
  }
  if (/\b(?:paket\w*|pkt|combo|rame\s*ber|beli\s*\d+\s*grat\s*is\s*\d+|bundle|hemat\s*sendirian)\b/i.test(candidate)) {
    return {
      canonical_name: "combo meal",
      category: "combo",
      food_tags: ["combo", "paket", "bundle", "meal"],
    };
  }
  const fallback = rawName
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 3)
    .join(" ");
  return {
    canonical_name: fallback || "food item",
    category: "other",
    food_tags: fallback ? fallback.split(" ").filter((t) => t.length >= 3) : [],
  };
}
