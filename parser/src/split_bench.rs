//! GIL-free parallel CSV splitting primitives for Goal 3 benchmarking.
//!
//! Compares:
//! 1. Virtual byte-range partitioning (1x read, 0x write, Rayon multi-core) with
//!    RFC 4180 CRLF & quote-parity boundary checks + strict per-record column validation.
//! 2. Bounded ring-buffer streaming (1x sequential read, 0x write, backpressure `sync_channel`).

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::sync::mpsc::sync_channel;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;

use csv::{ByteRecord, ReaderBuilder};
use rayon::prelude::*;

use crate::schema::{inc_counter, COL_COUNTRY, COL_PHONE1, NUM_COLS};

#[derive(Debug, Default, Clone)]
pub struct SplitAgg {
    pub rows: u64,
    pub embedded_comma_fields: u64,
    pub phone1_ext: u64,
    pub by_country: HashMap<String, u64>,
    pub elapsed_ms: f64,
    pub chunks_used: usize,
}

impl SplitAgg {
    fn merge(&mut self, other: SplitAgg) {
        self.rows += other.rows;
        self.embedded_comma_fields += other.embedded_comma_fields;
        self.phone1_ext += other.phone1_ext;
        for (k, v) in other.by_country {
            *self.by_country.entry(k).or_insert(0) += v;
        }
    }
}

#[inline]
fn accumulate_record(agg: &mut SplitAgg, rec: &ByteRecord) -> Result<(), String> {
    if rec.len() != NUM_COLS {
        return Err(format!(
            "Unsafe split or corrupt CSV record: expected {NUM_COLS} columns, found {}",
            rec.len()
        ));
    }
    agg.rows += 1;
    for field in rec.iter() {
        if field.contains(&b',') {
            agg.embedded_comma_fields += 1;
        }
    }
    if rec[COL_PHONE1].contains(&b'x') {
        agg.phone1_ext += 1;
    }
    inc_counter(&mut agg.by_country, &rec[COL_COUNTRY]);
    Ok(())
}

/// Find the end offset of the header line (immediately after the first `\n`).
fn find_header_end(file: &mut File) -> Result<u64, String> {
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("Seek failed: {e}"))?;
    let mut br = BufReader::with_capacity(64 * 1024, file);
    let mut header = Vec::new();
    let read = br
        .read_until(b'\n', &mut header)
        .map_err(|e| format!("Failed reading header: {e}"))?;
    if read == 0 {
        return Err("CSV file is empty".to_string());
    }
    Ok(read as u64)
}

/// Advance an interior byte offset to immediately past the next `\n` (safe for CRLF).
/// Scans back to the start of the physical line containing `pos` so landing mid-quoted-field
/// does not trigger a false-positive odd quote count; rejects genuinely odd-quote lines
/// (possible quoted multiline record).
fn align_to_next_record(
    file: &mut File,
    pos: u64,
    header_end: u64,
    file_len: u64,
) -> Result<u64, String> {
    if pos >= file_len {
        return Ok(file_len);
    }
    if pos <= header_end {
        return Ok(header_end);
    }

    // Walk backward from `pos - 1` to locate the preceding '\n' (or header_end).
    let mut line_start = header_end;
    let mut cursor = pos;
    let mut back_buf = [0_u8; 4096];
    while cursor > header_end {
        let step = (cursor - header_end).min(back_buf.len() as u64) as usize;
        let read_start = cursor - step as u64;
        file.seek(SeekFrom::Start(read_start))
            .map_err(|e| format!("Backward seek failed at {read_start}: {e}"))?;
        file.read_exact(&mut back_buf[..step])
            .map_err(|e| format!("Backward read failed at {read_start}: {e}"))?;
        if let Some(rel_nl) = back_buf[..step].iter().rposition(|&b| b == b'\n') {
            line_start = read_start + rel_nl as u64 + 1;
            break;
        }
        cursor = read_start;
    }

    file.seek(SeekFrom::Start(line_start))
        .map_err(|e| format!("Seek failed at {line_start}: {e}"))?;
    let mut br = BufReader::with_capacity(64 * 1024, file);
    let mut full_line = Vec::new();
    let read = br
        .read_until(b'\n', &mut full_line)
        .map_err(|e| format!("Failed reading boundary line at {line_start}: {e}"))?;
    if read == 0 {
        return Ok(file_len);
    }
    let quote_count = full_line.iter().filter(|&&b| b == b'"').count();
    if quote_count % 2 != 0 {
        return Err(
            "Unsafe byte-range split: quoted multiline record detected; use sequential RFC 4180 streaming"
                .to_string(),
        );
    }
    Ok((line_start + read as u64).min(file_len))
}

/// Parse an uncompressed CSV in parallel using virtual byte-range partitioning (1x read, 0x write).
pub fn parse_virtual_byte_ranges(csv_path: &str, num_chunks: usize) -> Result<SplitAgg, String> {
    let started = Instant::now();
    let target_chunks = num_chunks.max(1);
    let mut meta_file = File::open(csv_path).map_err(|e| format!("Cannot open '{csv_path}': {e}"))?;
    let file_len = meta_file
        .metadata()
        .map_err(|e| format!("Cannot stat '{csv_path}': {e}"))?
        .len();
    let header_end = find_header_end(&mut meta_file)?;
    if header_end >= file_len {
        return Ok(SplitAgg {
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            chunks_used: 0,
            ..SplitAgg::default()
        });
    }

    let data_len = file_len - header_end;
    let mut offsets = Vec::with_capacity(target_chunks + 1);
    offsets.push(header_end);
    for i in 1..target_chunks {
        let raw_pos = header_end + (data_len * (i as u64)) / (target_chunks as u64);
        let prev = *offsets.last().unwrap();
        if raw_pos <= prev {
            continue;
        }
        let aligned = align_to_next_record(&mut meta_file, raw_pos, header_end, file_len)?;
        if aligned > prev && aligned < file_len {
            offsets.push(aligned);
        }
    }
    offsets.push(file_len);

    let ranges: Vec<(u64, u64)> = offsets
        .windows(2)
        .filter_map(|w| if w[1] > w[0] { Some((w[0], w[1])) } else { None })
        .collect();
    let chunks_used = ranges.len();

    let partial_results: Result<Vec<SplitAgg>, String> = ranges
        .into_par_iter()
        .map(|(start, end)| {
            let mut f = File::open(csv_path).map_err(|e| format!("Worker open failed: {e}"))?;
            f.seek(SeekFrom::Start(start))
                .map_err(|e| format!("Worker seek failed: {e}"))?;
            let bounded = f.take(end - start);
            let br = BufReader::with_capacity(64 * 1024, bounded);
            let mut rdr = ReaderBuilder::new().has_headers(false).from_reader(br);
            let mut rec = ByteRecord::new();
            let mut agg = SplitAgg::default();
            while rdr
                .read_byte_record(&mut rec)
                .map_err(|e| format!("Unsafe split or CSV error in [{start}, {end}): {e}"))?
            {
                accumulate_record(&mut agg, &rec)?;
            }
            Ok(agg)
        })
        .collect();

    let mut total = SplitAgg::default();
    for part in partial_results? {
        total.merge(part);
    }
    total.chunks_used = chunks_used;
    total.elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    Ok(total)
}

/// Parse an uncompressed CSV using 1 sequential reader + bounded backpressure channel + worker pool.
pub fn parse_ring_buffer_parallel(
    csv_path: &str,
    batch_rows: usize,
    channel_cap: usize,
) -> Result<SplitAgg, String> {
    let started = Instant::now();
    let batch_size = batch_rows.max(64);
    let cap = channel_cap.max(1);
    let num_workers = thread::available_parallelism()
        .map(|n| n.get().clamp(2, 8))
        .unwrap_or(2);

    let (tx, rx) = sync_channel::<Vec<ByteRecord>>(cap);
    let rx = Arc::new(Mutex::new(rx));
    let reader_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let path_owned = csv_path.to_string();
    let reader_err_clone = Arc::clone(&reader_error);

    let total = thread::scope(|scope| {
        let mut workers = Vec::with_capacity(num_workers);
        for _ in 0..num_workers {
            let rx_w = Arc::clone(&rx);
            workers.push(scope.spawn(move || -> Result<SplitAgg, String> {
                let mut local = SplitAgg::default();
                loop {
                    let batch = {
                        let guard = rx_w.lock().map_err(|_| "Receiver mutex poisoned".to_string())?;
                        guard.recv()
                    };
                    match batch {
                        Ok(records) => {
                            for rec in &records {
                                accumulate_record(&mut local, rec)?;
                            }
                        }
                        Err(_) => break,
                    }
                }
                Ok(local)
            }));
        }

        // Producer: single sequential RFC 4180 reader with bounded batch reuse.
        let producer = scope.spawn(move || {
            let run = (|| -> Result<(), String> {
                let file =
                    File::open(&path_owned).map_err(|e| format!("Cannot open '{path_owned}': {e}"))?;
                let br = BufReader::with_capacity(64 * 1024, file);
                let mut rdr = ReaderBuilder::new().has_headers(true).from_reader(br);
                let mut batch = Vec::with_capacity(batch_size);
                loop {
                    let mut rec = ByteRecord::new();
                    let has_more = rdr
                        .read_byte_record(&mut rec)
                        .map_err(|e| format!("CSV parse error in producer: {e}"))?;
                    if !has_more {
                        break;
                    }
                    batch.push(rec);
                    if batch.len() >= batch_size {
                        let full = std::mem::replace(&mut batch, Vec::with_capacity(batch_size));
                        if tx.send(full).is_err() {
                            break;
                        }
                    }
                }
                if !batch.is_empty() {
                    let _ = tx.send(batch);
                }
                Ok(())
            })();
            if let Err(err) = run {
                if let Ok(mut guard) = reader_err_clone.lock() {
                    *guard = Some(err);
                }
            }
        });

        let _ = producer.join();
        let mut combined = SplitAgg::default();
        let mut first_err: Option<String> = None;
        for handle in workers {
            match handle.join() {
                Ok(Ok(part)) => combined.merge(part),
                Ok(Err(e)) => {
                    if first_err.is_none() {
                        first_err = Some(e);
                    }
                }
                Err(_) => {
                    if first_err.is_none() {
                        first_err = Some("Worker thread panicked".to_string());
                    }
                }
            }
        }
        if let Ok(guard) = reader_error.lock() {
            if let Some(ref e) = *guard {
                return Err(e.clone());
            }
        }
        if let Some(e) = first_err {
            return Err(e);
        }
        combined.chunks_used = num_workers;
        Ok(combined)
    })?;

    let mut out = total;
    out.elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn write_temp_file(tag: &str, content: &str) -> String {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("aira_split_{tag}_{nanos}.csv"));
        let mut f = File::create(&path).unwrap();
        f.write_all(content.as_bytes()).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[test]
    fn virtual_ranges_and_ring_buffer_match_on_crlf_quoted_commas() {
        let mut s = String::from(
            "Index,Customer Id,First Name,Last Name,Company,City,Country,Phone 1,Phone 2,Email,Subscription Date,Website\r\n",
        );
        for i in 1..=200 {
            let country = if i % 2 == 0 { "Congo" } else { "Korea" };
            let ext = if i % 3 == 0 { "123x9" } else { "12345" };
            s.push_str(&format!(
                "{i},id{i:013},First,Last,\"Alpha, Beta LLC\",City,{country},{ext},999,u{i}@example.com,2021-01-01,https://example.com/\r\n"
            ));
        }
        let path = write_temp_file("crlf", &s);
        let ring = parse_ring_buffer_parallel(&path, 32, 4).unwrap();
        for chunks in [1, 2, 4, 8] {
            let vr = parse_virtual_byte_ranges(&path, chunks).unwrap();
            assert_eq!(vr.rows, 200);
            assert_eq!(vr.embedded_comma_fields, 200);
            assert_eq!(vr.phone1_ext, ring.phone1_ext);
            assert_eq!(vr.by_country, ring.by_country);
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn virtual_ranges_rejects_quoted_multiline_boundary() {
        let mut s = String::from(
            "Index,Customer Id,First Name,Last Name,Company,City,Country,Phone 1,Phone 2,Email,Subscription Date,Website\r\n",
        );
        for i in 1..=40 {
            s.push_str(&format!(
                "{i},id{i:013},First,Last,\"Line1\nLine2\",City,Japan,123,456,u{i}@ex.com,2021-01-01,https://ex.com/\r\n"
            ));
        }
        let path = write_temp_file("multiline", &s);
        let res = parse_virtual_byte_ranges(&path, 4);
        let _ = std::fs::remove_file(&path);
        assert!(res.is_err(), "Expected multiline quote boundary guard to reject unsafe split");
    }
}
