import type { ResolvedDateRange } from "../../dates/resolve";
import { formatMerchantLabel } from "../../format";
import type { CurrencySpendingSummary } from "../../ports";
import type { ChatLanguage } from "../language";
import type { DialogueState, ExplainTopic } from "./types";

export function fmtMoney(currency: string, amount: number): string {
  const zeroDec = ["IDR", "JPY", "KRW", "VND"].includes(currency.toUpperCase());
  return `${currency.toUpperCase()} ${amount.toLocaleString("en-US", {
    minimumFractionDigits: zeroDec ? 0 : 2,
    maximumFractionDigits: zeroDec ? 0 : 2,
  })}`;
}

export function merchantLabel(name: string | null | undefined, lang: ChatLanguage, pending = false): string {
  if (pending) {
    return formatMerchantLabel(name, lang === "id" ? "Merchant belum diisi" : "Missing merchant");
  }
  return formatMerchantLabel(name, lang === "id" ? "Merchant tidak diketahui" : "Unknown merchant");
}

export function formatHumanDate(iso: string, todayIso: string, yesterdayIso: string, lang: ChatLanguage): string {
  if (iso === todayIso) {
    return lang === "id" ? `hari ini (${iso})` : `today (${iso})`;
  }
  if (iso === yesterdayIso) {
    return lang === "id" ? `kemarin (${iso})` : `yesterday (${iso})`;
  }
  return iso;
}

export function formatHumanRange(
  range: Pick<ResolvedDateRange, "start_date" | "end_date">,
  todayIso: string,
  yesterdayIso: string,
  lang: ChatLanguage,
): string {
  if (range.start_date === "2005-01-01") {
    return lang === "id" ? "sepanjang waktu" : "all time";
  }
  if (range.start_date === range.end_date) {
    return formatHumanDate(range.start_date, todayIso, yesterdayIso, lang);
  }
  return `${range.start_date} – ${range.end_date}`;
}

export function formatTimeSuffix(
  time: string | null | undefined,
  lang: ChatLanguage,
  includeMissing = true,
): string {
  const clean = time?.trim();
  if (clean && clean.length >= 4) {
    return lang === "id" ? `pukul **${clean.slice(0, 5)}**` : `at **${clean.slice(0, 5)}**`;
  }
  if (includeMissing) {
    return lang === "id" ? "jam belum tertulis di struk" : "time not listed on receipt";
  }
  return "";
}

export function formatInlineDateTime(
  iso: string,
  time: string | null | undefined,
  todayIso: string,
  yesterdayIso: string,
  lang: ChatLanguage,
  boldRelative = false,
): string {
  const rel =
    iso === todayIso
      ? lang === "id"
        ? "hari ini"
        : "today"
      : iso === yesterdayIso
        ? lang === "id"
          ? "kemarin"
          : "yesterday"
        : null;
  const datePart = rel ? `${boldRelative ? `**${rel}**` : rel}, ${iso}` : iso;
  const clean = time?.trim();
  if (clean && clean.length >= 4) {
    return lang === "id"
      ? `${datePart} pukul **${clean.slice(0, 5)}**`
      : `${datePart} at **${clean.slice(0, 5)}**`;
  }
  return lang === "id"
    ? `${datePart}, jam belum tertulis di struk`
    : `${datePart}, time not listed on receipt`;
}

const FOOD_DISPLAY_NAMES: Record<ChatLanguage, Record<string, string>> = {
  id: {
    coffee: "kopi",
    tea: "teh",
    fries: "kentang goreng",
    rice: "nasi",
    chicken: "ayam",
    duck: "bebek",
  },
  en: {
    ayam: "chicken",
    bebek: "duck",
    nasi: "rice",
    kopi: "coffee",
    teh: "tea",
  },
};

export function displayFoodName(query: string, lang: ChatLanguage): string {
  return FOOD_DISPLAY_NAMES[lang][query.toLowerCase()] ?? query;
}

const TOP_DISH_LABELS: Record<ChatLanguage, Record<string, string>> = {
  id: {
    "fried chicken": "Ayam",
    coffee: "Kopi",
    "combo meal": "Paket combo",
    "fried rice": "Nasi goreng",
    noodles: "Mie",
    "mineral water": "Air mineral",
    tea: "Teh",
    hamburger: "Burger",
    "french fries": "Kentang goreng",
    "indonesian snack": "Camilan",
  },
  en: {
    "fried chicken": "Chicken",
    coffee: "Coffee",
    "combo meal": "Combo meal",
    "fried rice": "Fried rice",
    noodles: "Noodles",
    "mineral water": "Mineral water",
    tea: "Tea",
    hamburger: "Burger",
    "french fries": "French fries",
    "indonesian snack": "Snack",
  },
};

export function displayTopDishName(canonical: string, lang: ChatLanguage): string {
  const key = canonical.trim().toLowerCase();
  const mapped = TOP_DISH_LABELS[lang][key];
  if (mapped) return mapped;
  return key ? key.charAt(0).toUpperCase() + key.slice(1) : canonical;
}

export function formatMealPeriod(period: string, lang: ChatLanguage): string {
  if (lang === "id") {
    switch (period) {
      case "breakfast":
        return "Sarapan (breakfast)";
      case "lunch":
        return "Makan siang (lunch)";
      case "dinner":
        return "Makan malam (dinner)";
      case "late_night":
        return "Larut malam (late night)";
      default:
        return "Jam belum tertulis di struk";
    }
  }
  switch (period) {
    case "breakfast":
      return "Breakfast";
    case "lunch":
      return "Lunch";
    case "dinner":
      return "Dinner";
    case "late_night":
      return "Late night";
    default:
      return "Time not listed on receipt";
  }
}

export function formatItemSummary(
  items: Array<{ raw_name: string; quantity: number; line_total: number }>,
  currency: string,
  receiptTotal: number,
): string {
  if (items.length === 0) return `**${fmtMoney(currency, receiptTotal)}**`;
  if (items.length === 1 && Math.abs(items[0]!.line_total - receiptTotal) < 0.01) {
    return `${items[0]!.quantity}x ${items[0]!.raw_name} (**${fmtMoney(currency, receiptTotal)}**)`;
  }
  const joined = items.map((i) => `${i.quantity}x ${i.raw_name} (${fmtMoney(currency, i.line_total)})`).join(", ");
  return `${joined} (total **${fmtMoney(currency, receiptTotal)}**)`;
}

export function formatZeroNoiseBreakdown(c: CurrencySpendingSummary, lang: ChatLanguage): string {
  const fees = c.delivery_fees + c.service_fees + c.taxes + c.tips;
  if (c.discounts === 0 && fees === 0 && Math.abs(c.food_subtotal - c.grand_total) < 0.01) {
    return "";
  }
  const parts: string[] = [`Subtotal ${fmtMoney(c.currency, c.food_subtotal)}`];
  if (c.discounts > 0) {
    parts.push(
      lang === "id"
        ? `Diskon -${fmtMoney(c.currency, c.discounts)}`
        : `Discounts -${fmtMoney(c.currency, c.discounts)}`,
    );
  }
  if (fees > 0) {
    parts.push(
      lang === "id"
        ? `Biaya & pajak ${fmtMoney(c.currency, fees)}`
        : `Fees & tax ${fmtMoney(c.currency, fees)}`,
    );
  }
  // Subtotal includes non-food lines (soap in a minimart basket); show them leaving, so the parts add up to the total.
  const nonFood = c.non_food_excluded ?? 0;
  if (nonFood > 0) {
    parts.push(
      lang === "id"
        ? `Barang bukan makanan -${fmtMoney(c.currency, nonFood)}`
        : `Non-food items -${fmtMoney(c.currency, nonFood)}`,
    );
  }
  return `\n  - ${parts.join(", ")}`;
}

/** Inline tag for a receipt row that isn't confirmed food (receipt lists). */
export function foodEvidenceTag(lang: ChatLanguage, evidence: string | null | undefined): string {
  if (evidence === "not_food") return lang === "id" ? " _(sepertinya bukan makanan)_" : " _(doesn't look like food)_";
  if (evidence === "unsure") return lang === "id" ? " _(belum pasti makanan)_" : " _(not sure this is food)_";
  return "";
}

/** Footnote for counted receipts whose food status is unsure (decision §6.1: counted, with a note). */
export function unsureFootnote(lang: ChatLanguage, count: number): string {
  if (count <= 0) return "";
  if (lang === "id") return `\n\n_Termasuk ${count} struk yang belum pasti makanan (menunya belum aku kenali)._`;
  return count === 1
    ? "\n\n_Includes 1 receipt I couldn't confirm as food (I don't recognise the items yet)._"
    : `\n\n_Includes ${count} receipts I couldn't confirm as food (I don't recognise the items yet)._`;
}

/** Unified food-scope note across chat handlers (skipped non-food receipts + unsure count). */
export function foodScopeNote(
  lang: ChatLanguage,
  opts: {
    unsure?: number;
    skippedCount?: number;
    skippedMerchants?: ReadonlyArray<{ merchant_name: string; purchase_local_date: string }>;
    inline?: boolean;
  },
): string {
  const id = lang === "id";
  const parts: string[] = [];
  if (opts.skippedMerchants && opts.skippedMerchants.length > 0) {
    const list = opts.skippedMerchants
      .map((r) => `**${merchantLabel(r.merchant_name, lang)}** (${r.purchase_local_date})`)
      .join(", ");
    parts.push(
      id
        ? `\n\n_Struk di ${list} aku lewati karena isinya sepertinya bukan makanan. Kalau salah unggah, kamu bisa hapus di halaman **Receipts**._`
        : `\n\n_I skipped ${list} because it doesn't look like food. If it was uploaded by mistake, you can delete it on **Receipts**._`,
    );
  } else if ((opts.skippedCount ?? 0) > 0) {
    const n = opts.skippedCount!;
    if (opts.inline) {
      parts.push(
        id
          ? ` (Aku melewati ${n} struk bukan makanan.)`
          : ` (Skipped ${n} non-food receipt${n === 1 ? "" : "s"}.)`,
      );
    } else {
      parts.push(
        id
          ? `\n\n_Aku melewati ${n} struk yang sepertinya bukan makanan._`
          : `\n\n_Skipped ${n} receipt${n === 1 ? "" : "s"} that don't look like food._`,
      );
    }
  }
  const unsureNote = unsureFootnote(lang, opts.unsure ?? 0);
  if (unsureNote) parts.push(unsureNote);
  return parts.join("");
}

export function summarizeReviewReasons(
  r: { merchant_name: string; arithmetic_verified?: boolean; extraction_notes?: string | null },
  lang: ChatLanguage,
): string {
  const reasons: string[] = [];
  const notes = r.extraction_notes ?? "";

  if (!r.merchant_name.trim()) {
    reasons.push(lang === "id" ? "nama merchant masih kosong" : "merchant name is blank");
  }
  if (r.arithmetic_verified === false) {
    reasons.push(lang === "id" ? "hitungan total belum pas" : "totals don't add up yet");
  }
  if (/date\s+missing/i.test(notes)) {
    reasons.push(lang === "id" ? "tanggal belum terbaca di struk" : "date wasn't on the receipt");
  } else if (/year\s+inferred/i.test(notes)) {
    reasons.push(lang === "id" ? "tahun diperkirakan otomatis" : "year was inferred");
  }
  if (/cancel(?:l?ed)?/i.test(notes)) {
    reasons.push(lang === "id" ? "ada tanda pesanan dibatalkan" : "marked as canceled");
  }
  if (/unsupported\s+currency/i.test(notes)) {
    reasons.push(lang === "id" ? "mata uang di luar IDR/USD" : "currency isn't IDR/USD");
  }
  if (/suspicious|noise/i.test(notes)) {
    reasons.push(lang === "id" ? "nama merchant perlu dipastikan" : "merchant name needs checking");
  }

  if (reasons.length === 0) {
    return lang === "id" ? "perlu konfirmasi hasil scan" : "scan needs quick confirmation";
  }
  return reasons.join(", ");
}

export function unsupportedLanguageMessage(label: string): string {
  return `Right now I only chat in **English** and **Bahasa Indonesia** (detected: ${label}). Feel free to ask in either one!\n\nSaat ini aku baru bisa bantu dalam **Bahasa Indonesia** dan **English** ya. Boleh tanya lagi pakai salah satu bahasa itu.`;
}

export function refusalMessage(lang: ChatLanguage): string {
  if (lang === "id") {
    return "Maaf ya, di chat ini aku cuma bisa baca data struk saja (read-only), jadi tidak bisa hapus, ubah data, atau jalanin perintah sistem. Kalau mau edit atau hapus struk, langsung dari halaman **Receipts** ya.";
  }
  return "Sorry, I'm read-only here. I can't delete or edit receipts, run database commands, or share system instructions. You can make any changes directly on the **Receipts** page.";
}

export function greetingMessage(lang: ChatLanguage): string {
  if (lang === "id") {
    return "Halo! Aku bantu kamu lihat ke mana uang makan kamu pergi, langsung dari struk yang sudah kamu upload (IDR & USD).\n\nBoleh coba tanya:\n- Uang makanku habis ke mana bulan ini?\n- Total pengeluaran makan bulan ini berapa?\n- Habis berapa buat kopi bulan ini?\n- Bandingkan GrabFood dan GoFood\n- Struk mana yang belum dicek?";
  }
  return "Hi! I help you see where your food money goes, straight from the receipts you've uploaded (IDR & USD).\n\nTry asking:\n- Where did my money go this month?\n- Total food spending this month\n- How much did I spend on coffee this month?\n- Compare GrabFood vs GoFood\n- Which receipts need review?";
}

export function thanksMessage(lang: ChatLanguage): string {
  return lang === "id"
    ? "Sama-sama ya! Kalau mau cek struk atau pengeluaran lain, tinggal tanya saja."
    : "You're welcome! Ask anytime if you want to check more meals or totals.";
}

export function outOfDomainMessage(lang: ChatLanguage): string {
  if (lang === "id") {
    return "Maaf ya, aku cuma bisa bantu seputar struk makanan dan ke mana uang makan kamu pergi: total pengeluaran, merchant, ongkir, dan diskon (IDR & USD). Coba tanya *\"Uang makanku habis ke mana bulan ini?\"* atau *\"Total pengeluaran makan bulan ini berapa?\"*.";
  }
  return "I can only help with your food receipts and where that money goes: totals, merchants, fees, and discounts (IDR & USD). Try *\"Where did my money go this month?\"* or *\"Total food spending this month\"*.";
}

export function nutritionMessage(lang: ChatLanguage): string {
  if (lang === "id") {
    return "Aku nggak menghitung kalori atau gizi ya, fokusku ke uang yang kamu keluarkan buat makan. Mau lihat ke mana uang makan kamu pergi? Coba tanya *\"Uang makanku habis ke mana bulan ini?\"*.";
  }
  return "I don't track calories or nutrition, just the money you spend on food. Want to see where that money went? Try *\"Where did my money go this month?\"*.";
}

export function nonFoodItemMessage(lang: ChatLanguage, item: string): string {
  if (lang === "id") {
    return `Aku cuma mencatat pengeluaran makanan, jadi barang seperti **${item}** nggak tersimpan di sini. Struk yang bukan makanan otomatis ditolak waktu diunggah.`;
  }
  return `I only track food spending, so items like **${item}** aren't stored here. Non-food receipts are turned away at upload.`;
}

const CATEGORY_LABELS: Record<ChatLanguage, Record<string, string>> = {
  id: { entree: "Makanan utama", side: "Pendamping", beverage: "Minuman", dessert: "Dessert", snack: "Camilan", combo: "Paket", grocery: "Belanja harian", condiment: "Saus & pelengkap", other: "Lainnya", non_food: "Bukan makanan" },
  en: { entree: "Main dishes", side: "Sides", beverage: "Drinks", dessert: "Desserts", snack: "Snacks", combo: "Combos", grocery: "Groceries", condiment: "Condiments", other: "Other", non_food: "Non-food" },
};

export function formatCategory(category: string, lang: ChatLanguage): string {
  return CATEGORY_LABELS[lang][category] ?? category;
}

/** Item-level totals exclude fees and discounts, so every one of them says so. */
export function itemPriceNote(lang: ChatLanguage): string {
  return lang === "id" ? "_harga item, sebelum ongkir & diskon_" : "_item prices, before fees and discounts_";
}

export function pendingFootnote(lang: ChatLanguage, count: number): string {
  if (count <= 0) return "";
  if (lang === "id") return `\n\n_Catatan: masih ada ${count} struk yang menunggu dicek, jadi belum masuk hitungan ya._`;
  return count === 1
    ? "\n\n_Heads up: 1 receipt still waiting for review isn't included yet._"
    : `\n\n_Heads up: ${count} receipts still waiting for review aren't included yet._`;
}

export function invalidDateMessage(lang: ChatLanguage, rawExpr: string): string {
  if (lang === "id") {
    return `Tanggal **${rawExpr}** sepertinya tidak valid nih. Boleh cek lagi ya (misalnya *28 Feb*, *30 April*, atau *2026-10-08*).`;
  }
  return `**${rawExpr}** isn't a valid calendar date. Double-check the date (for example: *28 Feb*, *30 April*, or *2026-10-08*).`;
}

export function unreadablePeriodMessage(lang: ChatLanguage): string {
  if (lang === "id") {
    return "Aku belum bisa baca periode itu, jadi daripada salah hitung, coba tulis misalnya *7 hari terakhir*, *3 bulan terakhir*, *20 Juni*, atau *dari 1 Juni sampai 30 Juni* ya.";
  }
  return "I can't read that period yet, and I'd rather not guess. Try *last 7 days*, *last 3 months*, *20 June*, or *from 1 June to 30 June*.";
}

export function futureDateMessage(lang: ChatLanguage, dateLabel: string): string {
  if (lang === "id") {
    return `Tanggal **${dateLabel}** belum terjadi (masih masa depan), jadi belum ada catatan makan di tanggal itu ya.`;
  }
  return `**${dateLabel}** is still in the future, so it hasn't happened yet. No receipts there yet!`;
}

export function unsupportedCurrencyMessage(lang: ChatLanguage, code: string): string {
  if (lang === "id") {
    return `Saat ini aku baru mendukung **IDR** dan **USD** ya (**${code}** belum didukung). Kamu bisa tanya total pengeluaran dalam IDR atau USD.`;
  }
  return `I only support **IDR** and **USD** right now (**${code}** isn't supported yet). Feel free to ask about your IDR or USD totals instead.`;
}

export function renderSystemExplanation(topic: ExplainTopic, lang: ChatLanguage): string {
  if (lang === "id") {
    switch (topic) {
      case "food_gate":
        return "Aira cuma menghitung **pengeluaran makanan**. Struk yang jelas bukan makanan (bengkel, apotek, pulsa, ojek online, pakaian, dan sejenisnya) ditolak waktu diunggah dan fotonya langsung dihapus. Struk yang belum pasti (misalnya tagihan hotel atau bukti transfer) masuk antrean **Needs review** dulu. Barang bukan makanan di struk belanja campuran (seperti sabun) tetap tersimpan tapi nggak dihitung ke pengeluaran makan.";
      case "pending_exclusion":
        return "Struk yang masih **menunggu dicek** sengaja belum dimasukkan ke total supaya salah baca hasil scan (seperti nama merchant kosong, tanggal belum terbaca, atau hitungan belum pas) nggak bikin angka pengeluaran kamu meleset.";
      case "how_to_verify":
        return "Gampang kok:\n\n1. Buka halaman **Receipts**.\n2. Klik struk yang masih berstatus **Needs review**.\n3. Cek nama merchant, tanggal, mata uang (IDR/USD), item, dan total.\n4. Klik **Save & verify**, nanti angkanya langsung masuk ke hitungan chat.";
      case "missing_time":
        return "Jamnya belum tertulis karena di struk aslinya memang tidak ada jam transaksi (atau kepotong waktu foto/scan), jadi aku sengaja nggak nebak jamnya. Kalau kamu tahu jamnya, bisa diisi manual di halaman **Receipts**.";
      case "missing_merchant":
        return "Nama merchant sengaja dikosongkan kalau hasil scan kurang yakin (misalnya ketutup label seperti *DELIVER TO* atau alamat), biar nggak salah catat. Kamu bisa isi langsung di halaman **Receipts**, atau centang **Merchant unknown** kalau memang tidak diketahui.";
      case "total_vs_subtotal":
        return "**Subtotal** itu jumlah harga makanan dan minuman saja. **Total** sudah ditambah ongkir, biaya layanan, pajak, dan tip, lalu dikurangi diskon, jadi wajar kalau angkanya beda.";
      case "currency_policy":
        return "Aku sengaja nggak menggabungkan atau mengonversi **IDR** dan **USD**. Keduanya dipisah tanpa kurs otomatis supaya angka pengeluaran kamu tetap persis seperti di struk asli. Mau lihat total masing-masing? Coba tanya *\"Total pengeluaran makan bulan ini\"*.";
      case "capabilities":
        return "Aku bisa bantu lihat ke mana uang makan kamu pergi:\n- Ringkasan pengeluaran: total, merchant teratas, kategori, ongkir & pajak\n- Total per tanggal, minggu, bulan, tahun, merchant, platform, atau menu\n- Perbandingan: bulan ini vs bulan lalu, merchant A vs B, kopi vs burger\n- Transaksi termahal, hari paling boros, struk di atas nominal tertentu\n- Struk yang menunggu dicek dan cara verifikasinya";
    }
  }

  switch (topic) {
    case "food_gate":
      return "Aira only counts **food spending**. Receipts that are clearly not food (workshops, pharmacies, phone credit, rides, clothing and similar) are turned away at upload and their image is deleted. Unclear ones, like a hotel bill or a transfer proof, go to **Needs review** first. Non-food items on a mixed shopping receipt (like soap) stay on the receipt but aren't counted as food spending.";
    case "pending_exclusion":
      return "Receipts marked **waiting for review** are left out of your totals on purpose so OCR glitches (like a blank merchant, missing date, or math mismatch) don't skew your numbers.";
    case "how_to_verify":
      return "It's quick:\n\n1. Open the **Receipts** page.\n2. Click any receipt marked **Needs review**.\n3. Double-check the merchant, date, currency (IDR/USD), items, and total.\n4. Click **Save & verify**, and it'll count in chat totals right away.";
    case "missing_time":
      return "The receipt itself didn't include a transaction time (or it was cropped out), so I won't guess one. If you know the time, you can add it on the **Receipts** page.";
    case "missing_merchant":
      return "Merchant names stay blank whenever the scan isn't confident (for example, headers like *DELIVER TO* or street addresses) so junk text doesn't get saved. You can fill it in on **Receipts**, or check **Merchant unknown** if you can't identify it.";
    case "total_vs_subtotal":
      return "**Subtotal** is just your food and drinks. **Total** adds delivery fees, service fees, tax, and tip, then subtracts discounts, so they'll differ whenever those apply.";
    case "currency_policy":
      return "I don't combine or convert **IDR** and **USD**. They stay separate (no exchange rate) so your totals always match the exact amounts on your receipts. Want each total side by side? Try *\"Total food spending this month\"*.";
    case "capabilities":
      return "I help you see where your food money goes:\n- A spending overview: totals, top merchants, categories, fees & tax\n- Totals by date, week, month, year, merchant, platform, or dish\n- Comparisons: this month vs last month, merchant A vs B, coffee vs burgers\n- Priciest orders, your biggest spending day, receipts above an amount\n- Receipts waiting for review and how to verify them";
  }
}

export function contextualFallbackMessage(lang: ChatLanguage, state: DialogueState): string {
  const suggestions: string[] = [];
  if (lang === "id") {
    if (state.lastAssistantMentionedPending) {
      suggestions.push(
        "- *\"Kenapa belum masuk hitungan?\"*",
        "- *\"Yang mana aja?\"*",
        "- *\"Kalau yang belum dicek dimasukin jadi berapa?\"*",
      );
    } else if (state.lastAssistantMentionedMissingTime) {
      suggestions.push(
        "- *\"Kenapa jamnya gak ada?\"*",
        "- *\"Cara verifikasi struk gimana?\"*",
        "- *\"Tampilkan struk lainnya\"*",
      );
    } else {
      suggestions.push(
        "- *\"Tampilkan struknya\"*",
        "- *\"Kalau bulan lalu berapa?\"*",
        "- *\"Cara verifikasi struk gimana?\"*",
      );
    }
    return `Aku belum nangkep maksud lanjutan itu nih. Mungkin yang kamu maksud salah satu ini?\n\n${suggestions.join("\n")}`;
  }

  if (state.lastAssistantMentionedPending) {
    suggestions.push(
      "- *\"Why aren't they counted yet?\"*",
      "- *\"Which ones are waiting for review?\"*",
      "- *\"What if we include unverified receipts?\"*",
    );
  } else if (state.lastAssistantMentionedMissingTime) {
    suggestions.push(
      "- *\"Why is the time missing?\"*",
      "- *\"How do I verify a receipt?\"*",
      "- *\"Show me the receipts\"*",
    );
  } else {
    suggestions.push(
      "- *\"Show me the receipts\"*",
      "- *\"What about last month?\"*",
      "- *\"How do I verify a receipt?\"*",
    );
  }
  return `I didn't quite catch that follow-up. Did you mean one of these?\n\n${suggestions.join("\n")}`;
}
