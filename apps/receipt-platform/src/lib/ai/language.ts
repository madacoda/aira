export type ChatLanguage = "en" | "id";

export interface LanguageDetection {
  language: ChatLanguage;
  unsupportedReason: string | null;
}

const UNSUPPORTED_SCRIPT_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "Japanese", re: /[\u3040-\u30ff]/ },
  { label: "Korean", re: /[\uac00-\ud7af\u1100-\u11ff]/ },
  { label: "Chinese", re: /[\u4e00-\u9fff]/ },
  { label: "Arabic", re: /[\u0600-\u06ff]/ },
  { label: "Cyrillic", re: /[\u0400-\u04ff]/ },
  { label: "Devanagari", re: /[\u0900-\u097f]/ },
  { label: "Thai", re: /[\u0e00-\u0e7f]/ },
];

const UNSUPPORTED_LATIN_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  {
    label: "Spanish",
    re: /[¿¡]|\b(?:cu[aá]nto|gast[eé]|comida|ayer|hoy|ma[nñ]ana|recibos?|d[oó]nde|compr[eé]|gracias|hola|qu[eé]\s+com[ií]|mis\s+gastos)\b/i,
  },
  {
    label: "French",
    re: /\b(?:combien|d[eé]pens[eé]|hier|aujourd['’]?hui|demain|factures?|re[cç]us?|qu['’]?est-ce|nourriture|o[uù]\s+ai-je|merci|bonjour|mes\s+d[eé]penses|manger)\b|\b(?:ai-je|j['’]ai)\b/i,
  },
  {
    label: "German",
    re: /\b(?:wie\s+viel|ausgegeben|gestern|heute|morgen|quittungen?|belege?|essen|gekauft|wo\s+habe\s+ich|danke|guten\s+tag|meine\s+ausgaben)\b/i,
  },
  {
    label: "Portuguese",
    re: /\b(?:quanto\s+gastei|ontem|hoje|amanh[aã]|recibos?|comprei|comida|obrigad[oa]|ol[aá]|onde\s+comprei|meus\s+gastos)\b/i,
  },
  {
    label: "Italian",
    re: /\b(?:quanto\s+ho\s+speso|ieri|oggi|domani|scontrini?|ricevute?|comprato|cibo|grazie|ciao|dove\s+ho\s+comprato)\b/i,
  },
  {
    label: "Dutch",
    re: /\b(?:hoeveel|uitgegeven|gisteren|vandaag|bonnetjes?|gekocht|eten|dank\s+je|waar\s+heb\s+ik)\b/i,
  },
];

const INDONESIAN_CUES =
  /\b(?:apa|aja|saja|berapa|habis|kemarin|kmrn|semalam|lusa|hari\s+ini|besok|bulan|minggu|pekan|tahun|terakhir|lalu|beli|jajan|makan|makanan|minum|minuman|pengeluaran|totalnya|biaya|ongkir|ongkos|diskon|struk|nota|bon|transaksi|pesanan|orderan|terverifikasi|belum|sudah|udah|diverifikasi|periksa|hapus|ubah|ganti|edit|semua|sepanjang|waktu|dimana|di\s+mana|kapan|mana|yang|dan|atau|di|ke|dari|buat|untuk|pada|tanggal|tgl|paling|mahal|murah|sering|bandingkan|tidak|nggak|gak|ga|tidak\s+wajar|aneh|pernah|kalau|kalo|gimana|bagaimana|tolong|bisa|kamu|aku|saya|gue|gw|gua|tadi|pukul|dong|nih|ya|deh|halo|hai|makasih|terima\s+kasih|selamat|kopi|ayam|bebek|nasi|goreng|kentang|susu|teh|es|bakso|sate|soto|cuaca|siapa|presiden|daftar|tampilkan|lihat|cek|ringkasan|kategori|jam|detailnya|itemnya|dalam|sampai|sebelumnya|kenapa|knp|kok|hitungan|hitung|cara|verifikasi|masuk|dimasukin|masukkin|kosong|beda|dipisah|alasan|maksudnya|itu|hmm)\b/i;

const ENGLISH_CUES =
  /\b(?:what|where|when|which|who|how|much|many|did|do|does|have|has|was|were|is|are|can|could|would|should|my|me|i|you|today|yesterday|tomorrow|last|this|next|week|month|year|days?|ago|all\s+time|bought|buy|ate|eat|spent|spend|spending|expenses?|total|cost|paid|pay|fees?|delivery|tax|discounts?|saved?|receipts?|orders?|review|pending|verified|delete|remove|change|update|edit|ignore|drop|reveal|compare|versus|vs|most|expensive|cheapest|latest|recent|category|meal|unusual|anomalies|top|merchants?|show|list|find|search|help|hello|hi|hey|thanks|thank|weather|write|about|from|for|between|and|on|at|in|please|ever|coffee|burger|fries|chicken|duck|ramen|noodle)\b/i;

function countMatches(text: string, re: RegExp): number {
  const global = new RegExp(re.source, "gi");
  return (text.match(global) ?? []).length;
}

export function detectChatLanguage(text: string): LanguageDetection {
  const trimmed = text.trim();
  if (!trimmed) return { language: "en", unsupportedReason: null };

  for (const script of UNSUPPORTED_SCRIPT_PATTERNS) {
    if (script.re.test(trimmed)) {
      return { language: "en", unsupportedReason: script.label };
    }
  }

  for (const lang of UNSUPPORTED_LATIN_PATTERNS) {
    if (lang.re.test(trimmed)) {
      return { language: "en", unsupportedReason: lang.label };
    }
  }

  const idScore = countMatches(trimmed, INDONESIAN_CUES);
  const enScore = countMatches(trimmed, ENGLISH_CUES);

  // Jakarta code-switching ("kemarin aku beli burger di GoFood habis berapa?") routes to Indonesian.
  if (idScore > 0 && idScore >= enScore) {
    return { language: "id", unsupportedReason: null };
  }
  if (
    idScore > 0 &&
    /\b(?:kemarin|kmrn|habis\s+berapa|berapa|struk|pengeluaran|belum\s+diverifikasi|kapan|dimana|di\s+mana|bandingkan|kalau|kalo|aja|nggak|gak|gimana|hapus|ubah|besok|bulan\s+ini|bulan\s+lalu|minggu\s+lalu|hari\s+ini|paling\s+mahal|terakhir)\b/i.test(
      trimmed,
    )
  ) {
    return { language: "id", unsupportedReason: null };
  }
  return { language: "en", unsupportedReason: null };
}
