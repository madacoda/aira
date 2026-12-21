//! Arbitrary-schema, constant-memory streaming CSV/GZIP/ZIP inspector emitting
//! progressive NDJSON events matching `apps/receipt-platform/src/lib/parser/types.ts`.
//!
//! Zero serde, zero regex, zero math crates. Reuses `crate::sketches::HyperLogLog`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::File;
use std::io::{self, BufReader, Cursor, Read};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use csv::{ByteRecord, ReaderBuilder};
use flate2::read::MultiGzDecoder;
use zip::{CompressionMethod, ZipArchive};

use crate::sketches::HyperLogLog;

const SNIFF_BYTES: usize = 16 * 1024;
const STREAM_BATCH_ROWS: usize = 2048;
const PREVIEW_ROW_LIMIT: usize = 50;
const MALFORMED_ROW_LIMIT: usize = 50;
const EXACT_CARDINALITY_THRESHOLD: usize = 4096;
const TOP_K_CAPACITY: usize = 128;
const MAX_EXACT_CATEGORY_MAP: usize = 1000;
const MAX_TRACKED_TLDS: usize = 200;
const MAX_DISTINCT_DATES: usize = 20_000;
pub const DEFAULT_MAX_DECOMPRESSED_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DelimiterOption {
    Auto,
    Fixed(u8),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeaderOption {
    Auto,
    True,
    False,
}

#[derive(Debug, Clone)]
pub struct InspectOptions {
    pub file_path: String,
    pub display_name: String,
    pub display_size: Option<u64>,
    pub delimiter: DelimiterOption,
    pub header: HeaderOption,
    pub max_decompressed_bytes: u64,
    pub progress_interval_ms: u64,
}

// =========================================================================
// Minimal RFC 8259 JSON string helper (zero serde dep)
// =========================================================================

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn round_to(n: f64, digits: i32) -> f64 {
    if !n.is_finite() {
        return 0.0;
    }
    let f = 10_f64.powi(digits);
    (n * f).round() / f
}

fn push_num(out: &mut String, n: f64, digits: i32) {
    let r = round_to(n, digits);
    let _ = write!(out, "{r}");
}

fn fmt_u64_commas(n: u64) -> String {
    let s = n.to_string();
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len + len / 3);
    for (i, &b) in bytes.iter().enumerate() {
        if i > 0 && (len - i) % 3 == 0 {
            out.push(',');
        }
        out.push(b as char);
    }
    out
}

fn fmt_f64_commas(n: f64, digits: i32) -> String {
    let r = round_to(n, digits);
    let neg = r < 0.0;
    let abs = r.abs();
    let int_part = abs.trunc() as u64;
    let frac = abs - (int_part as f64);
    let mut out = String::new();
    if neg {
        out.push('-');
    }
    out.push_str(&fmt_u64_commas(int_part));
    if frac > 1e-9 && digits > 0 {
        let formatted = format!("{frac:.prec$}", prec = digits as usize);
        let trimmed = formatted
            .trim_start_matches('0')
            .trim_end_matches('0')
            .trim_end_matches('.');
        out.push_str(trimmed);
    }
    out
}

fn plural<'a>(n: u64, singular: &'a str, plural_form: &'a str) -> &'a str {
    if n == 1 { singular } else { plural_form }
}

fn has_key_id_token(name: &str) -> bool {
    name.to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|tok| matches!(tok, "id" | "uuid" | "guid" | "sku" | "index" | "seq" | "code" | "key"))
}

fn extract_email_domain_bytes(email: &[u8]) -> Option<String> {
    let at = email.iter().position(|&b| b == b'@')?;
    if at == 0 || at + 1 >= email.len() {
        return None;
    }
    let dom = std::str::from_utf8(&email[at + 1..]).ok()?.to_ascii_lowercase();
    if dom.contains('.') { Some(dom) } else { None }
}

fn parse_url_parts_bytes(url: &[u8]) -> (&'static str, String, String) {
    let s = String::from_utf8_lossy(url).to_ascii_lowercase();
    let (scheme, rest) = if let Some(r) = s.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = s.strip_prefix("http://") {
        ("http", r)
    } else {
        ("other", s.as_str())
    };
    let host_end = rest
        .find(['/', '?', '#'])
        .unwrap_or(rest.len());
    let host = &rest[..host_end];
    let bare = host.strip_prefix("www.").unwrap_or(host);
    let tld = bare
        .rfind('.')
        .map(|dot| bare[dot + 1..].to_string())
        .unwrap_or_default();
    (scheme, bare.to_string(), tld)
}

fn rfc3339_utc_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    // Howard Hinnant civil_from_days
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let mut y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}Z")
}

fn truncate_utf8_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let keep = max_chars.saturating_sub(3);
    let mut out: String = s.chars().take(keep).collect();
    out.push_str("...");
    out
}

// =========================================================================
// Zip-Bomb bounded byte counter + streaming UTF-16 -> UTF-8 transcoder
// =========================================================================

struct BoundedReader<R: Read> {
    inner: R,
    counter: Arc<AtomicU64>,
    limit: u64,
}

impl<R: Read> Read for BoundedReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            let total = self.counter.fetch_add(n as u64, Ordering::Relaxed) + n as u64;
            if total > self.limit {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!(
                        "Decompressed payload exceeds safety limit ({} MB).",
                        self.limit / 1_048_576
                    ),
                ));
            }
        }
        Ok(n)
    }
}

struct Utf16ToUtf8Reader<R: Read> {
    inner: R,
    big_endian: bool,
    raw_buf: Vec<u8>,
    raw_len: usize,
    out_buf: Vec<u8>,
    out_pos: usize,
    pending_high: Option<u16>,
    eof: bool,
}

impl<R: Read> Utf16ToUtf8Reader<R> {
    fn new(inner: R, big_endian: bool) -> Self {
        Self {
            inner,
            big_endian,
            raw_buf: vec![0_u8; 16 * 1024],
            raw_len: 0,
            out_buf: Vec::with_capacity(16 * 1024),
            out_pos: 0,
            pending_high: None,
            eof: false,
        }
    }

    fn refill(&mut self) -> io::Result<()> {
        self.out_buf.clear();
        self.out_pos = 0;
        if self.eof {
            return Ok(());
        }
        let read_n = self.inner.read(&mut self.raw_buf[self.raw_len..])?;
        if read_n == 0 {
            self.eof = true;
            if let Some(_hi) = self.pending_high.take() {
                let mut tmp = [0_u8; 4];
                self.out_buf
                    .extend_from_slice(char::REPLACEMENT_CHARACTER.encode_utf8(&mut tmp).as_bytes());
            }
            return Ok(());
        }
        self.raw_len += read_n;
        let pairs = self.raw_len / 2;
        let mut encode_buf = [0_u8; 4];
        for p in 0..pairs {
            let b0 = self.raw_buf[p * 2];
            let b1 = self.raw_buf[p * 2 + 1];
            let unit = if self.big_endian {
                u16::from_be_bytes([b0, b1])
            } else {
                u16::from_le_bytes([b0, b1])
            };
            if let Some(hi) = self.pending_high.take() {
                if (0xDC00..=0xDFFF).contains(&unit) {
                    let cp = 0x10000 + (((hi as u32 - 0xD800) << 10) | (unit as u32 - 0xDC00));
                    let ch = char::from_u32(cp).unwrap_or(char::REPLACEMENT_CHARACTER);
                    self.out_buf
                        .extend_from_slice(ch.encode_utf8(&mut encode_buf).as_bytes());
                    continue;
                }
                self.out_buf.extend_from_slice(
                    char::REPLACEMENT_CHARACTER
                        .encode_utf8(&mut encode_buf)
                        .as_bytes(),
                );
            }
            if (0xD800..=0xDBFF).contains(&unit) {
                self.pending_high = Some(unit);
            } else if (0xDC00..=0xDFFF).contains(&unit) {
                self.out_buf.extend_from_slice(
                    char::REPLACEMENT_CHARACTER
                        .encode_utf8(&mut encode_buf)
                        .as_bytes(),
                );
            } else {
                let ch = char::from_u32(unit as u32).unwrap_or(char::REPLACEMENT_CHARACTER);
                self.out_buf
                    .extend_from_slice(ch.encode_utf8(&mut encode_buf).as_bytes());
            }
        }
        let leftover = self.raw_len % 2;
        if leftover == 1 {
            self.raw_buf[0] = self.raw_buf[pairs * 2];
            self.raw_len = 1;
        } else {
            self.raw_len = 0;
        }
        Ok(())
    }
}

impl<R: Read> Read for Utf16ToUtf8Reader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        while self.out_pos >= self.out_buf.len() {
            if self.eof {
                return Ok(0);
            }
            self.refill()?;
        }
        let avail = self.out_buf.len() - self.out_pos;
        let n = avail.min(buf.len());
        buf[..n].copy_from_slice(&self.out_buf[self.out_pos..self.out_pos + n]);
        self.out_pos += n;
        Ok(n)
    }
}

// =========================================================================
// Binary sniffing, BOM, dialect detection, header normalization
// =========================================================================

fn detect_unsupported_binary(head: &[u8]) -> Option<&'static str> {
    if head.len() >= 4 {
        if head[0] == 0x89 && head[1] == 0x50 && head[2] == 0x4E && head[3] == 0x47 {
            return Some("Uploaded file appears to be a PNG image, not a CSV text file.");
        }
        if head[0] == 0xFF && head[1] == 0xD8 && head[2] == 0xFF {
            return Some("Uploaded file appears to be a JPEG image, not a CSV text file.");
        }
        if head[0] == 0x25 && head[1] == 0x50 && head[2] == 0x44 && head[3] == 0x46 {
            return Some("Uploaded file appears to be a PDF document, not a CSV text file.");
        }
        if head[0] == 0x47 && head[1] == 0x49 && head[2] == 0x46 && head[3] == 0x38 {
            return Some("Uploaded file appears to be a GIF image, not a CSV text file.");
        }
    }
    let is_utf16 = head.len() >= 2
        && ((head[0] == 0xFF && head[1] == 0xFE) || (head[0] == 0xFE && head[1] == 0xFF));
    if !is_utf16 && head.iter().take(4096).any(|&b| b == 0) {
        return Some("Uploaded file contains binary NUL bytes and does not look like a CSV.");
    }
    None
}

#[derive(Debug, Clone, Copy)]
struct BomInfo {
    bom: &'static str,
    encoding: &'static str,
    skip: usize,
    utf16_be: Option<bool>,
}

fn detect_bom(bytes: &[u8]) -> BomInfo {
    if bytes.len() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF {
        BomInfo {
            bom: "utf-8",
            encoding: "utf-8",
            skip: 3,
            utf16_be: None,
        }
    } else if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        BomInfo {
            bom: "utf-16le",
            encoding: "utf-16le",
            skip: 2,
            utf16_be: Some(false),
        }
    } else if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        BomInfo {
            bom: "utf-16be",
            encoding: "utf-16be",
            skip: 2,
            utf16_be: Some(true),
        }
    } else {
        BomInfo {
            bom: "none",
            encoding: "utf-8",
            skip: 0,
            utf16_be: None,
        }
    }
}

fn delimiter_label(d: u8) -> &'static str {
    match d {
        b',' => "Comma (,)",
        b';' => "Semicolon (;)",
        b'\t' => "Tab (\\t)",
        b'|' => "Pipe (|)",
        _ => "Custom",
    }
}

fn detect_line_ending(sample: &[u8]) -> &'static str {
    let mut in_quotes = false;
    let (mut crlf, mut lf, mut cr) = (0_u32, 0_u32, 0_u32);
    let mut i = 0;
    while i < sample.len() {
        let b = sample[i];
        if b == b'"' {
            if in_quotes && i + 1 < sample.len() && sample[i + 1] == b'"' {
                i += 2;
                continue;
            }
            in_quotes = !in_quotes;
            i += 1;
            continue;
        }
        if !in_quotes {
            if b == b'\r' {
                if i + 1 < sample.len() && sample[i + 1] == b'\n' {
                    crlf += 1;
                    i += 2;
                    continue;
                }
                cr += 1;
            } else if b == b'\n' {
                lf += 1;
            }
        }
        i += 1;
    }
    let kinds = u8::from(crlf > 0) + u8::from(lf > 0) + u8::from(cr > 0);
    if kinds == 0 {
        "NONE"
    } else if kinds > 1 {
        "MIXED"
    } else if crlf > 0 {
        "CRLF"
    } else if lf > 0 {
        "LF"
    } else {
        "CR"
    }
}

fn parse_sample_rows(sample: &[u8], delim: u8, max_rows: usize) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut rdr = ReaderBuilder::new()
        .delimiter(delim)
        .has_headers(false)
        .flexible(true)
        .from_reader(sample);
    let mut rec = ByteRecord::new();
    while rows.len() < max_rows {
        match rdr.read_byte_record(&mut rec) {
            Ok(true) => {
                if rec.len() == 1 && rec[0].is_empty() {
                    continue;
                }
                rows.push(
                    rec.iter()
                        .map(|f| String::from_utf8_lossy(f).into_owned())
                        .collect(),
                );
            }
            _ => break,
        }
    }
    // Drop possibly truncated trailing line when sniff window is near full
    if sample.len() >= SNIFF_BYTES - 1024 && rows.len() > 2 {
        rows.pop();
    }
    rows
}

fn score_delimiter(sample: &[u8], delim: u8) -> (f64, usize) {
    let rows = parse_sample_rows(sample, delim, 25);
    if rows.is_empty() {
        return (0.0, 0);
    }
    let mut counts: HashMap<usize, usize> = HashMap::new();
    for r in &rows {
        *counts.entry(r.len()).or_insert(0) += 1;
    }
    let mut mode_cols = 1_usize;
    let mut mode_freq = 0_usize;
    for (cols, freq) in counts {
        if freq > mode_freq || (freq == mode_freq && cols > mode_cols) {
            mode_cols = cols;
            mode_freq = freq;
        }
    }
    let consistency = (mode_freq as f64) / (rows.len() as f64);
    if mode_cols < 2 {
        return (consistency * 0.1, mode_cols);
    }
    let score = consistency * 0.65 + 0.25 + (mode_cols.min(20) as f64) / 200.0;
    (score, mode_cols)
}

fn looks_typed_bytes(raw: &[u8]) -> bool {
    let v = trim_ascii(raw);
    if v.is_empty() {
        return false;
    }
    is_int(v)
        || is_decimal(v, true)
        || is_bool(v)
        || is_iso_date(v)
        || is_iso_datetime(v)
        || is_email(v)
        || is_url(v)
}

fn infer_has_header(rows: &[Vec<String>]) -> (bool, f64) {
    if rows.len() < 2 {
        return (true, 0.55);
    }
    let first = &rows[0];
    if first.is_empty() {
        return (true, 0.5);
    }
    let body = &rows[1..rows.len().min(16)];
    let mut first_typed = 0_usize;
    let mut first_non_empty = 0_usize;
    let mut first_seen = HashSet::new();
    let mut first_dupes = 0_usize;

    for cell in first {
        let t = cell.trim();
        if t.is_empty() {
            continue;
        }
        first_non_empty += 1;
        if looks_typed_bytes(t.as_bytes()) {
            first_typed += 1;
        }
        let key = t.to_ascii_lowercase();
        if !first_seen.insert(key) {
            first_dupes += 1;
        }
    }

    let mut body_typed_cols = 0_usize;
    for col in 0..first.len() {
        let (mut typed, mut non_empty) = (0_usize, 0_usize);
        for r in body {
            let cell = r.get(col).map(|s| s.trim()).unwrap_or("");
            if cell.is_empty() {
                continue;
            }
            non_empty += 1;
            if looks_typed_bytes(cell.as_bytes()) {
                typed += 1;
            }
        }
        if non_empty > 0 && (typed as f64) / (non_empty as f64) >= 0.6 {
            body_typed_cols += 1;
        }
    }

    let first_all_strings = first_non_empty > 0 && first_typed == 0;
    let first_unique = first_dupes == 0 && first_non_empty >= (first.len() * 3).div_ceil(5);

    if first_all_strings && body_typed_cols > 0 {
        (true, 0.96)
    } else if first_typed >= first.len().div_ceil(2) && body_typed_cols > 0 {
        (false, 0.85)
    } else if first_all_strings && first_unique {
        (true, 0.78)
    } else if first_dupes > 0 && first_typed > 0 {
        (false, 0.75)
    } else {
        (true, 0.6)
    }
}

struct DialectInfo {
    delimiter: u8,
    delimiter_auto: bool,
    line_ending: &'static str,
    has_header: bool,
    has_header_auto: bool,
    header_confidence: f64,
    bom: &'static str,
    encoding: &'static str,
    compressed: &'static str,
    zip_entry_name: Option<String>,
    estimated_header_cols: usize,
    blank_headers: usize,
    duplicate_headers: usize,
}

impl DialectInfo {
    fn write_json(&self, out: &mut String) {
        out.push('{');
        out.push_str("\"delimiter\":");
        push_json_str(out, &(self.delimiter as char).to_string());
        out.push_str(",\"delimiterLabel\":");
        push_json_str(out, delimiter_label(self.delimiter));
        let _ = write!(
            out,
            ",\"delimiterAutoDetected\":{},\"lineEnding\":",
            self.delimiter_auto
        );
        push_json_str(out, self.line_ending);
        let _ = write!(
            out,
            ",\"hasHeader\":{},\"hasHeaderAutoDetected\":{},\"bom\":",
            self.has_header, self.has_header_auto
        );
        push_json_str(out, self.bom);
        out.push_str(",\"encoding\":");
        push_json_str(out, self.encoding);
        out.push_str(",\"compressed\":");
        push_json_str(out, self.compressed);
        if let Some(ref entry) = self.zip_entry_name {
            out.push_str(",\"zipEntryName\":");
            push_json_str(out, entry);
        }
        out.push_str(",\"engine\":\"rust-native\"");
        let _ = write!(
            out,
            ",\"estimatedHeaderCols\":{},\"blankHeaders\":{},\"duplicateHeaders\":{},\"headerConfidence\":",
            self.estimated_header_cols, self.blank_headers, self.duplicate_headers
        );
        push_num(out, self.header_confidence, 2);
        out.push('}');
    }
}

fn normalize_headers(raw_fields: &ByteRecord, has_header: bool) -> (Vec<String>, Vec<String>, usize, usize) {
    let mut headers = Vec::with_capacity(raw_fields.len());
    let mut original = Vec::with_capacity(raw_fields.len());
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut blank_headers = 0_usize;
    let mut dup_headers = 0_usize;

    for (i, field) in raw_fields.iter().enumerate() {
        let stripped_s = String::from_utf8_lossy(field);
        let no_bom = stripped_s.trim_start_matches('\u{FEFF}');
        if !has_header {
            let name = format!("column_{}", i + 1);
            original.push(name.clone());
            headers.push(name);
            continue;
        }
        original.push(no_bom.to_string());
        let trimmed = no_bom.trim();
        let base = if trimmed.is_empty() {
            blank_headers += 1;
            format!("column_{}", i + 1)
        } else {
            trimmed.to_string()
        };
        let key = base.to_ascii_lowercase();
        let prev = *seen.get(&key).unwrap_or(&0);
        if prev > 0 {
            dup_headers += 1;
            let mut suffix = prev + 1;
            let mut candidate = format!("{base} ({suffix})");
            while seen.contains_key(&candidate.to_ascii_lowercase()) {
                suffix += 1;
                candidate = format!("{base} ({suffix})");
            }
            seen.insert(key, suffix);
            seen.insert(candidate.to_ascii_lowercase(), 1);
            headers.push(candidate);
        } else {
            seen.insert(key, 1);
            headers.push(base);
        }
    }
    (headers, original, blank_headers, dup_headers)
}

// =========================================================================
// Sketches: AdaptiveCardinality, IndexedMinHeapTopK, WelfordStats
// =========================================================================

enum CardinalityState {
    Exact(HashSet<Box<[u8]>>),
    Hll(Box<HyperLogLog>),
}

struct AdaptiveCardinality {
    state: CardinalityState,
}

impl AdaptiveCardinality {
    fn new() -> Self {
        Self {
            state: CardinalityState::Exact(HashSet::new()),
        }
    }

    #[inline]
    fn add(&mut self, value: &[u8]) {
        match &mut self.state {
            CardinalityState::Hll(hll) => {
                hll.add(value);
            }
            CardinalityState::Exact(set) => {
                if set.contains(value) {
                    return;
                }
                if set.len() < EXACT_CARDINALITY_THRESHOLD {
                    set.insert(value.into());
                    return;
                }
                let mut hll = Box::new(HyperLogLog::new());
                for existing in set.iter() {
                    hll.add(existing);
                }
                hll.add(value);
                self.state = CardinalityState::Hll(hll);
            }
        }
    }

    fn mode(&self) -> &'static str {
        match self.state {
            CardinalityState::Exact(_) => "exact",
            CardinalityState::Hll(_) => "hll",
        }
    }

    fn estimate(&self) -> u64 {
        match &self.state {
            CardinalityState::Exact(set) => set.len() as u64,
            CardinalityState::Hll(hll) => hll.estimate(),
        }
    }
}

/// Flat indexed binary min-heap implementing Space-Saving Top-K in O(log k) time,
/// tracking per-entry overcount error so `count - error` gives guaranteed lower bounds.
struct IndexedMinHeapTopK {
    capacity: usize,
    keys: Vec<Box<[u8]>>,
    counts: Vec<u64>,
    errors: Vec<u64>,
    index: HashMap<Box<[u8]>, usize>,
}

impl IndexedMinHeapTopK {
    fn new(capacity: usize) -> Self {
        let cap = capacity.max(16);
        Self {
            capacity: cap,
            keys: Vec::with_capacity(cap),
            counts: Vec::with_capacity(cap),
            errors: Vec::with_capacity(cap),
            index: HashMap::with_capacity(cap),
        }
    }

    #[inline]
    fn swap(&mut self, i: usize, j: usize) {
        self.keys.swap(i, j);
        self.counts.swap(i, j);
        self.errors.swap(i, j);
        self.index.insert(self.keys[i].clone(), i);
        self.index.insert(self.keys[j].clone(), j);
    }

    fn sift_up(&mut self, mut i: usize) {
        while i > 0 {
            let parent = (i - 1) >> 1;
            if self.counts[i] >= self.counts[parent] {
                break;
            }
            self.swap(i, parent);
            i = parent;
        }
    }

    fn sift_down(&mut self, mut i: usize) {
        let n = self.counts.len();
        loop {
            let left = (i << 1) + 1;
            if left >= n {
                break;
            }
            let right = left + 1;
            let smallest = if right < n && self.counts[right] < self.counts[left] {
                right
            } else {
                left
            };
            if self.counts[i] <= self.counts[smallest] {
                break;
            }
            self.swap(i, smallest);
            i = smallest;
        }
    }

    #[inline]
    fn add(&mut self, value: &[u8]) {
        if let Some(&pos) = self.index.get(value) {
            self.counts[pos] += 1;
            self.sift_down(pos);
            return;
        }
        if self.keys.len() < self.capacity {
            let pos = self.keys.len();
            let owned: Box<[u8]> = value.into();
            self.keys.push(owned.clone());
            self.counts.push(1);
            self.errors.push(0);
            self.index.insert(owned, pos);
            self.sift_up(pos);
            return;
        }
        let prev_min = self.counts[0];
        let evicted = std::mem::replace(&mut self.keys[0], value.into());
        self.index.remove(&evicted);
        self.counts[0] = prev_min + 1;
        self.errors[0] = prev_min;
        self.index.insert(self.keys[0].clone(), 0);
        self.sift_down(0);
    }

    fn top_k_guaranteed(&self, limit: usize) -> Vec<(String, u64)> {
        let mut items: Vec<(String, u64, u64)> = self
            .keys
            .iter()
            .zip(self.counts.iter())
            .zip(self.errors.iter())
            .map(|((k, &c), &e)| {
                (
                    String::from_utf8_lossy(k).into_owned(),
                    c.saturating_sub(e),
                    c,
                )
            })
            .filter(|(_, guaranteed, _)| *guaranteed >= 2)
            .collect();
        items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.cmp(&a.2)).then_with(|| a.0.cmp(&b.0)));
        items.truncate(limit);
        items.into_iter().map(|(v, g, _)| (v, g)).collect()
    }
}

struct WelfordStats {
    count: u64,
    min: f64,
    max: f64,
    mean: f64,
    m2: f64,
    sum: f64,
    zeros: u64,
    negatives: u64,
}

impl WelfordStats {
    fn new() -> Self {
        Self {
            count: 0,
            min: f64::INFINITY,
            max: f64::NEG_INFINITY,
            mean: 0.0,
            m2: 0.0,
            sum: 0.0,
            zeros: 0,
            negatives: 0,
        }
    }

    #[inline]
    fn add(&mut self, x: f64) {
        if !x.is_finite() {
            return;
        }
        self.count += 1;
        self.sum += x;
        if x < self.min {
            self.min = x;
        }
        if x > self.max {
            self.max = x;
        }
        if x == 0.0 {
            self.zeros += 1;
        } else if x < 0.0 {
            self.negatives += 1;
        }
        let delta = x - self.mean;
        self.mean += delta / (self.count as f64);
        let delta2 = x - self.mean;
        self.m2 += delta * delta2;
    }

    fn stddev(&self) -> f64 {
        if self.count < 2 {
            0.0
        } else {
            (self.m2 / (self.count as f64)).max(0.0).sqrt()
        }
    }
}

// =========================================================================
// Fast byte-level semantic type & safety classifiers (zero regex)
// =========================================================================

#[inline]
fn trim_ascii(bytes: &[u8]) -> &[u8] {
    let start = bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    let end = bytes
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map(|i| i + 1)
        .unwrap_or(start);
    &bytes[start..end]
}

#[inline]
fn is_int(v: &[u8]) -> bool {
    let rest = v.strip_prefix(b"+").or_else(|| v.strip_prefix(b"-")).unwrap_or(v);
    !rest.is_empty() && rest.iter().all(|b| b.is_ascii_digit())
}

#[inline]
fn is_decimal(v: &[u8], allow_eu_comma: bool) -> bool {
    let rest = v.strip_prefix(b"+").or_else(|| v.strip_prefix(b"-")).unwrap_or(v);
    if rest.is_empty() {
        return false;
    }
    let sep = if allow_eu_comma && rest.contains(&b',') && !rest.contains(&b'.') {
        b','
    } else {
        b'.'
    };
    let Some(pos) = rest.iter().position(|&b| b == sep) else {
        return false;
    };
    let left = &rest[..pos];
    let right = &rest[pos + 1..];
    !right.is_empty()
        && left.iter().all(|b| b.is_ascii_digit())
        && right.iter().all(|b| b.is_ascii_digit())
}

#[inline]
fn is_bool(v: &[u8]) -> bool {
    v.eq_ignore_ascii_case(b"true")
        || v.eq_ignore_ascii_case(b"false")
        || v.eq_ignore_ascii_case(b"yes")
        || v.eq_ignore_ascii_case(b"no")
        || v.eq_ignore_ascii_case(b"y")
        || v.eq_ignore_ascii_case(b"n")
}

#[inline]
fn parse_2_digits(a: u8, b: u8) -> Option<u32> {
    if a.is_ascii_digit() && b.is_ascii_digit() {
        Some(((a - b'0') as u32) * 10 + ((b - b'0') as u32))
    } else {
        None
    }
}

#[inline]
fn is_iso_date(v: &[u8]) -> bool {
    if v.len() != 10 || v[4] != b'-' || v[7] != b'-' {
        return false;
    }
    if !v[..4].iter().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Some(m) = parse_2_digits(v[5], v[6]) else {
        return false;
    };
    let Some(d) = parse_2_digits(v[8], v[9]) else {
        return false;
    };
    (1..=12).contains(&m) && (1..=31).contains(&d)
}

#[inline]
fn is_iso_datetime(v: &[u8]) -> bool {
    if v.len() < 16 || !is_iso_date(&v[..10]) {
        return false;
    }
    (v[10] == b'T' || v[10] == b' ')
        && v[13] == b':'
        && parse_2_digits(v[11], v[12]).is_some_and(|h| h <= 23)
        && parse_2_digits(v[14], v[15]).is_some_and(|m| m <= 59)
}

#[inline]
fn is_email(v: &[u8]) -> bool {
    if v.len() < 5 || v.iter().any(|b| b.is_ascii_whitespace()) {
        return false;
    }
    let Some(at) = v.iter().position(|&b| b == b'@') else {
        return false;
    };
    if at == 0 || at + 1 >= v.len() {
        return false;
    }
    let domain = &v[at + 1..];
    if domain.contains(&b'@') {
        return false;
    }
    match domain.iter().rposition(|&b| b == b'.') {
        Some(dot) => dot > 0 && domain.len() - dot > 2,
        None => false,
    }
}

#[inline]
fn is_url(v: &[u8]) -> bool {
    if v.iter().any(|b| b.is_ascii_whitespace()) {
        return false;
    }
    let lower_prefix_ok = v.len() >= 10
        && (v[..7].eq_ignore_ascii_case(b"http://")
            || (v.len() >= 11 && v[..8].eq_ignore_ascii_case(b"https://"))
            || v[..4].eq_ignore_ascii_case(b"www."));
    lower_prefix_ok && v.contains(&b'.')
}

#[inline]
fn is_phone_shape(v: &[u8]) -> bool {
    if v.len() < 7 || v.len() > 32 {
        return false;
    }
    let mut digits = 0_usize;
    let body = if let Some(ext_pos) = v.iter().position(|&b| b == b'x' || b == b'X') {
        &v[..ext_pos]
    } else {
        v
    };
    for (i, &b) in body.iter().enumerate() {
        if b.is_ascii_digit() {
            digits += 1;
        } else if matches!(b, b'(' | b')' | b'.' | b' ' | b'-') || (i == 0 && b == b'+') {
            continue;
        } else {
            return false;
        }
    }
    (7..=18).contains(&digits)
}

#[inline]
fn is_formula_risk(v: &[u8]) -> bool {
    if v.is_empty() {
        return false;
    }
    let c0 = v[0];
    if !matches!(c0, b'=' | b'+' | b'-' | b'@' | b'\t' | b'\r') {
        return false;
    }
    if (c0 == b'+' || c0 == b'-') && (is_int(v) || is_decimal(v, false)) {
        return false;
    }
    if c0 == b'+' && is_phone_shape(v) {
        return false;
    }
    true
}

fn is_currency(v: &[u8]) -> bool {
    let s = match std::str::from_utf8(v) {
        Ok(x) => x,
        Err(_) => return false,
    };
    let rest = if let Some(r) = s
        .strip_prefix('$')
        .or_else(|| s.strip_prefix('€'))
        .or_else(|| s.strip_prefix('£'))
    {
        r
    } else if s.len() >= 4 {
        let up = s.to_ascii_uppercase();
        if let Some(prefix_len) = ["IDR", "USD", "EUR", "GBP", "SGD", "JPY", "MYR", "RP."]
            .iter()
            .find(|p| up.starts_with(*p))
            .map(|p| p.len())
        {
            &s[prefix_len..]
        } else if up.starts_with("RP")
            && s.as_bytes()
                .get(2)
                .is_some_and(|b| b.is_ascii_whitespace() || b.is_ascii_digit())
        {
            &s[2..]
        } else {
            return false;
        }
    } else {
        return false;
    };
    let r = rest.trim();
    !r.is_empty()
        && r.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b',' | b'.' | b'-' | b'+' | b' '))
        && r.bytes().any(|b| b.is_ascii_digit())
}

fn parse_numeric(raw: &[u8], prefer_eu_comma: bool) -> Option<f64> {
    let s = std::str::from_utf8(raw).ok()?.trim();
    if s.is_empty() {
        return None;
    }
    let mut cleaned = String::with_capacity(s.len());
    for ch in s.chars() {
        if ch.is_ascii_digit() || matches!(ch, '.' | ',' | '+' | '-') {
            cleaned.push(ch);
        }
    }
    if cleaned.is_empty() {
        return None;
    }
    let has_c = cleaned.contains(',');
    let has_d = cleaned.contains('.');
    let normalized = if prefer_eu_comma && has_c && !has_d {
        cleaned.replace(',', ".")
    } else if has_c && has_d {
        let lc = cleaned.rfind(',').unwrap();
        let ld = cleaned.rfind('.').unwrap();
        if lc > ld {
            cleaned.replace('.', "").replace(',', ".")
        } else {
            cleaned.replace(',', "")
        }
    } else if has_c {
        let parts: Vec<&str> = cleaned.split(',').collect();
        if parts.len() >= 2 && parts[1..].iter().all(|p| p.len() == 3) {
            cleaned.replace(',', "")
        } else if parts.len() == 2 && parts[1].len() <= 2 {
            cleaned.replace(',', ".")
        } else {
            return None;
        }
    } else {
        cleaned
    };
    normalized.parse::<f64>().ok().filter(|n| n.is_finite())
}

fn days_from_ymd(y: i32, m: u32, d: u32) -> i64 {
    // Howard Hinnant days_from_civil
    let y = (y as i64) - i64::from(m <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m64 = m as u64;
    let doy = (153 * (if m64 > 2 { m64 - 3 } else { m64 + 9 }) + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn parse_iso_days(iso: &[u8; 10]) -> i64 {
    let y = std::str::from_utf8(&iso[..4])
        .ok()
        .and_then(|s| s.parse::<i32>().ok())
        .unwrap_or(1970);
    let m = parse_2_digits(iso[5], iso[6]).unwrap_or(1);
    let d = parse_2_digits(iso[8], iso[9]).unwrap_or(1);
    days_from_ymd(y, m, d)
}

fn days_in_range_inclusive(start: &[u8; 10], end: &[u8; 10]) -> u64 {
    let d = parse_iso_days(end) - parse_iso_days(start);
    if d < 0 { 1 } else { (d as u64) + 1 }
}

// =========================================================================
// Column Accumulator & Profiler
// =========================================================================

struct YearSpan {
    count: u64,
    min_date: [u8; 10],
    max_date: [u8; 10],
}

struct ColumnAccumulator {
    index: usize,
    name: String,
    original_name: String,

    non_null: u64,
    nulls: u64,
    min_len: usize,
    max_len: usize,
    sum_len: u64,
    whitespace_padded: u64,
    embedded_delim: u64,
    multiline: u64,
    formula_risk: u64,

    c_int: u64,
    c_dec: u64,
    c_curr: u64,
    c_bool: u64,
    c_date: u64,
    c_datetime: u64,
    c_email: u64,
    c_url: u64,
    c_phone: u64,

    https_count: u64,
    http_count: u64,
    other_scheme_count: u64,
    tld_counts: HashMap<String, u64>,
    phone_ext_count: u64,

    numeric: WelfordStats,
    cardinality: AdaptiveCardinality,
    top_k: IndexedMinHeapTopK,
    samples: Vec<String>,
    sample_seen: HashSet<Box<[u8]>>,
    category_counts: Option<HashMap<Box<[u8]>, u64>>,

    has_date: bool,
    min_date: [u8; 10],
    max_date: [u8; 10],
    distinct_dates: HashSet<[u8; 10]>,
    calendar_capped: bool,
    by_year: BTreeMap<String, YearSpan>,
}

impl ColumnAccumulator {
    fn new(index: usize, name: String, original_name: String) -> Self {
        Self {
            index,
            name,
            original_name,
            non_null: 0,
            nulls: 0,
            min_len: usize::MAX,
            max_len: 0,
            sum_len: 0,
            whitespace_padded: 0,
            embedded_delim: 0,
            multiline: 0,
            formula_risk: 0,
            c_int: 0,
            c_dec: 0,
            c_curr: 0,
            c_bool: 0,
            c_date: 0,
            c_datetime: 0,
            c_email: 0,
            c_url: 0,
            c_phone: 0,
            https_count: 0,
            http_count: 0,
            other_scheme_count: 0,
            tld_counts: HashMap::new(),
            phone_ext_count: 0,
            numeric: WelfordStats::new(),
            cardinality: AdaptiveCardinality::new(),
            top_k: IndexedMinHeapTopK::new(TOP_K_CAPACITY),
            samples: Vec::with_capacity(4),
            sample_seen: HashSet::new(),
            category_counts: Some(HashMap::new()),
            has_date: false,
            min_date: [0; 10],
            max_date: [0; 10],
            distinct_dates: HashSet::new(),
            calendar_capped: false,
            by_year: BTreeMap::new(),
        }
    }

    #[inline]
    fn track_date(&mut self, slice: &[u8]) {
        if slice.len() < 10 {
            return;
        }
        let mut d = [0_u8; 10];
        d.copy_from_slice(&slice[..10]);
        if !self.has_date {
            self.min_date = d;
            self.max_date = d;
            self.has_date = true;
        } else {
            if d < self.min_date {
                self.min_date = d;
            }
            if d > self.max_date {
                self.max_date = d;
            }
        }
        if !self.calendar_capped {
            if self.distinct_dates.len() < MAX_DISTINCT_DATES {
                self.distinct_dates.insert(d);
            } else {
                self.calendar_capped = true;
            }
        }
        let year_str = std::str::from_utf8(&d[..4]).unwrap_or("0000");
        if let Some(span) = self.by_year.get_mut(year_str) {
            span.count += 1;
            if d < span.min_date {
                span.min_date = d;
            }
            if d > span.max_date {
                span.max_date = d;
            }
        } else {
            self.by_year.insert(
                year_str.to_string(),
                YearSpan {
                    count: 1,
                    min_date: d,
                    max_date: d,
                },
            );
        }
    }

    #[inline]
    fn add_cell(&mut self, raw: &[u8], delim: u8, prefer_eu_comma: bool) -> (bool, bool, bool) {
        let has_delim = raw.contains(&delim);
        let has_nl = raw.contains(&b'\n') || raw.contains(&b'\r');
        if has_delim {
            self.embedded_delim += 1;
        }
        if has_nl {
            self.multiline += 1;
        }

        let trimmed = trim_ascii(raw);
        if trimmed.is_empty() {
            self.nulls += 1;
            return (has_delim, has_nl, false);
        }

        self.non_null += 1;
        if trimmed.len() != raw.len() {
            self.whitespace_padded += 1;
        }
        let rlen = raw.len();
        if rlen < self.min_len {
            self.min_len = rlen;
        }
        if rlen > self.max_len {
            self.max_len = rlen;
        }
        self.sum_len += rlen as u64;

        let risk = is_formula_risk(trimmed);
        if risk {
            self.formula_risk += 1;
        }

        self.cardinality.add(trimmed);
        self.top_k.add(trimmed);

        if self.samples.len() < 4 && !self.sample_seen.contains(trimmed) {
            self.sample_seen.insert(trimmed.into());
            self.samples
                .push(truncate_utf8_chars(&String::from_utf8_lossy(trimmed), 120));
        }

        if let Some(ref mut map) = self.category_counts {
            if let Some(c) = map.get_mut(trimmed) {
                *c += 1;
            } else if map.len() < MAX_EXACT_CATEGORY_MAP {
                map.insert(trimmed.into(), 1);
            } else {
                self.category_counts = None;
            }
        }

        let c0 = trimmed[0];
        let tlen = trimmed.len();
        if c0.is_ascii_digit() || matches!(c0, b'+' | b'-' | b'.') {
            if is_int(trimmed) {
                self.c_int += 1;
                if tlen <= 18 {
                    if let Ok(n) = std::str::from_utf8(trimmed).unwrap_or("").parse::<f64>() {
                        self.numeric.add(n);
                    }
                }
            } else if is_decimal(trimmed, prefer_eu_comma) {
                self.c_dec += 1;
                if let Some(n) = parse_numeric(trimmed, prefer_eu_comma) {
                    self.numeric.add(n);
                }
            } else if tlen == 10 && is_iso_date(trimmed) {
                self.c_date += 1;
                self.track_date(trimmed);
            } else if tlen >= 16 && is_iso_datetime(trimmed) {
                self.c_datetime += 1;
                self.track_date(trimmed);
            } else if is_phone_shape(trimmed) {
                self.c_phone += 1;
                if trimmed.iter().any(|&b| b == b'x' || b == b'X') {
                    self.phone_ext_count += 1;
                }
            }
            if tlen <= 5 && is_bool(trimmed) {
                self.c_bool += 1;
            }
            return (has_delim, has_nl, risk);
        }

        if tlen <= 5 && is_bool(trimmed) {
            self.c_bool += 1;
        } else if trimmed.contains(&b'@') && is_email(trimmed) {
            self.c_email += 1;
        } else if matches!(c0, b'h' | b'H' | b'w' | b'W') && is_url(trimmed) {
            self.c_url += 1;
            let (scheme, _, tld) = parse_url_parts_bytes(trimmed);
            match scheme {
                "https" => self.https_count += 1,
                "http" => self.http_count += 1,
                _ => self.other_scheme_count += 1,
            }
            if !tld.is_empty() {
                if let Some(cnt) = self.tld_counts.get_mut(&tld) {
                    *cnt += 1;
                } else if self.tld_counts.len() < MAX_TRACKED_TLDS {
                    self.tld_counts.insert(tld, 1);
                }
            }
        } else if is_currency(trimmed) {
            self.c_curr += 1;
            if let Some(n) = parse_numeric(trimmed, prefer_eu_comma) {
                self.numeric.add(n);
            }
        } else if c0 == b'(' && is_phone_shape(trimmed) {
            self.c_phone += 1;
            if trimmed.iter().any(|&b| b == b'x' || b == b'X') {
                self.phone_ext_count += 1;
            }
        }

        (has_delim, has_nl, risk)
    }

    fn resolve_type(&self, total_rows: u64) -> (&'static str, f64) {
        let n = self.non_null as f64;
        if self.non_null == 0 {
            return ("empty", 1.0);
        }
        let thresh = 0.85;
        let distinct = self.cardinality.estimate();
        let uniqueness = (distinct as f64) / n;

        if (self.c_email as f64) / n >= thresh {
            return ("email", round_to((self.c_email as f64) / n, 3));
        }
        if (self.c_url as f64) / n >= thresh {
            return ("url", round_to((self.c_url as f64) / n, 3));
        }
        if (self.c_datetime as f64) / n >= thresh {
            return ("datetime", round_to((self.c_datetime as f64) / n, 3));
        }
        if (self.c_date as f64) / n >= thresh {
            return ("date", round_to((self.c_date as f64) / n, 3));
        }
        if (self.c_bool as f64) / n >= thresh {
            return ("boolean", round_to((self.c_bool as f64) / n, 3));
        }
        if (self.c_curr as f64) / n >= thresh {
            return ("currency", round_to((self.c_curr as f64) / n, 3));
        }
        if (self.c_int as f64) / n >= thresh {
            return ("integer", round_to((self.c_int as f64) / n, 3));
        }
        if ((self.c_int + self.c_dec) as f64) / n >= thresh {
            return (
                "decimal",
                round_to(((self.c_int + self.c_dec) as f64) / n, 3),
            );
        }
        if (self.c_phone as f64) / n >= 0.75 {
            return ("phone", round_to((self.c_phone as f64) / n, 3));
        }

        let looks_id_name = has_key_id_token(&self.name);
        if total_rows >= 10
            && self.nulls == 0
            && uniqueness >= 0.98
            && self.max_len <= 64
            && (self.min_len == self.max_len || looks_id_name)
        {
            return ("id", round_to(uniqueness, 3));
        }
        if uniqueness <= 0.65
            && (distinct <= 50 || (self.non_null >= 50 && uniqueness <= 0.15 && distinct <= 1000))
        {
            return ("categorical", round_to(1.0 - uniqueness * 0.3, 3));
        }
        ("text", 0.7)
    }

    fn is_pk_candidate(&self, inferred: &str, distinct: u64, uniqueness_pct: f64, total_rows: u64) -> bool {
        if total_rows < 5 || self.nulls > 0 {
            return false;
        }
        let is_unique = (self.cardinality.mode() == "exact" && distinct == self.non_null)
            || (self.cardinality.mode() == "hll" && uniqueness_pct >= 99.0);
        if !is_unique {
            return false;
        }
        let id_tok = has_key_id_token(&self.name);
        if inferred == "id" {
            return true;
        }
        if inferred == "integer" {
            let contiguous_one_based = (self.numeric.min - 1.0).abs() < 1e-9
                && (self.numeric.max - (total_rows as f64)).abs() < 1e-9;
            return contiguous_one_based || id_tok;
        }
        id_tok && !matches!(inferred, "email" | "date" | "datetime")
    }

    fn top_values(&self) -> (&'static str, Vec<(String, u64)>) {
        if self.non_null == 0 {
            return ("exact", Vec::new());
        }
        if let Some(ref map) = self.category_counts {
            let mut items: Vec<(String, u64)> = map
                .iter()
                .map(|(k, &c)| (String::from_utf8_lossy(k).into_owned(), c))
                .collect();
            items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            items.truncate(8);
            return ("exact", items);
        }
        let heavy = self.top_k.top_k_guaranteed(8);
        if heavy.is_empty() {
            ("mostly_unique", Vec::new())
        } else {
            ("heavy_hitters", heavy)
        }
    }

    fn outlier_categories(&self) -> Vec<(String, u64, f64)> {
        let Some(ref map) = self.category_counts else {
            return Vec::new();
        };
        if map.len() < 10 || map.len() > MAX_EXACT_CATEGORY_MAP {
            return Vec::new();
        }
        let n = map.len() as f64;
        let mean = (map.values().sum::<u64>() as f64) / n;
        if mean < 5.0 {
            return Vec::new();
        }
        let var = map
            .values()
            .map(|&c| {
                let d = (c as f64) - mean;
                d * d
            })
            .sum::<f64>()
            / n;
        let std = var.sqrt();
        if std <= 0.0 {
            return Vec::new();
        }
        let mut out = Vec::new();
        for (k, &c) in map {
            let z = ((c as f64) - mean) / std;
            if z > 3.0 {
                out.push((String::from_utf8_lossy(k).into_owned(), c, round_to(z, 2)));
            }
        }
        out.sort_by(|a, b| {
            b.2.partial_cmp(&a.2)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.1.cmp(&a.1))
        });
        out.truncate(5);
        out
    }
}

struct PreviewRow {
    row_number: u64,
    values: Vec<String>,
    embedded_delim_indices: Vec<usize>,
    multiline_indices: Vec<usize>,
    formula_risk_indices: Vec<usize>,
}

struct MalformedRow {
    row_number: u64,
    reason: &'static str,
    expected_cols: usize,
    actual_cols: usize,
    snippet: String,
}

struct Finding {
    severity: &'static str,
    code: &'static str,
    title: String,
    detail: String,
    column: Option<String>,
}

fn severity_rank(s: &str) -> u8 {
    match s {
        "CRITICAL" => 0,
        "WARN" => 1,
        _ => 2,
    }
}

struct GenericProfiler {
    headers: Vec<String>,
    cols: Vec<ColumnAccumulator>,
    delimiter: u8,
    prefer_eu_comma: bool,

    email_col_idx: Option<usize>,
    url_col_idx: Option<usize>,
    email_url_pairs: u64,
    email_url_matches: u64,

    row_count: u64,
    quoted_field_count: u64,
    embedded_delimiter_fields: u64,
    multiline_fields: u64,
    malformed_row_count: u64,
    malformed_rows_truncated: bool,
    formula_risk_cells: u64,
    max_row_bytes: usize,

    preview_rows: Vec<PreviewRow>,
    malformed_rows: Vec<MalformedRow>,
}

impl GenericProfiler {
    fn new(headers: Vec<String>, original_headers: Vec<String>, delimiter: u8) -> Self {
        let cols = headers
            .iter()
            .enumerate()
            .map(|(idx, name)| {
                let orig = original_headers.get(idx).cloned().unwrap_or_else(|| name.clone());
                ColumnAccumulator::new(idx, name.clone(), orig)
            })
            .collect();
        Self {
            headers,
            cols,
            delimiter,
            prefer_eu_comma: delimiter == b';',
            email_col_idx: None,
            url_col_idx: None,
            email_url_pairs: 0,
            email_url_matches: 0,
            row_count: 0,
            quoted_field_count: 0,
            embedded_delimiter_fields: 0,
            multiline_fields: 0,
            malformed_row_count: 0,
            malformed_rows_truncated: false,
            formula_risk_cells: 0,
            max_row_bytes: 0,
            preview_rows: Vec::with_capacity(PREVIEW_ROW_LIMIT),
            malformed_rows: Vec::new(),
        }
    }

    fn record_malformed(&mut self, row_number: u64, reason: &'static str, actual: usize, rec: &ByteRecord) {
        self.malformed_row_count += 1;
        if self.malformed_rows.len() >= MALFORMED_ROW_LIMIT {
            self.malformed_rows_truncated = true;
            return;
        }
        let sep = if self.delimiter == b'\t' {
            " \\t ".to_string()
        } else {
            format!(" {} ", self.delimiter as char)
        };
        let snippet_raw: String = rec
            .iter()
            .take(6)
            .map(|f| String::from_utf8_lossy(f).into_owned())
            .collect::<Vec<_>>()
            .join(&sep);
        self.malformed_rows.push(MalformedRow {
            row_number,
            reason,
            expected_cols: self.cols.len(),
            actual_cols: actual,
            snippet: truncate_utf8_chars(&snippet_raw, 180),
        });
    }

    fn ingest_batch(&mut self, batch: &[ByteRecord]) {
        let expected = self.cols.len();
        let delim = self.delimiter;
        let eu = self.prefer_eu_comma;

        for rec in batch {
            self.row_count += 1;
            let row_number = self.row_count;
            let actual = rec.len();
            if actual < expected {
                self.record_malformed(row_number, "too_few_columns", actual, rec);
            } else if actual > expected {
                self.record_malformed(row_number, "too_many_columns", actual, rec);
            }

            let capture_preview = self.preview_rows.len() < PREVIEW_ROW_LIMIT;
            let mut preview_vals = if capture_preview {
                Vec::with_capacity(expected)
            } else {
                Vec::new()
            };
            let mut emb_idx = Vec::new();
            let mut multi_idx = Vec::new();
            let mut risk_idx = Vec::new();
            let mut row_bytes = 0_usize;

            for c in 0..expected {
                let raw = rec.get(c).unwrap_or(b"");
                row_bytes += raw.len();
                let (has_delim, has_nl, risk) = self.cols[c].add_cell(raw, delim, eu);
                if has_delim {
                    self.embedded_delimiter_fields += 1;
                    self.quoted_field_count += 1;
                    if capture_preview {
                        emb_idx.push(c);
                    }
                } else if has_nl || raw.contains(&b'"') {
                    self.quoted_field_count += 1;
                }
                if has_nl {
                    self.multiline_fields += 1;
                    if capture_preview {
                        multi_idx.push(c);
                    }
                }
                if risk {
                    self.formula_risk_cells += 1;
                    if capture_preview {
                        risk_idx.push(c);
                    }
                }
                if capture_preview {
                    preview_vals.push(truncate_utf8_chars(&String::from_utf8_lossy(raw), 240));
                }
                if self.email_col_idx.is_none() {
                    let tr = trim_ascii(raw);
                    if tr.contains(&b'@') && is_email(tr) {
                        self.email_col_idx = Some(c);
                    }
                }
                if self.url_col_idx.is_none() {
                    let tr = trim_ascii(raw);
                    if tr.len() >= 10 && is_url(tr) {
                        self.url_col_idx = Some(c);
                    }
                }
            }
            if let (Some(ec), Some(uc)) = (self.email_col_idx, self.url_col_idx) {
                if ec < actual && uc < actual {
                    let em = trim_ascii(&rec[ec]);
                    let url = trim_ascii(&rec[uc]);
                    if !em.is_empty() && !url.is_empty() {
                        if let Some(dom) = extract_email_domain_bytes(em) {
                            self.email_url_pairs += 1;
                            let (_, bare_host, _) = parse_url_parts_bytes(url);
                            if dom == bare_host {
                                self.email_url_matches += 1;
                            }
                        }
                    }
                }
            }
            if row_bytes > self.max_row_bytes {
                self.max_row_bytes = row_bytes;
            }
            if capture_preview {
                self.preview_rows.push(PreviewRow {
                    row_number,
                    values: preview_vals,
                    embedded_delim_indices: emb_idx,
                    multiline_indices: multi_idx,
                    formula_risk_indices: risk_idx,
                });
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build_complete_event_json(
        &self,
        dialect: &DialectInfo,
        file_name: &str,
        file_bytes: u64,
        decompressed_bytes: u64,
        detect_ms: f64,
        parse_ms: f64,
        profile_ms: f64,
        pipeline_started: Instant,
    ) -> String {
        let rules_started = Instant::now();

        let total_cells = self.row_count * (self.cols.len() as u64);
        let null_cells: u64 = self.cols.iter().map(|c| c.nulls).sum();
        let ws_cells: u64 = self.cols.iter().map(|c| c.whitespace_padded).sum();
        let completeness_pct = if total_cells > 0 {
            round_to(((total_cells - null_cells) as f64) / (total_cells as f64) * 100.0, 2)
        } else {
            100.0
        };

        let mut col_types: Vec<(&'static str, f64)> = Vec::with_capacity(self.cols.len());
        let mut pk_cols: Vec<&str> = Vec::new();
        let mut constant_cols: Vec<&str> = Vec::new();
        let mut high_null_cols: Vec<String> = Vec::new();
        let mut formula_cols: Vec<&str> = Vec::new();
        let mut mixed_type_count = 0_usize;
        let mut findings: Vec<Finding> = Vec::new();

        for acc in &self.cols {
            let (inferred, conf) = acc.resolve_type(self.row_count);
            col_types.push((inferred, conf));

            let distinct = acc.cardinality.estimate();
            let null_pct = if self.row_count > 0 {
                round_to((acc.nulls as f64) / (self.row_count as f64) * 100.0, 2)
            } else {
                0.0
            };
            let uniqueness_pct = if acc.non_null > 0 {
                round_to((distinct as f64) / (acc.non_null as f64) * 100.0, 2)
            } else {
                0.0
            };

            if null_pct >= 20.0 {
                high_null_cols.push(format!("{} ({}%)", acc.name, null_pct));
            }
            if acc.formula_risk > 0 {
                formula_cols.push(&acc.name);
            }
            if acc.non_null > 1 && distinct == 1 {
                constant_cols.push(&acc.name);
            }
            let is_pk = acc.is_pk_candidate(inferred, distinct, uniqueness_pct, self.row_count);
            if is_pk {
                pk_cols.push(&acc.name);
            }

            if acc.non_null >= 10
                && matches!(
                    inferred,
                    "integer" | "decimal" | "currency" | "date" | "email" | "url"
                )
                && conf < 0.99
            {
                mixed_type_count += 1;
                findings.push(Finding {
                    severity: "WARN",
                    code: "MIXED_COLUMN_TYPES",
                    title: format!("{} mixes formats", acc.name),
                    detail: format!(
                        "{}% of {} populated rows look like {inferred} values.",
                        round_to(conf * 100.0, 1),
                        fmt_u64_commas(acc.non_null)
                    ),
                    column: Some(acc.name.clone()),
                });
            }

            let looks_key = inferred == "email" || has_key_id_token(&acc.name);
            if looks_key
                && acc.non_null >= 10
                && acc.cardinality.mode() == "exact"
                && distinct < acc.non_null
            {
                let dups = acc.non_null - distinct;
                let blank_note = if acc.nulls > 0 {
                    format!(
                        " and {} blank {}",
                        fmt_u64_commas(acc.nulls),
                        plural(acc.nulls, "row", "rows")
                    )
                } else {
                    String::new()
                };
                findings.push(Finding {
                    severity: if dups >= 100 { "CRITICAL" } else { "WARN" },
                    code: "UNSAFE_KEY_DUPLICATES",
                    title: format!(
                        "{} has {} duplicate {}",
                        acc.name,
                        fmt_u64_commas(dups),
                        plural(dups, "value", "values")
                    ),
                    detail: format!(
                        "{} unique values across {} filled rows{blank_note}. Deduplicate before using it as a join key.",
                        fmt_u64_commas(distinct),
                        fmt_u64_commas(acc.non_null)
                    ),
                    column: Some(acc.name.clone()),
                });
            } else if looks_key
                && inferred == "email"
                && acc.cardinality.mode() == "hll"
                && acc.non_null >= 1000
            {
                findings.push(Finding {
                    severity: "INFO",
                    code: "KEY_CARDINALITY_ESTIMATED",
                    title: format!("{} uniqueness is estimated, not exact", acc.name),
                    detail: format!(
                        "Estimated {} unique values out of {} rows (~0.8% HLL margin). Run an exact GROUP BY before treating email as unique.",
                        fmt_u64_commas(distinct),
                        fmt_u64_commas(acc.non_null)
                    ),
                    column: Some(acc.name.clone()),
                });
            }

            if matches!(inferred, "categorical" | "text") {
                let outliers = acc.outlier_categories();
                if !outliers.is_empty() {
                    let shown: Vec<_> = outliers.iter().take(3).collect();
                    let top_txt = shown
                        .iter()
                        .map(|(v, c, z)| format!("{v} ({}, +{z}σ)", fmt_u64_commas(*c)))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let verb = if shown.len() == 1 { "sits" } else { "sit" };
                    findings.push(Finding {
                        severity: "WARN",
                        code: "CATEGORICAL_SKEW_OUTLIERS",
                        title: format!("{} has unusually frequent categories", acc.name),
                        detail: format!(
                            "{top_txt} {verb} well above the column average. Check for collapsed labels or sampling bias."
                        ),
                        column: Some(acc.name.clone()),
                    });
                }
            }

            if acc.has_date && !acc.by_year.is_empty() {
                let cohorts: Vec<(&String, u64, u64, f64, [u8; 10])> = acc
                    .by_year
                    .iter()
                    .map(|(y, sp)| {
                        let days = days_in_range_inclusive(&sp.min_date, &sp.max_date);
                        let rate = (sp.count as f64) / (days as f64);
                        (y, sp.count, days, rate, sp.max_date)
                    })
                    .collect();
                let last_year = cohorts.last().map(|c| c.0.as_str());
                let full: Vec<_> = cohorts.iter().filter(|c| c.2 >= 300 && c.1 >= 10).collect();
                if !full.is_empty() {
                    let avg_cnt = full.iter().map(|c| c.1 as f64).sum::<f64>() / (full.len() as f64);
                    let avg_rate = full.iter().map(|c| c.3).sum::<f64>() / (full.len() as f64);
                    if avg_cnt > 0.0 && avg_rate > 0.0 {
                        for (yr, cnt, days, rate, max_d) in &cohorts {
                            if *days >= 300 || (*cnt as f64) >= 0.8 * avg_cnt {
                                continue;
                            }
                            let pace_matches = (rate - avg_rate).abs() / avg_rate <= 0.15;
                            if pace_matches || Some(yr.as_str()) == last_year {
                                let drop_pct = round_to((1.0 - (*cnt as f64) / avg_cnt) * 100.0, 1);
                                let max_s = String::from_utf8_lossy(max_d);
                                let detail = if pace_matches {
                                    format!(
                                        "{} rows look {drop_pct}% lower than the {} full-year average only because data stops on {max_s} ({} days). Daily pace ({}/day) matches prior years ({}/day).",
                                        fmt_u64_commas(*cnt),
                                        fmt_f64_commas(avg_cnt, 1),
                                        fmt_u64_commas(*days),
                                        fmt_f64_commas(*rate, 2),
                                        fmt_f64_commas(avg_rate, 2)
                                    )
                                } else {
                                    format!(
                                        "{} rows cover {} days ending {max_s}, versus a {} full-year average. Compare daily rates ({}/day vs {}/day) rather than raw totals.",
                                        fmt_u64_commas(*cnt),
                                        fmt_u64_commas(*days),
                                        fmt_f64_commas(avg_cnt, 1),
                                        fmt_f64_commas(*rate, 2),
                                        fmt_f64_commas(avg_rate, 2)
                                    )
                                };
                                findings.push(Finding {
                                    severity: "WARN",
                                    code: "RIGHT_CENSORED_PERIOD",
                                    title: format!("{yr} looks like a partial year"),
                                    detail,
                                    column: Some(acc.name.clone()),
                                });
                            }
                        }
                    }
                }
            }

            if acc.numeric.count >= 5
                && matches!(inferred, "integer" | "decimal" | "currency")
                && acc.numeric.negatives >= 1
                && (acc.numeric.negatives as f64) / (acc.numeric.count as f64) <= 0.1
            {
                let n = acc.numeric.negatives;
                findings.push(Finding {
                    severity: "INFO",
                    code: "NEGATIVE_VALUES_PRESENT",
                    title: format!(
                        "{} includes {} negative {}",
                        acc.name,
                        fmt_u64_commas(n),
                        plural(n, "value", "values")
                    ),
                    detail: format!(
                        "Minimum is {} while most values are positive. Confirm whether this represents a refund, adjustment, or data entry error.",
                        fmt_f64_commas(acc.numeric.min, 2)
                    ),
                    column: Some(acc.name.clone()),
                });
            }
        }

        if let (Some(ec), Some(uc)) = (self.email_col_idx, self.url_col_idx) {
            if col_types.get(ec).is_some_and(|t| t.0 == "email")
                && col_types.get(uc).is_some_and(|t| t.0 == "url")
                && self.email_url_pairs >= 100
                && (self.email_url_matches as f64) / (self.email_url_pairs as f64) < 0.01
            {
                let pct = round_to(
                    (self.email_url_matches as f64) / (self.email_url_pairs as f64) * 100.0,
                    3,
                );
                findings.push(Finding {
                    severity: "INFO",
                    code: "INDEPENDENT_DOMAIN_COLUMNS",
                    title: format!(
                        "{} and {} domains rarely match",
                        self.cols[ec].name, self.cols[uc].name
                    ),
                    detail: format!(
                        "Only {} of {} rows ({pct}%) share the same domain. That pattern is common in generated test data or personal-email lists.",
                        fmt_u64_commas(self.email_url_matches),
                        fmt_u64_commas(self.email_url_pairs)
                    ),
                    column: Some(self.cols[ec].name.clone()),
                });
            }
        }

        if self.malformed_row_count > 0 {
            let n = self.malformed_row_count;
            let sev = if n >= (self.row_count / 100).max(5) {
                "CRITICAL"
            } else {
                "WARN"
            };
            findings.push(Finding {
                severity: sev,
                code: "MALFORMED_ROWS",
                title: format!(
                    "{} ragged or malformed {} recovered",
                    fmt_u64_commas(n),
                    plural(n, "row", "rows")
                ),
                detail: "Rows with missing columns, extra columns, or bad quotes were padded or trimmed so the rest of the file still loaded. Open Preview to inspect them.".to_string(),
                column: None,
            });
        }
        if self.formula_risk_cells > 0 {
            let n = self.formula_risk_cells;
            findings.push(Finding {
                severity: "WARN",
                code: "CSV_FORMULA_INJECTION_RISK",
                title: format!(
                    "{} spreadsheet formula {} found",
                    fmt_u64_commas(n),
                    plural(n, "trigger", "triggers")
                ),
                detail: format!(
                    "Values starting with =, +, -, or @ can run formulas if opened in Excel or Sheets. Found in {}.",
                    formula_cols.iter().take(4).copied().collect::<Vec<_>>().join(", ")
                ),
                column: formula_cols.first().map(|s| (*s).to_string()),
            });
        }
        if dialect.blank_headers > 0 || dialect.duplicate_headers > 0 {
            let mut parts = Vec::new();
            if dialect.blank_headers > 0 {
                parts.push(format!(
                    "{} blank {}",
                    dialect.blank_headers,
                    plural(dialect.blank_headers as u64, "header", "headers")
                ));
            }
            if dialect.duplicate_headers > 0 {
                parts.push(format!(
                    "{} duplicate {}",
                    dialect.duplicate_headers,
                    plural(dialect.duplicate_headers as u64, "header", "headers")
                ));
            }
            findings.push(Finding {
                severity: "WARN",
                code: "DUPLICATE_OR_BLANK_HEADERS",
                title: "Header names were cleaned up".to_string(),
                detail: format!(
                    "Renamed {} so every column has a unique label.",
                    parts.join(" and ")
                ),
                column: None,
            });
        }
        if self.embedded_delimiter_fields > 0 {
            let n = self.embedded_delimiter_fields;
            let pct = if self.row_count > 0 {
                round_to((n as f64) / (self.row_count as f64) * 100.0, 1)
            } else {
                0.0
            };
            let d_disp = if self.delimiter == b'\t' {
                "tabs".to_string()
            } else {
                format!("'{}'", self.delimiter as char)
            };
            findings.push(Finding {
                severity: "WARN",
                code: "QUOTED_DELIMITERS_PRESENT",
                title: format!("{} values contain quoted {d_disp}", fmt_u64_commas(n)),
                detail: format!(
                    "About {pct}% relative to row count. Basic string splitting breaks these rows, so use a proper quoted CSV reader downstream."
                ),
                column: None,
            });
        }
        if self.multiline_fields > 0 {
            let n = self.multiline_fields;
            findings.push(Finding {
                severity: "WARN",
                code: "MULTILINE_QUOTED_FIELDS",
                title: format!(
                    "{} multiline quoted {} kept intact",
                    fmt_u64_commas(n),
                    plural(n, "value", "values")
                ),
                detail: format!(
                    "Line-by-line reading would split {} across multiple rows.",
                    if n == 1 { "this cell" } else { "these cells" }
                ),
                column: None,
            });
        }
        if dialect.bom != "none" {
            findings.push(Finding {
                severity: "INFO",
                code: "BOM_STRIPPED",
                title: format!("Stripped {} byte order mark", dialect.bom.to_uppercase()),
                detail: "Removed the invisible file prefix so the first column header stays clean.".to_string(),
                column: None,
            });
        }
        if ws_cells > 0 {
            let ws_cols: Vec<&str> = self
                .cols
                .iter()
                .filter(|c| c.whitespace_padded > 0)
                .map(|c| c.name.as_str())
                .take(4)
                .collect();
            findings.push(Finding {
                severity: "INFO",
                code: "WHITESPACE_PADDED_CELLS",
                title: format!(
                    "{} {} had extra leading or trailing spaces",
                    fmt_u64_commas(ws_cells),
                    plural(ws_cells, "cell", "cells")
                ),
                detail: format!(
                    "Trim values in {} before matching or grouping.",
                    ws_cols.join(", ")
                ),
                column: ws_cols.first().map(|s| (*s).to_string()),
            });
        }
        if null_cells == 0 && self.row_count > 0 {
            findings.push(Finding {
                severity: "INFO",
                code: "COMPLETENESS_CLEAN",
                title: "No missing values".to_string(),
                detail: format!(
                    "All {} columns are filled across {} {}.",
                    fmt_u64_commas(self.cols.len() as u64),
                    fmt_u64_commas(self.row_count),
                    plural(self.row_count, "row", "rows")
                ),
                column: None,
            });
        } else if !high_null_cols.is_empty() {
            let n = high_null_cols.len() as u64;
            findings.push(Finding {
                severity: "WARN",
                code: "HIGH_NULL_COLUMNS",
                title: format!(
                    "{} sparse {} (20%+ empty)",
                    fmt_u64_commas(n),
                    plural(n, "column", "columns")
                ),
                detail: format!(
                    "Check {} before relying on them in filters or joins.",
                    high_null_cols.iter().take(4).cloned().collect::<Vec<_>>().join(", ")
                ),
                column: None,
            });
        }
        if !pk_cols.is_empty() {
            let all_exact = self
                .cols
                .iter()
                .filter(|c| pk_cols.contains(&c.name.as_str()))
                .all(|c| c.cardinality.mode() == "exact");
            findings.push(Finding {
                severity: "INFO",
                code: "PRIMARY_KEY_CANDIDATES",
                title: format!(
                    "Unique key {}: {}",
                    plural(pk_cols.len() as u64, "candidate", "candidates"),
                    pk_cols.iter().take(3).copied().collect::<Vec<_>>().join(", ")
                ),
                detail: if all_exact {
                    format!(
                        "No blanks and 100% unique across all {} rows.",
                        fmt_u64_commas(self.row_count)
                    )
                } else {
                    "No blanks and near-100% unique (estimated via HLL). Confirm with exact SQL before adding a unique constraint.".to_string()
                },
                column: Some(pk_cols[0].to_string()),
            });
        }
        if !constant_cols.is_empty() {
            let n = constant_cols.len() as u64;
            findings.push(Finding {
                severity: "INFO",
                code: "CONSTANT_COLUMN",
                title: format!("{} constant {}", fmt_u64_commas(n), plural(n, "column", "columns")),
                detail: format!(
                    "{} {} the exact same value on every populated row.",
                    constant_cols.iter().take(4).copied().collect::<Vec<_>>().join(", "),
                    if n == 1 { "holds" } else { "hold" }
                ),
                column: Some(constant_cols[0].to_string()),
            });
        }
        findings.sort_by_key(|f| severity_rank(f.severity));

        let q_comp = if total_cells > 0 {
            round_to(completeness_pct, 1)
        } else {
            100.0
        };
        let q_row = if self.row_count > 0 {
            round_to(
                (100.0 - (self.malformed_row_count as f64) / (self.row_count as f64) * 500.0)
                    .max(0.0),
                1,
            )
        } else {
            100.0
        };
        let q_hdr = round_to(
            (100.0 - ((dialect.blank_headers + dialect.duplicate_headers) as f64) * 15.0).max(0.0),
            1,
        );
        let q_type = if !self.cols.is_empty() {
            round_to(
                (100.0 - (mixed_type_count as f64) / (self.cols.len() as f64) * 40.0).max(0.0),
                1,
            )
        } else {
            100.0
        };
        let q_form = if self.formula_risk_cells == 0 {
            100.0
        } else {
            round_to((100.0 - (self.formula_risk_cells as f64 * 10.0).min(60.0)).max(0.0), 1)
        };
        let q_overall = round_to(
            q_comp * 0.3 + q_row * 0.3 + q_hdr * 0.1 + q_type * 0.15 + q_form * 0.15,
            1,
        );

        let rules_ms = round_to(rules_started.elapsed().as_secs_f64() * 1000.0, 2);
        let insight_ms = round_to(profile_ms + rules_ms, 2);
        let total_ms = round_to(pipeline_started.elapsed().as_secs_f64() * 1000.0, 2);
        let rows_per_sec_parse = if parse_ms > 0.0 {
            ((self.row_count as f64) / parse_ms * 1000.0).round() as u64
        } else {
            0
        };
        let rows_per_sec_total = if total_ms > 0.0 {
            ((self.row_count as f64) / total_ms * 1000.0).round() as u64
        } else {
            0
        };
        let eff_bytes = decompressed_bytes.max(file_bytes);
        let mb_per_sec_total = if total_ms > 0.0 {
            round_to((eff_bytes as f64) / 1_048_576.0 / (total_ms / 1000.0), 2)
        } else {
            0.0
        };

        // Serialize complete NDJSON event
        let mut out = String::with_capacity(16 * 1024);
        out.push_str("{\"type\":\"complete\",\"report\":{\"generatedAt\":");
        push_json_str(&mut out, &rfc3339_utc_now());
        out.push_str(",\"dialect\":");
        dialect.write_json(&mut out);

        out.push_str(",\"summary\":{\"fileName\":");
        push_json_str(&mut out, file_name);
        let _ = write!(
            out,
            ",\"fileBytes\":{file_bytes},\"bytesRead\":{file_bytes},\"decompressedBytes\":{decompressed_bytes},\"rowCount\":{},\"columnCount\":{},\"totalCells\":{total_cells},\"nullCells\":{null_cells},\"completenessPct\":{completeness_pct},\"quotedFieldCount\":{},\"embeddedDelimiterFields\":{},\"multilineFields\":{},\"malformedRowCount\":{},\"malformedRowsTruncated\":{},\"formulaRiskCells\":{},\"whitespacePaddedCells\":{ws_cells},\"maxRowBytes\":{}}}",
            self.row_count,
            self.cols.len(),
            self.quoted_field_count,
            self.embedded_delimiter_fields,
            self.multiline_fields,
            self.malformed_row_count,
            self.malformed_rows_truncated,
            self.formula_risk_cells,
            self.max_row_bytes
        );

        let _ = write!(
            out,
            ",\"timings\":{{\"detectMs\":{detect_ms},\"parseMs\":{parse_ms},\"profileMs\":{profile_ms},\"rulesMs\":{rules_ms},\"insightMs\":{insight_ms},\"totalMs\":{total_ms},\"rowsPerSecParse\":{rows_per_sec_parse},\"rowsPerSecTotal\":{rows_per_sec_total},\"mbPerSecTotal\":{mb_per_sec_total}}}"
        );
        let _ = write!(
            out,
            ",\"quality\":{{\"overall\":{q_overall},\"completeness\":{q_comp},\"rowIntegrity\":{q_row},\"headerHygiene\":{q_hdr},\"typeConsistency\":{q_type},\"formulaSafety\":{q_form}}}"
        );

        // Findings
        out.push_str(",\"findings\":[");
        for (i, f) in findings.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"severity\":");
            push_json_str(&mut out, f.severity);
            out.push_str(",\"code\":");
            push_json_str(&mut out, f.code);
            out.push_str(",\"title\":");
            push_json_str(&mut out, &f.title);
            out.push_str(",\"detail\":");
            push_json_str(&mut out, &f.detail);
            if let Some(ref col) = f.column {
                out.push_str(",\"column\":");
                push_json_str(&mut out, col);
            }
            out.push('}');
        }
        out.push(']');

        // Columns
        out.push_str(",\"columns\":[");
        for (i, acc) in self.cols.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let (inferred, conf) = col_types[i];
            let distinct = acc.cardinality.estimate();
            let null_pct = if self.row_count > 0 {
                round_to((acc.nulls as f64) / (self.row_count as f64) * 100.0, 2)
            } else {
                0.0
            };
            let uniq_pct = if acc.non_null > 0 {
                round_to((distinct as f64) / (acc.non_null as f64) * 100.0, 2)
            } else {
                0.0
            };
            let avg_len = if acc.non_null > 0 {
                round_to((acc.sum_len as f64) / (acc.non_null as f64), 1)
            } else {
                0.0
            };
            let is_constant = acc.non_null > 1 && distinct == 1;
            let is_pk = acc.is_pk_candidate(inferred, distinct, uniq_pct, self.row_count);

            let _ = write!(out, "{{\"index\":{},\"name\":", acc.index);
            push_json_str(&mut out, &acc.name);
            out.push_str(",\"originalName\":");
            push_json_str(&mut out, &acc.original_name);
            out.push_str(",\"inferredType\":");
            push_json_str(&mut out, inferred);
            let _ = write!(out, ",\"typeConfidence\":{conf},\"typeBreakdown\":{{");
            let mut wrote_tb = false;
            for (k, v) in [
                ("integer", acc.c_int),
                ("decimal", acc.c_dec),
                ("currency", acc.c_curr),
                ("boolean", acc.c_bool),
                ("date", acc.c_date),
                ("datetime", acc.c_datetime),
                ("email", acc.c_email),
                ("url", acc.c_url),
                ("phone", acc.c_phone),
            ] {
                if v > 0 {
                    if wrote_tb {
                        out.push(',');
                    }
                    let _ = write!(out, "\"{k}\":{v}");
                    wrote_tb = true;
                }
            }
            let _ = write!(
                out,
                "}},\"nonNullCount\":{},\"nullCount\":{},\"nullPct\":{null_pct},\"distinctCount\":{distinct},\"distinctMode\":",
                acc.non_null, acc.nulls
            );
            push_json_str(&mut out, acc.cardinality.mode());
            let _ = write!(
                out,
                ",\"uniquenessPct\":{uniq_pct},\"minLength\":{},\"maxLength\":{},\"avgLength\":{avg_len},\"whitespacePaddedCount\":{},\"embeddedDelimiterCount\":{},\"multilineCount\":{},\"formulaRiskCount\":{}",
                if acc.non_null > 0 { acc.min_len } else { 0 },
                if acc.non_null > 0 { acc.max_len } else { 0 },
                acc.whitespace_padded,
                acc.embedded_delim,
                acc.multiline,
                acc.formula_risk
            );

            // numeric
            if acc.numeric.count > 0 && matches!(inferred, "integer" | "decimal" | "currency") {
                out.push_str(",\"numeric\":{\"count\":");
                let _ = write!(out, "{},\"min\":", acc.numeric.count);
                push_num(&mut out, acc.numeric.min, 4);
                out.push_str(",\"max\":");
                push_num(&mut out, acc.numeric.max, 4);
                out.push_str(",\"mean\":");
                push_num(&mut out, acc.numeric.mean, 4);
                out.push_str(",\"stddev\":");
                push_num(&mut out, acc.numeric.stddev(), 4);
                out.push_str(",\"sum\":");
                push_num(&mut out, acc.numeric.sum, 4);
                let _ = write!(
                    out,
                    ",\"zeros\":{},\"negatives\":{}}}",
                    acc.numeric.zeros, acc.numeric.negatives
                );
            } else {
                out.push_str(",\"numeric\":null");
            }

            // dates
            if acc.has_date && !acc.by_year.is_empty() {
                let expected_days = days_in_range_inclusive(&acc.min_date, &acc.max_date);
                let present = acc.distinct_dates.len() as u64;
                let missing = if acc.calendar_capped {
                    0
                } else {
                    expected_days.saturating_sub(present)
                };
                out.push_str(",\"dates\":{\"count\":");
                let _ = write!(out, "{},\"minDate\":", acc.c_date + acc.c_datetime);
                push_json_str(&mut out, &String::from_utf8_lossy(&acc.min_date));
                out.push_str(",\"maxDate\":");
                push_json_str(&mut out, &String::from_utf8_lossy(&acc.max_date));
                let _ = write!(
                    out,
                    ",\"expectedCalendarDays\":{expected_days},\"presentCalendarDays\":{present},\"missingCalendarDays\":{missing},\"calendarCapped\":{},\"yearlyCohorts\":[",
                    acc.calendar_capped
                );
                for (yi, (yr, sp)) in acc.by_year.iter().enumerate() {
                    if yi > 0 {
                        out.push(',');
                    }
                    let ad = days_in_range_inclusive(&sp.min_date, &sp.max_date);
                    let rpd = round_to((sp.count as f64) / (ad as f64), 2);
                    out.push_str("{\"year\":");
                    push_json_str(&mut out, yr);
                    let _ = write!(out, ",\"count\":{},\"minDate\":", sp.count);
                    push_json_str(&mut out, &String::from_utf8_lossy(&sp.min_date));
                    out.push_str(",\"maxDate\":");
                    push_json_str(&mut out, &String::from_utf8_lossy(&sp.max_date));
                    let _ = write!(out, ",\"activeDays\":{ad},\"rowsPerDay\":{rpd}}}");
                }
                out.push_str("]}");
            } else {
                out.push_str(",\"dates\":null");
            }

            // urlStats
            if inferred == "url" && acc.c_url > 0 {
                let mut tlds: Vec<(&String, &u64)> = acc.tld_counts.iter().collect();
                tlds.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
                tlds.truncate(5);
                let _ = write!(
                    out,
                    ",\"urlStats\":{{\"httpsCount\":{},\"httpCount\":{},\"otherCount\":{},\"topTlds\":[",
                    acc.https_count, acc.http_count, acc.other_scheme_count
                );
                for (ti, (tld, &cnt)) in tlds.iter().enumerate() {
                    if ti > 0 {
                        out.push(',');
                    }
                    let share = round_to((cnt as f64) / (acc.c_url as f64) * 100.0, 1);
                    out.push_str("{\"tld\":");
                    push_json_str(&mut out, tld);
                    let _ = write!(out, ",\"count\":{cnt},\"sharePct\":{share}}}");
                }
                out.push_str("]}");
            } else {
                out.push_str(",\"urlStats\":null");
            }

            // phoneStats
            if inferred == "phone" && acc.c_phone > 0 {
                let ext_pct = round_to((acc.phone_ext_count as f64) / (acc.c_phone as f64) * 100.0, 1);
                let _ = write!(
                    out,
                    ",\"phoneStats\":{{\"withExtensionCount\":{},\"extensionPct\":{ext_pct}}}",
                    acc.phone_ext_count
                );
            } else {
                out.push_str(",\"phoneStats\":null");
            }

            // topValuesMode & topValues
            let (tv_mode, tv_items) = acc.top_values();
            out.push_str(",\"topValuesMode\":");
            push_json_str(&mut out, tv_mode);
            out.push_str(",\"topValues\":[");
            for (ti, (val, cnt)) in tv_items.into_iter().enumerate() {
                if ti > 0 {
                    out.push(',');
                }
                let share = if acc.non_null > 0 {
                    round_to((cnt as f64) / (acc.non_null as f64) * 100.0, 2)
                } else {
                    0.0
                };
                out.push_str("{\"value\":");
                push_json_str(&mut out, &truncate_utf8_chars(&val, 80));
                let _ = write!(out, ",\"count\":{cnt},\"sharePct\":{share}}}");
            }
            out.push(']');

            // sampleValues
            out.push_str(",\"sampleValues\":[");
            for (si, s) in acc.samples.iter().enumerate() {
                if si > 0 {
                    out.push(',');
                }
                push_json_str(&mut out, s);
            }
            out.push(']');

            // outlierCategories
            out.push_str(",\"outlierCategories\":[");
            if matches!(inferred, "categorical" | "text") {
                for (oi, (val, cnt, z)) in acc.outlier_categories().into_iter().enumerate() {
                    if oi > 0 {
                        out.push(',');
                    }
                    out.push_str("{\"value\":");
                    push_json_str(&mut out, &val);
                    let _ = write!(out, ",\"count\":{cnt},\"zScore\":{z}}}");
                }
            }
            let _ = write!(
                out,
                "],\"isConstant\":{is_constant},\"isPrimaryKeyCandidate\":{is_pk}}}"
            );
        }
        out.push(']');

        // headers
        out.push_str(",\"headers\":[");
        for (i, h) in self.headers.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            push_json_str(&mut out, h);
        }
        out.push(']');

        // previewRows
        out.push_str(",\"previewRows\":[");
        for (i, p) in self.preview_rows.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let _ = write!(out, "{{\"rowNumber\":{},\"values\":[", p.row_number);
            for (vi, v) in p.values.iter().enumerate() {
                if vi > 0 {
                    out.push(',');
                }
                push_json_str(&mut out, v);
            }
            out.push_str("],\"embeddedDelimiterIndices\":[");
            for (ii, idx) in p.embedded_delim_indices.iter().enumerate() {
                if ii > 0 {
                    out.push(',');
                }
                let _ = write!(out, "{idx}");
            }
            out.push_str("],\"multilineIndices\":[");
            for (ii, idx) in p.multiline_indices.iter().enumerate() {
                if ii > 0 {
                    out.push(',');
                }
                let _ = write!(out, "{idx}");
            }
            out.push_str("],\"formulaRiskIndices\":[");
            for (ii, idx) in p.formula_risk_indices.iter().enumerate() {
                if ii > 0 {
                    out.push(',');
                }
                let _ = write!(out, "{idx}");
            }
            out.push_str("]}");
        }
        out.push(']');

        // malformedRows
        out.push_str(",\"malformedRows\":[");
        for (i, m) in self.malformed_rows.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let _ = write!(out, "{{\"rowNumber\":{},\"reason\":", m.row_number);
            push_json_str(&mut out, m.reason);
            let _ = write!(
                out,
                ",\"expectedColumns\":{},\"actualColumns\":{},\"snippet\":",
                m.expected_cols, m.actual_cols
            );
            push_json_str(&mut out, &m.snippet);
            out.push('}');
        }
        out.push_str("]}}\n");
        out
    }
}

// =========================================================================
// Public streaming entry point
// =========================================================================

fn find_best_zip_entry(archive: &mut ZipArchive<BufReader<File>>, path: &str) -> Result<(usize, String, u64, &'static str), String> {
    let mut best_csv: Option<(usize, String, u64, &'static str)> = None;
    let mut best_txt: Option<(usize, String, u64, &'static str)> = None;

    for i in 0..archive.len() {
        let entry = archive
            .by_index_raw(i)
            .map_err(|e| format!("Failed reading ZIP entry #{i}: {e}"))?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().to_string();
        let lower = name.to_ascii_lowercase();
        if lower.contains("__macosx/") || lower.starts_with('.') {
            continue;
        }
        let method = match entry.compression() {
            CompressionMethod::Stored => "zip_store",
            CompressionMethod::Deflated => "zip_deflate",
            CompressionMethod::Bzip2 => "zip_bzip2",
            other => {
                return Err(format!(
                    "Unsupported ZIP compression method ({other:?}) for entry '{name}'. Supported: Store, Deflate, BZip2."
                ));
            }
        };
        let cand = (i, name, entry.size(), method);
        if lower.ends_with(".csv") {
            if best_csv.as_ref().map_or(true, |b| cand.2 > b.2) {
                best_csv = Some(cand);
            }
        } else if (lower.ends_with(".tsv") || lower.ends_with(".txt"))
            && best_txt.as_ref().map_or(true, |b| cand.2 > b.2)
        {
            best_txt = Some(cand);
        }
    }

    best_csv
        .or(best_txt)
        .ok_or_else(|| format!("No .csv, .tsv, or .txt entry found inside ZIP '{path}'."))
}

#[allow(clippy::too_many_arguments)]
fn inspect_reader<R: Read>(
    mut reader: R,
    opts: &InspectOptions,
    file_bytes: u64,
    decompressed_counter: Arc<AtomicU64>,
    total_decompressed_hint: Option<u64>,
    compressed: &'static str,
    zip_entry_name: Option<String>,
    emit: &mut dyn FnMut(&str) -> io::Result<()>,
) -> Result<(), String> {
    let pipeline_started = Instant::now();
    let mut intake = String::with_capacity(256);
    intake.push_str("{\"type\":\"intake\",\"fileName\":");
    push_json_str(&mut intake, &opts.display_name);
    match opts.display_size.or(Some(file_bytes)) {
        Some(b) => {
            let _ = write!(intake, ",\"totalBytes\":{b}");
        }
        None => intake.push_str(",\"totalBytes\":null"),
    }
    intake.push_str(",\"compressed\":");
    push_json_str(&mut intake, compressed);
    intake.push_str(",\"engine\":\"rust-native\",\"elapsedMs\":");
    push_num(&mut intake, pipeline_started.elapsed().as_secs_f64() * 1000.0, 2);
    intake.push_str("}\n");
    emit(&intake).map_err(|e| format!("Stream write failed: {e}"))?;

    let detect_started = Instant::now();
    let mut sniff_buf = Vec::with_capacity(SNIFF_BYTES);
    let mut temp = [0_u8; 4096];
    while sniff_buf.len() < SNIFF_BYTES {
        let want = (SNIFF_BYTES - sniff_buf.len()).min(4096);
        let n = reader
            .read(&mut temp[..want])
            .map_err(|e| format!("Failed reading stream header: {e}"))?;
        if n == 0 {
            break;
        }
        sniff_buf.extend_from_slice(&temp[..n]);
    }
    if sniff_buf.is_empty() {
        return Err("CSV payload is empty after decompression.".to_string());
    }
    if let Some(msg) = detect_unsupported_binary(&sniff_buf) {
        return Err(msg.to_string());
    }

    let bom_info = detect_bom(&sniff_buf);
    let after_bom = &sniff_buf[bom_info.skip..];

    // Normalize stream into UTF-8 reader (handling optional UTF-16 LE/BE transparently)
    let mut utf8_reader: Box<dyn Read> = if let Some(is_be) = bom_info.utf16_be {
        let chained = Cursor::new(after_bom.to_vec()).chain(reader);
        Box::new(Utf16ToUtf8Reader::new(chained, is_be))
    } else {
        Box::new(Cursor::new(after_bom.to_vec()).chain(reader))
    };

    // For UTF-16 we take a UTF-8 sniff window; for UTF-8 we reuse after_bom directly
    let utf8_sniff = if bom_info.utf16_be.is_some() {
        let mut s = Vec::with_capacity(SNIFF_BYTES);
        let mut t = [0_u8; 4096];
        while s.len() < SNIFF_BYTES {
            let want = (SNIFF_BYTES - s.len()).min(4096);
            let n = utf8_reader
                .read(&mut t[..want])
                .map_err(|e| format!("UTF-16 decoding failed: {e}"))?;
            if n == 0 {
                break;
            }
            s.extend_from_slice(&t[..n]);
        }
        utf8_reader = Box::new(Cursor::new(s.clone()).chain(utf8_reader));
        s
    } else {
        after_bom.to_vec()
    };

    let line_ending = detect_line_ending(&utf8_sniff);
    let (chosen_delim, delim_auto) = match opts.delimiter {
        DelimiterOption::Fixed(d) => (d, false),
        DelimiterOption::Auto => {
            let mut best = b',';
            let mut best_score = -1.0_f64;
            let mut best_cols = 0_usize;
            for cand in [b',', b';', b'\t', b'|'] {
                let (score, cols) = score_delimiter(&utf8_sniff, cand);
                if score > best_score + 1e-9
                    || ((score - best_score).abs() <= 1e-9 && cols > best_cols)
                {
                    best_score = score;
                    best_cols = cols;
                    best = cand;
                }
            }
            (if best_cols < 2 { b',' } else { best }, true)
        }
    };

    let sample_rows = parse_sample_rows(&utf8_sniff, chosen_delim, 20);
    let (has_header, has_header_auto, header_confidence) = match opts.header {
        HeaderOption::Auto => {
            let (hh, conf) = infer_has_header(&sample_rows);
            (hh, true, conf)
        }
        HeaderOption::True => (true, false, 1.0),
        HeaderOption::False => (false, false, 1.0),
    };

    let mut dialect = DialectInfo {
        delimiter: chosen_delim,
        delimiter_auto: delim_auto,
        line_ending,
        has_header,
        has_header_auto,
        header_confidence,
        bom: bom_info.bom,
        encoding: bom_info.encoding,
        compressed,
        zip_entry_name,
        estimated_header_cols: sample_rows.first().map(|r| r.len()).unwrap_or(0),
        blank_headers: 0,
        duplicate_headers: 0,
    };

    let buffered = BufReader::with_capacity(64 * 1024, utf8_reader);
    let mut rdr = ReaderBuilder::new()
        .delimiter(chosen_delim)
        .has_headers(false)
        .flexible(true)
        .quoting(true)
        .from_reader(buffered);

    let mut batch: Vec<ByteRecord> = (0..STREAM_BATCH_ROWS)
        .map(|_| ByteRecord::new())
        .collect();
    let mut batch_len = 0_usize;

    // Read first record to resolve headers cleanly
    if !rdr
        .read_byte_record(&mut batch[0])
        .map_err(|e| format!("Failed reading first CSV row: {e}"))?
    {
        return Err("No CSV rows or headers could be parsed from this file.".to_string());
    }
    let (headers, original_headers, blank_h, dup_h) =
        normalize_headers(&batch[0], dialect.has_header);
    dialect.blank_headers = blank_h;
    dialect.duplicate_headers = dup_h;
    dialect.estimated_header_cols = headers.len();
    let detect_ms = round_to(detect_started.elapsed().as_secs_f64() * 1000.0, 2);

    let mut det = String::with_capacity(512);
    det.push_str("{\"type\":\"detected\",\"dialect\":");
    dialect.write_json(&mut det);
    det.push_str(",\"headers\":[");
    for (i, h) in headers.iter().enumerate() {
        if i > 0 {
            det.push(',');
        }
        push_json_str(&mut det, h);
    }
    let _ = write!(
        det,
        "],\"detectMs\":{detect_ms},\"elapsedMs\":",
    );
    push_num(&mut det, pipeline_started.elapsed().as_secs_f64() * 1000.0, 2);
    det.push_str("}\n");
    emit(&det).map_err(|e| format!("Stream write failed: {e}"))?;

    let mut profiler = GenericProfiler::new(headers, original_headers, chosen_delim);
    if !dialect.has_header {
        batch_len = 1;
    }

    let mut parse_ms = 0.0_f64;
    let mut profile_ms = 0.0_f64;
    let mut last_progress = Instant::now();
    let mut emitted_first = false;
    let interval_ms = opts.progress_interval_ms.max(40);

    loop {
        let t_parse = Instant::now();
        let mut eof = false;
        while batch_len < STREAM_BATCH_ROWS {
            match rdr.read_byte_record(&mut batch[batch_len]) {
                Ok(true) => {
                    if batch[batch_len].len() == 1 && batch[batch_len][0].is_empty() {
                        continue;
                    }
                    batch_len += 1;
                }
                Ok(false) => {
                    eof = true;
                    break;
                }
                Err(e) => {
                    return Err(format!(
                        "CSV parse error near row {}: {e}",
                        profiler.row_count + (batch_len as u64) + 1
                    ));
                }
            }
        }
        parse_ms += t_parse.elapsed().as_secs_f64() * 1000.0;

        if batch_len > 0 {
            let t_prof = Instant::now();
            profiler.ingest_batch(&batch[..batch_len]);
            profile_ms += t_prof.elapsed().as_secs_f64() * 1000.0;
            batch_len = 0;
        }

        if eof {
            break;
        }

        if !emitted_first || last_progress.elapsed().as_millis() >= interval_ms as u128 {
            let decomp = decompressed_counter.load(Ordering::Relaxed);
            let elapsed_ms = pipeline_started.elapsed().as_secs_f64() * 1000.0;
            let pct = total_decompressed_hint.filter(|&t| t > 0).map(|t| {
                round_to(((decomp as f64) / (t as f64) * 100.0).min(99.0), 1)
            });
            let rps = if parse_ms > 0.0 {
                ((profiler.row_count as f64) / parse_ms * 1000.0).round() as u64
            } else {
                0
            };
            let mbps = if elapsed_ms > 0.0 {
                round_to((decomp as f64) / 1_048_576.0 / (elapsed_ms / 1000.0), 2)
            } else {
                0.0
            };
            let shown_total = total_decompressed_hint.unwrap_or(file_bytes);
            let mut p = String::with_capacity(256);
            let _ = write!(p, "{{\"type\":\"progress\",\"bytesRead\":{decomp},\"totalBytes\":{shown_total},\"pct\":");
            match pct {
                Some(v) => {
                    let _ = write!(p, "{v}");
                }
                None => p.push_str("null"),
            }
            let _ = writeln!(
                p,
                ",\"rowsParsed\":{},\"malformedRows\":{},\"quotedFields\":{},\"parseMs\":{},\"profileMs\":{},\"elapsedMs\":{},\"rowsPerSec\":{rps},\"mbPerSec\":{mbps}}}",
                profiler.row_count,
                profiler.malformed_row_count,
                profiler.quoted_field_count,
                round_to(parse_ms, 2),
                round_to(profile_ms, 2),
                round_to(elapsed_ms, 2)
            );
            emit(&p).map_err(|e| format!("Stream write failed: {e}"))?;
            last_progress = Instant::now();
            emitted_first = true;
        }
    }

    let final_decomp = decompressed_counter.load(Ordering::Relaxed);
    let final_parse_ms = round_to(parse_ms, 2);
    let final_profile_ms = round_to(profile_ms, 2);
    let rps_parse = if final_parse_ms > 0.0 {
        ((profiler.row_count as f64) / final_parse_ms * 1000.0).round() as u64
    } else {
        0
    };

    let pc = format!(
        "{{\"type\":\"parse_complete\",\"rowsParsed\":{},\"bytesRead\":{final_decomp},\"malformedRows\":{},\"quotedFields\":{},\"embeddedDelimiterFields\":{},\"parseMs\":{final_parse_ms},\"profileMs\":{final_profile_ms},\"elapsedMs\":{},\"rowsPerSecParse\":{rps_parse}}}\n",
        profiler.row_count,
        profiler.malformed_row_count,
        profiler.quoted_field_count,
        profiler.embedded_delimiter_fields,
        round_to(pipeline_started.elapsed().as_secs_f64() * 1000.0, 2)
    );
    emit(&pc).map_err(|e| format!("Stream write failed: {e}"))?;

    let st = format!(
        "{{\"type\":\"stage\",\"stage\":\"insights\",\"elapsedMs\":{}}}\n",
        round_to(pipeline_started.elapsed().as_secs_f64() * 1000.0, 2)
    );
    emit(&st).map_err(|e| format!("Stream write failed: {e}"))?;

    let complete = profiler.build_complete_event_json(
        &dialect,
        &opts.display_name,
        opts.display_size.unwrap_or(file_bytes),
        final_decomp,
        detect_ms,
        final_parse_ms,
        final_profile_ms,
        pipeline_started,
    );
    emit(&complete).map_err(|e| format!("Stream write failed: {e}"))?;
    Ok(())
}

pub fn inspect_path_ndjson(
    opts: &InspectOptions,
    emit: &mut dyn FnMut(&str) -> io::Result<()>,
) -> Result<(), String> {
    let p = Path::new(&opts.file_path);
    let mut file = File::open(p).map_err(|e| format!("Cannot open '{}': {e}", opts.file_path))?;
    let file_bytes = file
        .metadata()
        .map_err(|e| format!("Cannot stat '{}': {e}", opts.file_path))?
        .len();
    if file_bytes == 0 {
        return Err("CSV file is empty (0 bytes).".to_string());
    }

    let mut magic = [0_u8; 4];
    let n = file
        .read(&mut magic)
        .map_err(|e| format!("Failed reading file signature: {e}"))?;
    drop(file);

    let counter = Arc::new(AtomicU64::new(0));
    let is_zip = n >= 4 && magic == [0x50, 0x4B, 0x03, 0x04];
    let is_gzip = n >= 2 && magic[0] == 0x1F && magic[1] == 0x8B;

    if is_zip {
        let zf = File::open(p).map_err(|e| format!("Cannot reopen ZIP '{}': {e}", opts.file_path))?;
        let mut archive = ZipArchive::new(BufReader::with_capacity(64 * 1024, zf))
            .map_err(|e| format!("Invalid ZIP archive '{}': {e}", opts.file_path))?;
        let (idx, entry_name, entry_size, method) =
            find_best_zip_entry(&mut archive, &opts.file_path)?;
        let entry = archive
            .by_index(idx)
            .map_err(|e| format!("Failed to open ZIP entry '{entry_name}': {e}"))?;
        let bounded = BoundedReader {
            inner: entry,
            counter: Arc::clone(&counter),
            limit: opts.max_decompressed_bytes,
        };
        return inspect_reader(
            bounded,
            opts,
            file_bytes,
            counter,
            Some(entry_size),
            method,
            Some(entry_name),
            emit,
        );
    }

    let f = File::open(p).map_err(|e| format!("Cannot reopen '{}': {e}", opts.file_path))?;
    if is_gzip {
        let gz = MultiGzDecoder::new(BufReader::with_capacity(64 * 1024, f));
        let bounded = BoundedReader {
            inner: gz,
            counter: Arc::clone(&counter),
            limit: opts.max_decompressed_bytes,
        };
        return inspect_reader(bounded, opts, file_bytes, counter, None, "gzip", None, emit);
    }

    let bounded = BoundedReader {
        inner: BufReader::with_capacity(64 * 1024, f),
        counter: Arc::clone(&counter),
        limit: opts.max_decompressed_bytes,
    };
    inspect_reader(
        bounded,
        opts,
        file_bytes,
        counter,
        Some(file_bytes),
        "none",
        None,
        emit,
    )
}

pub fn format_error_event(message: &str) -> String {
    let mut s = String::with_capacity(message.len() + 32);
    s.push_str("{\"type\":\"error\",\"message\":");
    push_json_str(&mut s, message);
    s.push_str("}\n");
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn temp_path(tag: &str, ext: &str) -> String {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("aira_gen_{tag}_{nanos}.{ext}"))
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn parses_bom_semicolon_multiline_formula_and_ragged_rows() {
        let path = temp_path("bom_semi", "csv");
        let content = "\u{FEFF}id;note;formula;amount\r\n\
                       1;\"line 1\r\nline 2\";\"=SUM(1,2)\";12,50\r\n\
                       2;short_row\r\n";
        File::create(&path).unwrap().write_all(content.as_bytes()).unwrap();

        let opts = InspectOptions {
            file_path: path.clone(),
            display_name: "bom.csv".to_string(),
            display_size: None,
            delimiter: DelimiterOption::Auto,
            header: HeaderOption::Auto,
            max_decompressed_bytes: DEFAULT_MAX_DECOMPRESSED_BYTES,
            progress_interval_ms: 40,
        };
        let mut events = Vec::new();
        let res = inspect_path_ndjson(&opts, &mut |line| {
            events.push(line.to_string());
            Ok(())
        });
        let _ = std::fs::remove_file(&path);
        res.unwrap();

        let complete = events.last().unwrap();
        assert!(complete.contains("\"rowCount\":2"));
        assert!(complete.contains("\"bom\":\"utf-8\""));
        assert!(complete.contains("\"delimiter\":\";\""));
        assert!(complete.contains("\"multilineFields\":1"));
        assert!(complete.contains("\"formulaRiskCells\":1"));
        assert!(complete.contains("\"malformedRowCount\":1"));
        assert!(complete.contains("\"engine\":\"rust-native\""));
    }

    #[test]
    fn streams_bzip2_and_deflate_zips_and_enforces_zip_bomb_cap() {
        let csv_body = "id,company,note\r\n1,\"Alpha, Inc.\",ok\r\n2,\"Beta, LLC\",ok\r\n";
        for (method, expected) in [
            (CompressionMethod::Bzip2, "zip_bzip2"),
            (CompressionMethod::Deflated, "zip_deflate"),
        ] {
            let zpath = temp_path(expected, "zip");
            let file = File::create(&zpath).unwrap();
            let mut zw = ZipWriter::new(file);
            zw.start_file("nested/data.csv", SimpleFileOptions::default().compression_method(method))
                .unwrap();
            zw.write_all(csv_body.as_bytes()).unwrap();
            zw.finish().unwrap();

            let opts = InspectOptions {
                file_path: zpath.clone(),
                display_name: "data.zip".to_string(),
                display_size: None,
                delimiter: DelimiterOption::Auto,
                header: HeaderOption::Auto,
                max_decompressed_bytes: DEFAULT_MAX_DECOMPRESSED_BYTES,
                progress_interval_ms: 40,
            };
            let mut events = Vec::new();
            let res = inspect_path_ndjson(&opts, &mut |line| {
                events.push(line.to_string());
                Ok(())
            });
            res.unwrap();
            let complete = events.last().unwrap();
            assert!(complete.contains(&format!("\"compressed\":\"{expected}\"")));
            assert!(complete.contains("\"rowCount\":2"));
            assert!(complete.contains("\"embeddedDelimiterFields\":2"));
            assert!(complete.contains("\"zipEntryName\":\"nested/data.csv\""));

            // Now enforce tiny zip-bomb limit (16 bytes) and verify explicit rejection
            let bomb_opts = InspectOptions {
                max_decompressed_bytes: 16,
                ..opts
            };
            let bomb_res = inspect_path_ndjson(&bomb_opts, &mut |_| Ok(()));
            let _ = std::fs::remove_file(&zpath);
            assert!(bomb_res.is_err());
            assert!(bomb_res.unwrap_err().contains("safety limit"));
        }
    }
}
