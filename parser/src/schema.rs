//! Single source of truth for the 12-column Customer CSV schema and shared byte helpers.

use std::collections::HashMap;
use std::fs::File;
use std::io::BufReader;

use zip::ZipArchive;

pub const NUM_COLS: usize = 12;
pub const COL_CUSTOMER_ID: usize = 1;
pub const COL_COMPANY: usize = 4;
pub const COL_CITY: usize = 5;
pub const COL_COUNTRY: usize = 6;
pub const COL_PHONE1: usize = 7;
pub const COL_PHONE2: usize = 8;
pub const COL_EMAIL: usize = 9;
pub const COL_DATE: usize = 10;
pub const COL_WEBSITE: usize = 11;

/// Increment a frequency counter without allocating on cache hits.
#[inline]
pub fn inc_counter(map: &mut HashMap<String, u64>, key: &[u8]) {
    if let Some(count) = map.get_mut(std::str::from_utf8(key).unwrap_or("")) {
        *count += 1;
        return;
    }
    map.insert(String::from_utf8_lossy(key).into_owned(), 1);
}

/// Increment a frequency counter keyed by a static string slice.
#[inline]
pub fn inc_counter_str(map: &mut HashMap<String, u64>, key: &str) {
    if let Some(count) = map.get_mut(key) {
        *count += 1;
        return;
    }
    map.insert(key.to_string(), 1);
}

/// Extract the substring after `@` if non-empty.
#[inline]
pub fn extract_email_domain(email: &[u8]) -> Option<&[u8]> {
    let pos = email.iter().position(|&b| b == b'@')?;
    let domain = &email[pos + 1..];
    if domain.is_empty() {
        None
    } else {
        Some(domain)
    }
}

/// Parse `(scheme, bare_host, tld)` from a URL byte slice without regex or allocation.
#[inline]
pub fn parse_website(url: &[u8]) -> (&'static str, &[u8], &[u8]) {
    let (scheme, after_scheme) = if let Some(rest) = url.strip_prefix(b"https://") {
        ("https", rest)
    } else if let Some(rest) = url.strip_prefix(b"http://") {
        ("http", rest)
    } else {
        ("other", url)
    };
    let host_end = after_scheme
        .iter()
        .position(|&b| b == b'/' || b == b'?' || b == b'#')
        .unwrap_or(after_scheme.len());
    let host = &after_scheme[..host_end];
    let bare_host = host.strip_prefix(b"www.").unwrap_or(host);
    let tld = bare_host
        .iter()
        .rposition(|&b| b == b'.')
        .map(|dot| &bare_host[dot + 1..])
        .unwrap_or(b"");
    (scheme, bare_host, tld)
}

/// Locate the first `.csv` entry index inside an opened ZIP archive.
pub fn find_zip_csv_index(
    archive: &mut ZipArchive<BufReader<File>>,
    path: &str,
) -> Result<usize, String> {
    (0..archive.len())
        .find(|&i| {
            archive
                .by_index_raw(i)
                .map(|entry| entry.name().to_ascii_lowercase().ends_with(".csv"))
                .unwrap_or(false)
        })
        .ok_or_else(|| format!("No .csv entry found inside ZIP '{path}'"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_email_and_website_slices() {
        assert_eq!(extract_email_domain(b"a@example.com"), Some(&b"example.com"[..]));
        assert_eq!(extract_email_domain(b"missing-at"), None);
        assert_eq!(extract_email_domain(b"trailing@"), None);

        let (scheme, host, tld) = parse_website(b"https://www.acme.org/path?q=1");
        assert_eq!(scheme, "https");
        assert_eq!(host, b"acme.org");
        assert_eq!(tld, b"org");

        let (scheme2, host2, tld2) = parse_website(b"http://site.net");
        assert_eq!(scheme2, "http");
        assert_eq!(host2, b"site.net");
        assert_eq!(tld2, b"net");
    }
}
