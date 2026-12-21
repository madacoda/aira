//! Constant-memory RFC 4180 CSV & PKZIP-BZip2 streamer using shared schema & bounded sketches.
//!
//! Uses a single reused `csv::ByteRecord` buffer across all rows so resident memory stays
//! flat O(1) even across 2,000,000+ rows.

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read};
use std::path::Path;
use std::time::Instant;

use csv::ReaderBuilder;
use zip::ZipArchive;

use crate::schema::{
    extract_email_domain, find_zip_csv_index, inc_counter, inc_counter_str, parse_website,
    COL_CITY, COL_COMPANY, COL_COUNTRY, COL_CUSTOMER_ID, COL_DATE, COL_EMAIL, COL_PHONE1,
    COL_PHONE2, COL_WEBSITE, NUM_COLS,
};
use crate::sketches::{HyperLogLog, SpaceSavingTopK};

#[derive(Debug, Clone)]
pub struct StreamSummary {
    pub source_mode: String,
    pub rows: u64,
    pub null_counts: [u64; NUM_COLS],
    pub embedded_comma_fields: u64,
    pub max_row_bytes: usize,
    pub min_date: String,
    pub max_date: String,
    pub by_year: HashMap<String, u64>,
    pub by_month: HashMap<String, u64>,
    pub by_country: HashMap<String, u64>,
    pub by_scheme: HashMap<String, u64>,
    pub by_tld: HashMap<String, u64>,
    pub phone1_ext: u64,
    pub phone2_ext: u64,
    pub email_matches_website: u64,
    pub approx_distinct_customer_id: u64,
    pub approx_distinct_email: u64,
    pub approx_distinct_city: u64,
    pub approx_distinct_company: u64,
    pub approx_distinct_email_domain: u64,
    pub top_email_domains: Vec<(String, u64)>,
    pub top_cities: Vec<(String, u64)>,
    pub top_companies: Vec<(String, u64)>,
    pub elapsed_ms: f64,
}

fn analyze_reader<R: Read>(reader: R, source_mode: &str) -> Result<StreamSummary, String> {
    let started = Instant::now();
    let buf = BufReader::with_capacity(64 * 1024, reader);
    let mut rdr = ReaderBuilder::new().has_headers(true).from_reader(buf);

    let headers = rdr
        .byte_headers()
        .map_err(|e| format!("Failed to read CSV headers: {e}"))?;
    if headers.len() != NUM_COLS {
        return Err(format!(
            "Expected {NUM_COLS} CSV columns, found {}",
            headers.len()
        ));
    }

    let mut record = csv::ByteRecord::new();
    let mut rows: u64 = 0;
    let mut null_counts = [0_u64; NUM_COLS];
    let mut embedded_comma_fields: u64 = 0;
    let mut max_row_bytes: usize = 0;
    let mut min_date = [0_u8; 10];
    let mut max_date = [0_u8; 10];
    let mut has_date = false;

    let mut by_year: HashMap<String, u64> = HashMap::with_capacity(8);
    let mut by_month: HashMap<String, u64> = HashMap::with_capacity(64);
    let mut by_country: HashMap<String, u64> = HashMap::with_capacity(256);
    let mut by_scheme: HashMap<String, u64> = HashMap::with_capacity(4);
    let mut by_tld: HashMap<String, u64> = HashMap::with_capacity(16);

    let mut phone1_ext: u64 = 0;
    let mut phone2_ext: u64 = 0;
    let mut email_matches_website: u64 = 0;

    let mut hll_cid = HyperLogLog::new();
    let mut hll_email = HyperLogLog::new();
    let mut hll_city = HyperLogLog::new();
    let mut hll_company = HyperLogLog::new();
    let mut hll_domain = HyperLogLog::new();

    let mut top_domains = SpaceSavingTopK::new(512);
    let mut top_cities = SpaceSavingTopK::new(512);
    let mut top_companies = SpaceSavingTopK::new(512);

    while rdr
        .read_byte_record(&mut record)
        .map_err(|e| format!("CSV parse error at row {}: {e}", rows + 1))?
    {
        if record.len() != NUM_COLS {
            return Err(format!(
                "Row {} has {} columns (expected {NUM_COLS})",
                rows + 1,
                record.len()
            ));
        }
        rows += 1;

        let mut row_bytes = 0_usize;
        for (col_idx, field) in record.iter().enumerate() {
            row_bytes += field.len();
            if field.is_empty() || field.iter().all(|b| b.is_ascii_whitespace()) {
                null_counts[col_idx] += 1;
            } else if field.contains(&b',') {
                embedded_comma_fields += 1;
            }
        }
        if row_bytes > max_row_bytes {
            max_row_bytes = row_bytes;
        }

        let cid = &record[COL_CUSTOMER_ID];
        let company = &record[COL_COMPANY];
        let city = &record[COL_CITY];
        let country = &record[COL_COUNTRY];
        let phone1 = &record[COL_PHONE1];
        let phone2 = &record[COL_PHONE2];
        let email = &record[COL_EMAIL];
        let date = &record[COL_DATE];
        let website = &record[COL_WEBSITE];

        hll_cid.add(cid);
        hll_email.add(email);
        hll_city.add(city);
        hll_company.add(company);

        inc_counter(&mut by_country, country);
        top_cities.add(city);
        top_companies.add(company);

        if phone1.contains(&b'x') {
            phone1_ext += 1;
        }
        if phone2.contains(&b'x') {
            phone2_ext += 1;
        }

        if date.len() >= 10 {
            let d = &date[..10];
            if !has_date {
                min_date.copy_from_slice(d);
                max_date.copy_from_slice(d);
                has_date = true;
            } else {
                if d < &min_date[..] {
                    min_date.copy_from_slice(d);
                }
                if d > &max_date[..] {
                    max_date.copy_from_slice(d);
                }
            }
            inc_counter(&mut by_year, &date[..4]);
            inc_counter(&mut by_month, &date[..7]);
        }

        let (scheme, bare_host, tld) = parse_website(website);
        inc_counter_str(&mut by_scheme, scheme);
        if !tld.is_empty() {
            inc_counter(&mut by_tld, tld);
        }

        if let Some(domain) = extract_email_domain(email) {
            hll_domain.add(domain);
            top_domains.add(domain);
            if domain.eq_ignore_ascii_case(bare_host) {
                email_matches_website += 1;
            }
        }
    }

    Ok(StreamSummary {
        source_mode: source_mode.to_string(),
        rows,
        null_counts,
        embedded_comma_fields,
        max_row_bytes,
        min_date: if has_date {
            String::from_utf8_lossy(&min_date).into_owned()
        } else {
            String::new()
        },
        max_date: if has_date {
            String::from_utf8_lossy(&max_date).into_owned()
        } else {
            String::new()
        },
        by_year,
        by_month,
        by_country,
        by_scheme,
        by_tld,
        phone1_ext,
        phone2_ext,
        email_matches_website,
        approx_distinct_customer_id: hll_cid.estimate(),
        approx_distinct_email: hll_email.estimate(),
        approx_distinct_city: hll_city.estimate(),
        approx_distinct_company: hll_company.estimate(),
        approx_distinct_email_domain: hll_domain.estimate(),
        top_email_domains: top_domains.top_k(10),
        top_cities: top_cities.top_k(10),
        top_companies: top_companies.top_k(10),
        elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
    })
}

/// Stream-analyze either an uncompressed `.csv` or a `.zip` (including BZip2 Method 12).
pub fn stream_analyze_path(path: &str) -> Result<StreamSummary, String> {
    let p = Path::new(path);
    let file = File::open(p).map_err(|e| format!("Cannot open '{path}': {e}"))?;
    let is_zip = p
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("zip"))
        .unwrap_or(false);

    if !is_zip {
        return analyze_reader(file, "csv");
    }

    let mut archive = ZipArchive::new(BufReader::with_capacity(64 * 1024, file))
        .map_err(|e| format!("Invalid ZIP archive '{path}': {e}"))?;
    let csv_index = find_zip_csv_index(&mut archive, path)?;
    let entry = archive
        .by_index(csv_index)
        .map_err(|e| format!("Failed to open ZIP CSV entry (check BZip2 support): {e}"))?;
    analyze_reader(entry, "zip_bzip2")
}

/// Stream-extract the first `.csv` entry from a `.zip` using a constant 64 KB buffer.
pub fn extract_zip_csv_streaming(zip_path: &str, out_csv_path: &str) -> Result<u64, String> {
    let file = File::open(zip_path).map_err(|e| format!("Cannot open '{zip_path}': {e}"))?;
    let mut archive = ZipArchive::new(BufReader::with_capacity(64 * 1024, file))
        .map_err(|e| format!("Invalid ZIP archive '{zip_path}': {e}"))?;
    let csv_index = find_zip_csv_index(&mut archive, zip_path)?;
    let entry = archive
        .by_index(csv_index)
        .map_err(|e| format!("Failed to open ZIP CSV entry: {e}"))?;

    if let Some(parent) = Path::new(out_csv_path).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Cannot create parent dir for '{out_csv_path}': {e}"))?;
        }
    }
    let out_file =
        File::create(out_csv_path).map_err(|e| format!("Cannot create '{out_csv_path}': {e}"))?;
    let mut reader = BufReader::with_capacity(64 * 1024, entry);
    let mut writer = BufWriter::with_capacity(64 * 1024, out_file);
    io::copy(&mut reader, &mut writer)
        .map_err(|e| format!("Streaming extraction failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rfc4180_quoted_commas_and_escaped_quotes() {
        let sample = "\
Index,Customer Id,First Name,Last Name,Company,City,Country,Phone 1,Phone 2,Email,Subscription Date,Website\r\n\
1,abc123456789012,Alice,\"O\"\"Brien\",\"Kirby, Vaughn and Sanders\",Paris,France,123x4,567,alice@example.com,2021-06-15,https://www.example.com/\r\n";
        let summary = analyze_reader(sample.as_bytes(), "csv").unwrap();
        assert_eq!(summary.rows, 1);
        assert_eq!(summary.embedded_comma_fields, 1);
        assert_eq!(summary.phone1_ext, 1);
        assert_eq!(summary.phone2_ext, 0);
        assert_eq!(summary.email_matches_website, 1);
        assert_eq!(summary.by_country.get("France"), Some(&1));
        assert_eq!(summary.by_tld.get("com"), Some(&1));
        assert_eq!(summary.by_scheme.get("https"), Some(&1));
    }
}
