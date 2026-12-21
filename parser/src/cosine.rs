//! Zero-math-crate cosine similarity engine.
//!
//! Strictly uses Rust `std` primitives and scalar `f64::sqrt` / `f64::is_finite` only.
//! No external linear algebra, SIMD, or BLAS crates are imported.

use rayon::prelude::*;
use std::cmp::Ordering;

/// Clamp a finite score into `[-1.0, 1.0]` to suppress tiny IEEE 754 overshoot.
#[inline]
fn clamp_unit(score: f64) -> f64 {
    score.clamp(-1.0, 1.0)
}

/// Numerically hardened cosine similarity using max-abs scaling in `f64`.
///
/// Direct squaring overflows `f64` above `~1.34e154` and loses normal precision below
/// `~1.49e-154` (underflowing to `0.0` near `~2.24e-162`). Scaling each vector by its
/// own `max_abs` before squaring preserves exact scale invariance.
pub fn cosine_similarity_f64(
    a: &[f64],
    b: &[f64],
    zero_norm_value: f64,
    strict_zero_norm: bool,
) -> Result<f64, String> {
    let n = a.len();
    if n == 0 || n != b.len() {
        return Err(format!(
            "Vectors must be non-empty and equal length (got {n} vs {})",
            b.len()
        ));
    }

    let mut max_a = 0.0_f64;
    let mut max_b = 0.0_f64;
    for i in 0..n {
        let xa = a[i];
        let xb = b[i];
        if !xa.is_finite() || !xb.is_finite() {
            return Err(format!("Non-finite value detected at index {i}"));
        }
        let aa = xa.abs();
        let ab = xb.abs();
        if aa > max_a {
            max_a = aa;
        }
        if ab > max_b {
            max_b = ab;
        }
    }

    if max_a == 0.0 || max_b == 0.0 {
        if strict_zero_norm {
            return Err("Zero-norm vector encountered with strict_zero_norm=true".to_string());
        }
        return Ok(zero_norm_value);
    }

    let inv_a = 1.0 / max_a;
    let inv_b = 1.0 / max_b;
    let mut dot = 0.0_f64;
    let mut norm_a_sq = 0.0_f64;
    let mut norm_b_sq = 0.0_f64;

    for i in 0..n {
        let sa = a[i] * inv_a;
        let sb = b[i] * inv_b;
        dot += sa * sb;
        norm_a_sq += sa * sa;
        norm_b_sq += sb * sb;
    }

    let denom = norm_a_sq.sqrt() * norm_b_sq.sqrt();
    if denom == 0.0 || !denom.is_finite() {
        if strict_zero_norm {
            return Err("Degenerate zero denominator encountered".to_string());
        }
        return Ok(zero_norm_value);
    }

    Ok(clamp_unit(dot / denom))
}

/// Fast path when both vectors are already L2-normalized.
pub fn dot_unit_f64(a: &[f64], b: &[f64]) -> Result<f64, String> {
    let n = a.len();
    if n == 0 || n != b.len() {
        return Err(format!(
            "Vectors must be non-empty and equal length (got {n} vs {})",
            b.len()
        ));
    }

    let mut dot = 0.0_f64;
    for i in 0..n {
        let xa = a[i];
        let xb = b[i];
        if !xa.is_finite() || !xb.is_finite() {
            return Err(format!("Non-finite value detected at index {i}"));
        }
        dot += xa * xb;
    }

    Ok(clamp_unit(dot))
}

/// Numerically stable L2 normalization (computed in `f64`, stored as `f32`).
pub fn l2_normalize_f32(v: &[f32]) -> Result<Vec<f32>, String> {
    if v.is_empty() {
        return Err("Cannot normalize an empty vector".to_string());
    }

    let mut max_abs = 0.0_f64;
    for (i, &x) in v.iter().enumerate() {
        let xf = x as f64;
        if !xf.is_finite() {
            return Err(format!("Non-finite value detected at index {i}"));
        }
        let a = xf.abs();
        if a > max_abs {
            max_abs = a;
        }
    }

    if max_abs == 0.0 {
        return Ok(vec![0.0_f32; v.len()]);
    }

    let inv_max = 1.0 / max_abs;
    let mut norm_sq = 0.0_f64;
    for &x in v {
        let s = (x as f64) * inv_max;
        norm_sq += s * s;
    }
    let scale = 1.0 / (max_abs * norm_sq.sqrt());
    Ok(v.iter().map(|&x| ((x as f64) * scale) as f32).collect())
}

/// Helper: compare two scored hits descending by score, ascending by index on ties.
#[inline]
fn cmp_hits_desc(a: &(usize, f64), b: &(usize, f64)) -> Ordering {
    match b.1.total_cmp(&a.1) {
        Ordering::Equal => a.0.cmp(&b.0),
        other => other,
    }
}

/// Insert `(idx, score)` into a bounded descending top-K list sorted by `cmp_hits_desc`.
#[inline]
fn push_top_k(top: &mut Vec<(usize, f64)>, k: usize, candidate: (usize, f64)) {
    if top.len() == k && cmp_hits_desc(&candidate, &top[k - 1]) != Ordering::Less {
        return;
    }
    let pos = top
        .binary_search_by(|probe| cmp_hits_desc(probe, &candidate))
        .unwrap_or_else(|e| e);
    top.insert(pos, candidate);
    if top.len() > k {
        top.pop();
    }
}

/// Compute max-abs scaled cosine similarity between a pre-scaled query slice and one corpus row.
#[inline]
fn cosine_row_prescaled(q_unit: &[f64], row: &[f32]) -> Result<f64, String> {
    let mut max_r = 0.0_f64;
    for (j, &val) in row.iter().enumerate() {
        let rf = val as f64;
        if !rf.is_finite() {
            return Err(format!("Non-finite corpus value at dimension {j}"));
        }
        let ar = rf.abs();
        if ar > max_r {
            max_r = ar;
        }
    }
    if max_r == 0.0 {
        return Ok(0.0);
    }

    let inv_r = 1.0 / max_r;
    let mut dot = 0.0_f64;
    let mut norm_r_sq = 0.0_f64;
    for j in 0..q_unit.len() {
        let sr = (row[j] as f64) * inv_r;
        dot += q_unit[j] * sr;
        norm_r_sq += sr * sr;
    }
    let denom = norm_r_sq.sqrt();
    if denom == 0.0 || !denom.is_finite() {
        return Ok(0.0);
    }
    Ok(clamp_unit(dot / denom))
}

fn scan_range(
    q_unit: &[f64],
    corpus_flat: &[f32],
    dim: usize,
    start_row: usize,
    end_row: usize,
    k: usize,
) -> Result<Vec<(usize, f64)>, String> {
    let mut top = Vec::with_capacity(k.min(end_row.saturating_sub(start_row)) + 1);
    for row_idx in start_row..end_row {
        let offset = row_idx * dim;
        let row = &corpus_flat[offset..offset + dim];
        let score = cosine_row_prescaled(q_unit, row)?;
        push_top_k(&mut top, k, (row_idx, score));
    }
    Ok(top)
}

/// Exact brute-force Top-K cosine scan over a contiguous row-major `f32` matrix.
///
/// Pre-normalizes `query` once in `f64`, then scans rows sequentially or in parallel via Rayon.
/// Returns `(row_index, cosine_score)` sorted descending (ties broken by ascending `row_index`).
pub fn cosine_top_k_scan(
    query: &[f32],
    corpus_flat: &[f32],
    dim: usize,
    k: usize,
    parallel: bool,
) -> Result<Vec<(usize, f64)>, String> {
    if dim == 0 {
        return Err("dim must be > 0".to_string());
    }
    if query.len() != dim {
        return Err(format!(
            "query length ({}) must equal dim ({dim})",
            query.len()
        ));
    }
    if corpus_flat.len() % dim != 0 {
        return Err(format!(
            "corpus_flat length ({}) must be divisible by dim ({dim})",
            corpus_flat.len()
        ));
    }
    if k == 0 {
        return Err("k must be > 0".to_string());
    }

    let n_rows = corpus_flat.len() / dim;
    if n_rows == 0 {
        return Ok(Vec::new());
    }
    let effective_k = k.min(n_rows);

    // Pre-normalize query into exact f64 unit vector once.
    let mut max_q = 0.0_f64;
    for (j, &q) in query.iter().enumerate() {
        let qf = q as f64;
        if !qf.is_finite() {
            return Err(format!("Non-finite query value at index {j}"));
        }
        let aq = qf.abs();
        if aq > max_q {
            max_q = aq;
        }
    }
    if max_q == 0.0 {
        return Ok((0..effective_k).map(|i| (i, 0.0)).collect());
    }
    let inv_q = 1.0 / max_q;
    let mut norm_q_sq = 0.0_f64;
    let mut q_scaled = Vec::with_capacity(dim);
    for &q in query {
        let sq = (q as f64) * inv_q;
        q_scaled.push(sq);
        norm_q_sq += sq * sq;
    }
    let inv_norm_q = 1.0 / norm_q_sq.sqrt();
    for x in &mut q_scaled {
        *x *= inv_norm_q;
    }

    if !parallel || n_rows < 2048 {
        return scan_range(&q_scaled, corpus_flat, dim, 0, n_rows, effective_k);
    }

    let chunk_rows = 2048_usize;
    let num_chunks = n_rows.div_ceil(chunk_rows);
    let partials: Result<Vec<Vec<(usize, f64)>>, String> = (0..num_chunks)
        .into_par_iter()
        .map(|chunk_id| {
            let start = chunk_id * chunk_rows;
            let end = (start + chunk_rows).min(n_rows);
            scan_range(&q_scaled, corpus_flat, dim, start, end, effective_k)
        })
        .collect();

    let mut merged = Vec::with_capacity(effective_k + 1);
    for partial in partials? {
        for hit in partial {
            push_top_k(&mut merged, effective_k, hit);
        }
    }
    Ok(merged)
}

/// Contiguous row-major `f32` matrix stored in Rust memory to avoid Python float boxing.
// ponytail: VectorMatrix keeps raw f32 corpus in RAM (~1.91 GiB at 2M x 256d); upgrade to mmap file-backed scan above 10M vectors.
pub struct VectorMatrix {
    dim: usize,
    data: Vec<f32>,
}

impl VectorMatrix {
    pub fn new(dim: usize) -> Result<Self, String> {
        if dim == 0 {
            return Err("dim must be > 0".to_string());
        }
        Ok(Self {
            dim,
            data: Vec::new(),
        })
    }

    pub fn extend_rows(&mut self, rows: &[Vec<f32>]) -> Result<(), String> {
        self.data.reserve(rows.len() * self.dim);
        for (r_idx, row) in rows.iter().enumerate() {
            if row.len() != self.dim {
                return Err(format!(
                    "Row {r_idx} length ({}) does not match matrix dim ({})",
                    row.len(),
                    self.dim
                ));
            }
            for (j, &val) in row.iter().enumerate() {
                if !val.is_finite() {
                    return Err(format!("Non-finite value at row {r_idx}, dim {j}"));
                }
            }
            self.data.extend_from_slice(row);
        }
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.data.len() / self.dim
    }

    pub fn dim(&self) -> usize {
        self.dim
    }

    pub fn row(&self, idx: usize) -> Result<Vec<f32>, String> {
        let n = self.len();
        if idx >= n {
            return Err(format!("Row index {idx} out of bounds (len={n})"));
        }
        let off = idx * self.dim;
        Ok(self.data[off..off + self.dim].to_vec())
    }

    pub fn top_k(
        &self,
        query: &[f32],
        k: usize,
        parallel: bool,
    ) -> Result<Vec<(usize, f64)>, String> {
        cosine_top_k_scan(query, &self.data, self.dim, k, parallel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basic_angles() {
        assert!((cosine_similarity_f64(&[1.0, 2.0, 3.0], &[2.0, 4.0, 6.0], 0.0, false).unwrap() - 1.0).abs() < 1e-12);
        assert!(cosine_similarity_f64(&[1.0, 0.0], &[0.0, 1.0], 0.0, false).unwrap().abs() < 1e-12);
        assert!((cosine_similarity_f64(&[1.0, -2.0], &[-3.0, 6.0], 0.0, false).unwrap() + 1.0).abs() < 1e-12);
        assert!((cosine_similarity_f64(&[3.0, 4.0], &[1.0, 0.0], 0.0, false).unwrap() - 0.6).abs() < 1e-12);
    }

    #[test]
    fn extreme_scale_invariance() {
        let huge_a = [1e200, 2e200, 3e200];
        let huge_b = [1e200, 2e200, 3e200];
        let tiny_a = [1e-200, 2e-200, 3e-200];
        let tiny_b = [2e-200, 4e-200, 6e-200];
        assert!((cosine_similarity_f64(&huge_a, &huge_b, 0.0, false).unwrap() - 1.0).abs() < 1e-12);
        assert!((cosine_similarity_f64(&tiny_a, &tiny_b, 0.0, false).unwrap() - 1.0).abs() < 1e-12);
        assert!((cosine_similarity_f64(&huge_a, &tiny_b, 0.0, false).unwrap() - 1.0).abs() < 1e-12);
    }

    #[test]
    fn guards_and_zero_norm() {
        assert_eq!(cosine_similarity_f64(&[0.0, 0.0], &[1.0, 2.0], 0.0, false).unwrap(), 0.0);
        assert!(cosine_similarity_f64(&[0.0, 0.0], &[1.0, 2.0], 0.0, true).is_err());
        assert!(cosine_similarity_f64(&[], &[], 0.0, false).is_err());
        assert!(cosine_similarity_f64(&[1.0], &[1.0, 2.0], 0.0, false).is_err());
        assert!(cosine_similarity_f64(&[f64::NAN, 1.0], &[1.0, 1.0], 0.0, false).is_err());
        assert!(cosine_similarity_f64(&[f64::INFINITY, 1.0], &[1.0, 1.0], 0.0, false).is_err());
    }

    #[test]
    fn top_k_parallel_matches_sequential() {
        let dim = 16;
        let n_rows = 5000;
        let mut corpus = Vec::with_capacity(n_rows * dim);
        let mut state: u64 = 0x1234_5678_9abc_def0;
        for _ in 0..(n_rows * dim) {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let val = ((state >> 40) as f32) / ((1_u64 << 24) as f32) - 0.5;
            corpus.push(val);
        }
        let query = &corpus[42 * dim..43 * dim];
        let seq = cosine_top_k_scan(query, &corpus, dim, 10, false).unwrap();
        let par = cosine_top_k_scan(query, &corpus, dim, 10, true).unwrap();
        assert_eq!(seq.len(), 10);
        assert_eq!(par.len(), 10);
        assert_eq!(par[0].0, 42);
        assert!((par[0].1 - 1.0).abs() < 1e-6);
        for (a, b) in seq.iter().zip(par.iter()) {
            assert_eq!(a.0, b.0);
            assert!((a.1 - b.1).abs() < 1e-12);
        }
    }

    #[test]
    fn vector_matrix_top_k_and_bounds() {
        let mut mat = VectorMatrix::new(3).unwrap();
        assert!(VectorMatrix::new(0).is_err());
        mat.extend_rows(&[
            vec![1.0, 0.0, 0.0],
            vec![0.0, 1.0, 0.0],
            vec![0.8, 0.6, 0.0],
        ])
        .unwrap();
        assert_eq!(mat.len(), 3);
        assert_eq!(mat.dim(), 3);
        assert_eq!(mat.row(1).unwrap(), vec![0.0, 1.0, 0.0]);
        assert!(mat.row(3).is_err());
        assert!(mat.extend_rows(&[vec![1.0, 2.0]]).is_err());
        assert!(mat.extend_rows(&[vec![f32::NAN, 0.0, 0.0]]).is_err());

        let q = mat.row(0).unwrap();
        let hits = mat.top_k(&q, 2, false).unwrap();
        assert_eq!(hits[0].0, 0);
        assert!((hits[0].1 - 1.0).abs() < 1e-6);
        assert_eq!(hits[1].0, 2);
        assert!((hits[1].1 - 0.8).abs() < 1e-6);
    }
}
