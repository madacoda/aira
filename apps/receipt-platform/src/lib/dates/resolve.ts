import type { ClockPort } from "../ports";

export class SystemClock implements ClockPort {
  now(): Date {
    return new Date();
  }
}

export class InvalidDateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidDateError";
  }
}

export interface LocalParts {
  date: string; // YYYY-MM-DD
  time: string; // HH:mm:ss
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  offsetIso: string; // e.g. +07:00
}

export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function sanitizeTimezone(tz?: string | null, fallback = "Asia/Jakarta"): string {
  if (tz && isValidTimezone(tz)) return tz;
  return isValidTimezone(fallback) ? fallback : "UTC";
}

export function getLocalParts(instant: Date, timeZone: string): LocalParts {
  const safeTz = sanitizeTimezone(timeZone);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZoneName: "shortOffset",
  }).formatToParts(instant);

  const pick = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const year = Number(pick("year"));
  const month = Number(pick("month"));
  const day = Number(pick("day"));
  const hourRaw = pick("hour");
  const hour = hourRaw === "24" ? "00" : hourRaw.padStart(2, "0");
  const minute = pick("minute").padStart(2, "0");
  const second = pick("second").padStart(2, "0");

  const tzName = pick("timeZoneName"); // e.g. "GMT+7", "GMT-5:30", "GMT"
  const offsetMatch = /^GMT(?:([+-])(\d{1,2})(?::(\d{2}))?)?$/.exec(tzName);
  let offsetIso = "+00:00";
  if (offsetMatch && offsetMatch[1]) {
    const sign = offsetMatch[1];
    const h = (offsetMatch[2] ?? "0").padStart(2, "0");
    const m = (offsetMatch[3] ?? "0").padStart(2, "0");
    offsetIso = `${sign}${h}:${m}`;
  }

  return {
    date: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    time: `${hour}:${minute}:${second}`,
    year,
    month,
    day,
    offsetIso,
  };
}

export function addDaysToIsoDate(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return formatUtcDate(dt);
}

function formatUtcDate(dt: Date): string {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export function localDateTimeToUtcIso(
  localDate: string,
  localTime: string | null,
  timeZone: string,
): string | null {
  if (!localTime) return null;
  const normalizedTime = localTime.length === 5 ? `${localTime}:00` : localTime;
  const [y, m, d] = localDate.split("-").map(Number);
  const [hh, mm, ss] = normalizedTime.split(":").map(Number);
  if (!isValidCalendarDate(y!, m!, d!) || hh === undefined || mm === undefined || ss === undefined) {
    return null;
  }
  const safeTz = sanitizeTimezone(timeZone);
  const approxUtc = new Date(Date.UTC(y!, m! - 1, d!, hh, mm, ss));
  const localAtApprox = getLocalParts(approxUtc, safeTz);
  const localAsUtcMs = Date.parse(`${localAtApprox.date}T${localAtApprox.time}Z`);
  const diffMs = localAsUtcMs - approxUtc.getTime();
  return new Date(approxUtc.getTime() - diffMs).toISOString();
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, januari: 1,
  feb: 2, february: 2, februari: 2,
  mar: 3, march: 3, maret: 3,
  apr: 4, april: 4,
  may: 5, mei: 5,
  jun: 6, june: 6, juni: 6,
  jul: 7, july: 7, juli: 7,
  aug: 8, august: 8, agustus: 8, agu: 8, agt: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, oktober: 10, okt: 10,
  nov: 11, november: 11,
  dec: 12, december: 12, desember: 12, des: 12,
};

const ALL_TIME_START = "2005-01-01";

function mondayOfIsoWeek(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  const dow = dt.getUTCDay(); // 0=Sun..6=Sat
  const offset = dow === 0 ? -6 : 1 - dow;
  dt.setUTCDate(dt.getUTCDate() + offset);
  return formatUtcDate(dt);
}

function monthBounds(year: number, month: number): { start: string; end: string } {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, "0");
  return {
    start: `${year}-${mm}-01`,
    end: `${year}-${mm}-${String(lastDay).padStart(2, "0")}`,
  };
}

export interface ResolvedDateRange {
  start_date: string;
  end_date: string;
  interpretation: string;
  timezone: string;
  month?: number;
  day?: number;
  other_years_with_data?: string[];
  is_future?: boolean;
}

export function resolveDateExpression(
  expression: string,
  now: Date,
  timeZone = "Asia/Jakarta",
): ResolvedDateRange {
  const safeTz = sanitizeTimezone(timeZone);
  const todayParts = getLocalParts(now, safeTz);
  const today = todayParts.date;
  const norm = expression
    .trim()
    .toLowerCase()
    .replace(/^(?:tanggal|tgl|on|for|during|in)\s+/i, "")
    .replace(/\s+/g, " ");

  // Explicit range: "from A to B", "dari A sampai B", "A to B", "A - B"
  const rangeMatch =
    /^(?:from\s+|dari\s+)?(.+?)\s+(?:to|until|through|sampai(?:\s+dengan)?|s\.?d\.?|hingga|-)\s+(.+)$/i.exec(norm);
  if (rangeMatch && !/^\d{4}-\d{2}-\d{2}$/.test(norm)) {
    const leftRaw = rangeMatch[1]!.trim();
    const rightRaw = rangeMatch[2]!.trim();
    // Avoid splitting hyphenated expressions like "last-month"
    if (leftRaw.length >= 3 && rightRaw.length >= 3) {
      try {
        const left = resolveDateExpression(leftRaw, now, safeTz);
        const right = resolveDateExpression(rightRaw, now, safeTz);
        const start = left.start_date <= right.end_date ? left.start_date : right.start_date;
        const end = left.start_date <= right.end_date ? right.end_date : left.end_date;
        return {
          start_date: start,
          end_date: end,
          interpretation: `Explicit date range (${start} to ${end})`,
          timezone: safeTz,
          is_future: start > today,
        };
      } catch (err) {
        if (err instanceof InvalidDateError) throw err;
        // Fall through to single-expression parsing if the hyphen wasn't a date range separator
      }
    }
  }

  // Future relative words
  if (norm === "tomorrow" || norm === "besok" || norm === "esok") {
    const d = addDaysToIsoDate(today, 1);
    return { start_date: d, end_date: d, interpretation: "Tomorrow in user timezone", timezone: safeTz, is_future: true };
  }
  if (norm === "lusa" || norm === "day after tomorrow") {
    const d = addDaysToIsoDate(today, 2);
    return { start_date: d, end_date: d, interpretation: "Two days from today", timezone: safeTz, is_future: true };
  }
  if (norm === "next week" || norm === "minggu depan" || norm === "pekan depan") {
    const start = addDaysToIsoDate(mondayOfIsoWeek(today), 7);
    const end = addDaysToIsoDate(start, 6);
    return { start_date: start, end_date: end, interpretation: "Next week", timezone: safeTz, is_future: true };
  }
  if (norm === "next month" || norm === "bulan depan") {
    const nextYear = todayParts.month === 12 ? todayParts.year + 1 : todayParts.year;
    const nextMonth = todayParts.month === 12 ? 1 : todayParts.month + 1;
    const b = monthBounds(nextYear, nextMonth);
    return { start_date: b.start, end_date: b.end, interpretation: "Next calendar month", timezone: safeTz, is_future: true };
  }

  // Today / Yesterday / Day before yesterday
  if (norm === "today" || norm === "hari ini") {
    return { start_date: today, end_date: today, interpretation: "Today in user timezone", timezone: safeTz };
  }
  if (norm === "yesterday" || norm === "kemarin" || norm === "kmrn" || norm === "semalam") {
    const y = addDaysToIsoDate(today, -1);
    return { start_date: y, end_date: y, interpretation: "Yesterday in user timezone", timezone: safeTz };
  }
  if (norm === "day before yesterday" || norm === "kemarin lusa") {
    const y = addDaysToIsoDate(today, -2);
    return { start_date: y, end_date: y, interpretation: "Two days ago in user timezone", timezone: safeTz };
  }

  // "3 days ago" / "3 hari lalu" / "3 hari yang lalu"
  const agoMatch = /^(\d{1,3})\s+(?:days?\s+ago|hari\s+(?:yang\s+)?lalu)$/.exec(norm);
  if (agoMatch) {
    const n = Number(agoMatch[1]);
    const d = addDaysToIsoDate(today, -n);
    return {
      start_date: d,
      end_date: d,
      interpretation: `${n} day${n === 1 ? "" : "s"} ago`,
      timezone: safeTz,
    };
  }

  // "last 7 days" / "past 2 weeks" / "last 3 months" / "7 hari terakhir" / "sebulan terakhir"
  const rollingMatch =
    /(?:last|past)\s+(\d{1,3})\s+(day|week|month)s?\b/.exec(norm) ??
    /^(\d{1,3})\s+(hari|minggu|pekan|bulan)\s+(?:terakhir|belakangan)$/.exec(norm) ??
    (norm === "sebulan terakhir" ? ["", "1", "bulan"] : null);
  if (rollingMatch) {
    const n = Math.max(1, Number(rollingMatch[1]));
    const unit = rollingMatch[2]!;
    let start: string;
    if (unit === "month" || unit === "bulan") {
      const lastDay = new Date(Date.UTC(todayParts.year, todayParts.month - n, 0)).getUTCDate();
      const sameDay = new Date(Date.UTC(todayParts.year, todayParts.month - 1 - n, Math.min(todayParts.day, lastDay)));
      start = addDaysToIsoDate(formatUtcDate(sameDay), 1);
    } else {
      start = addDaysToIsoDate(today, 1 - n * (unit === "day" || unit === "hari" ? 1 : 7));
    }
    return {
      start_date: start,
      end_date: today,
      interpretation: `Rolling window inclusive of today (${start} to ${today})`,
      timezone: safeTz,
    };
  }

  // Week windows
  if (norm === "this week" || norm === "minggu ini" || norm === "pekan ini") {
    return {
      start_date: mondayOfIsoWeek(today),
      end_date: today,
      interpretation: "This week (Monday to today)",
      timezone: safeTz,
    };
  }
  if (norm === "last week" || norm === "minggu lalu" || norm === "pekan lalu" || norm === "seminggu terakhir") {
    return {
      start_date: addDaysToIsoDate(today, -6),
      end_date: today,
      interpretation: "Last 7 calendar days inclusive",
      timezone: safeTz,
    };
  }

  // Month windows
  if (norm === "this month" || norm === "bulan ini") {
    const start = `${todayParts.year}-${String(todayParts.month).padStart(2, "0")}-01`;
    return { start_date: start, end_date: today, interpretation: "Month to date", timezone: safeTz };
  }
  if (norm === "last month" || norm === "bulan lalu") {
    const prevYear = todayParts.month === 1 ? todayParts.year - 1 : todayParts.year;
    const prevMonth = todayParts.month === 1 ? 12 : todayParts.month - 1;
    const b = monthBounds(prevYear, prevMonth);
    return {
      start_date: b.start,
      end_date: b.end,
      interpretation: "Previous calendar month",
      timezone: safeTz,
    };
  }

  // Year & all-time windows
  if (norm === "this year" || norm === "tahun ini") {
    return {
      start_date: `${todayParts.year}-01-01`,
      end_date: today,
      interpretation: "Year to date",
      timezone: safeTz,
    };
  }
  if (norm === "last year" || norm === "tahun lalu") {
    const y = todayParts.year - 1;
    return {
      start_date: `${y}-01-01`,
      end_date: `${y}-12-31`,
      interpretation: `Full year ${y}`,
      timezone: safeTz,
    };
  }
  if (
    norm === "all time" ||
    norm === "overall" ||
    norm === "ever" ||
    norm === "semua" ||
    norm === "semua waktu" ||
    norm === "sepanjang waktu" ||
    norm === "selama ini"
  ) {
    return {
      start_date: ALL_TIME_START,
      end_date: today,
      interpretation: "All time",
      timezone: safeTz,
    };
  }

  // Previous calendar week (Mon..Sun), used when comparing "this week vs last week"
  if (norm === "previous week" || norm === "minggu sebelumnya" || norm === "pekan sebelumnya") {
    const start = addDaysToIsoDate(mondayOfIsoWeek(today), -7);
    return { start_date: start, end_date: addDaysToIsoDate(start, 6), interpretation: "Previous calendar week", timezone: safeTz };
  }

  // Bare year: "2025", "tahun 2025"
  const yearMatch = /^(?:tahun\s+|year\s+)?(20\d{2})$/.exec(norm);
  if (yearMatch) {
    const y = Number(yearMatch[1]);
    const end = `${y}-12-31` > today ? today : `${y}-12-31`;
    return {
      start_date: `${y}-01-01`,
      end_date: `${y}-01-01` > today ? `${y}-12-31` : end,
      interpretation: `Year ${y}`,
      timezone: safeTz,
      is_future: `${y}-01-01` > today,
    };
  }

  // Weekday: most recent one on or before today; "last monday" / "senin lalu" is strictly before today
  const weekdayMatch =
    /^(last\s+)?(?:hari\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|senin|selasa|rabu|kamis|jum['’]?at|sabtu|minggu)(\s+(?:lalu|kemarin|kemaren))?$/.exec(norm);
  if (weekdayMatch) {
    const names = ["monday|senin", "tuesday|selasa", "wednesday|rabu", "thursday|kamis", "friday|jum['’]?at", "saturday|sabtu", "sunday|minggu"];
    const target = names.findIndex((n) => new RegExp(`^(?:${n})$`).test(weekdayMatch[2]!));
    const todayIdx = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
    let back = (todayIdx - target + 7) % 7;
    if (back === 0 && (weekdayMatch[1] || weekdayMatch[3])) back = 7;
    const d = addDaysToIsoDate(today, -back);
    return { start_date: d, end_date: d, interpretation: `Most recent ${weekdayMatch[2]}`, timezone: safeTz };
  }

  // Month-only or Month + Year: "June", "Juni", "Oktober 2026", "bulan Desember"
  const monthOnlyMatch = /^(?:bulan\s+)?([a-z]+)(?:\s+(20\d{2}))?$/.exec(norm);
  if (monthOnlyMatch && MONTHS[monthOnlyMatch[1]!]) {
    const month = MONTHS[monthOnlyMatch[1]!]!;
    const explicitYear = monthOnlyMatch[2] ? Number(monthOnlyMatch[2]) : null;
    const year =
      explicitYear ?? (month <= todayParts.month ? todayParts.year : todayParts.year - 1);
    const b = monthBounds(year, month);
    return {
      start_date: b.start,
      end_date: b.end > today && !explicitYear ? today : b.end,
      interpretation: `Month ${year}-${String(month).padStart(2, "0")}`,
      timezone: safeTz,
      is_future: b.start > today,
    };
  }

  // Exact ISO date: YYYY-MM-DD
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(norm);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (!isValidCalendarDate(y, m, d)) {
      throw new InvalidDateError(`Invalid calendar date: ${expression}`);
    }
    return {
      start_date: norm,
      end_date: norm,
      interpretation: "Explicit ISO calendar date",
      timezone: safeTz,
      is_future: norm > today,
    };
  }

  // Slash dates are day/month, the Indonesian order: "20/06", "20/06/2026"
  const slashMatch = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/.exec(norm);
  // Day + Month (+ optional Year): "20 June", "20 Jun 2025", "20th June", "30 Feb"
  const dayMonthMatch = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)(?:\s+(\d{4}))?$/.exec(norm);
  // Month + Day (+ optional Year): "June 20", "Jun 20, 2025"
  const monthDayMatch = /^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/.exec(norm);

  const slashMonth = slashMatch ? Object.keys(MONTHS).find((name) => MONTHS[name] === Number(slashMatch[2])) : undefined;
  if (slashMatch && !slashMonth) throw new InvalidDateError(`Invalid calendar date: ${expression}`);

  const parsed = slashMatch
    ? { day: Number(slashMatch[1]), monthName: slashMonth!, yearStr: slashMatch[3] }
    : dayMonthMatch
    ? { day: Number(dayMonthMatch[1]), monthName: dayMonthMatch[2]!, yearStr: dayMonthMatch[3] }
    : monthDayMatch
      ? { day: Number(monthDayMatch[2]), monthName: monthDayMatch[1]!, yearStr: monthDayMatch[3] }
      : null;

  if (parsed && MONTHS[parsed.monthName]) {
    const month = MONTHS[parsed.monthName]!;
    const day = parsed.day;
    if (day < 1 || day > 31) {
      throw new InvalidDateError(`Invalid calendar date: ${expression}`);
    }
    if (parsed.yearStr) {
      const year = Number(parsed.yearStr);
      if (!isValidCalendarDate(year, month, day)) {
        throw new InvalidDateError(`Invalid calendar date: ${expression}`);
      }
      const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      return {
        start_date: iso,
        end_date: iso,
        interpretation: `Explicit date ${iso}`,
        timezone: safeTz,
        month,
        day,
        is_future: iso > today,
      };
    }

    // Check if the day/month exists in ANY leap-aware year (reject 30 Feb, 31 April, 32 Jan!)
    const existsInAnyYear = isValidCalendarDate(2024, month, day);
    if (!existsInAnyYear) {
      throw new InvalidDateError(`Invalid calendar date: ${expression}`);
    }

    // Ambiguous year: choose the most recent valid occurrence <= today (handles Feb 29 leap years!)
    for (let candidateYear = todayParts.year; candidateYear >= todayParts.year - 8; candidateYear--) {
      if (!isValidCalendarDate(candidateYear, month, day)) continue;
      const iso = `${candidateYear}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      if (iso <= today) {
        return {
          start_date: iso,
          end_date: iso,
          interpretation: `Most recent past occurrence of ${day} ${parsed.monthName} (resolved to ${candidateYear})`,
          timezone: safeTz,
          month,
          day,
        };
      }
    }
    throw new InvalidDateError(`Could not resolve calendar date: ${expression}`);
  }

  throw new Error(
    `Unrecognized date expression: "${expression}". Use YYYY-MM-DD, "today", "yesterday", "last 7 days", or "20 June".`,
  );
}
