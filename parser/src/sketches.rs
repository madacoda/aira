//! Bounded-memory streaming sketches (zero external crates).

use std::collections::HashMap;

/// 64-bit FNV-1a followed by SplitMix64 avalanche finalizer.
#[inline]
pub fn hash_bytes_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h ^= h >> 30;
    h = h.wrapping_mul(0xbf58476d1ce4e5b9);
    h ^= h >> 27;
    h = h.wrapping_mul(0x94d049bb133111eb);
    h ^= h >> 31;
    h
}

/// HyperLogLog cardinality estimator (p=14 => m=16,384 registers => exactly 16 KB RAM).
pub struct HyperLogLog {
    registers: Vec<u8>,
}

impl HyperLogLog {
    const P: u32 = 14;
    const M: usize = 1 << Self::P; // 16,384
    const ALPHA_M: f64 = 0.7213 / (1.0 + 1.079 / (Self::M as f64));

    pub fn new() -> Self {
        Self {
            registers: vec![0_u8; Self::M],
        }
    }

    #[inline]
    pub fn add(&mut self, item: &[u8]) {
        let x = hash_bytes_64(item);
        let idx = (x >> (64 - Self::P)) as usize;
        let remaining = (x << Self::P) | (1_u64 << (Self::P - 1));
        let rank = (remaining.leading_zeros() as u8) + 1;
        if rank > self.registers[idx] {
            self.registers[idx] = rank;
        }
    }

    pub fn estimate(&self) -> u64 {
        let m = Self::M as f64;
        let mut harmonic = 0.0_f64;
        let mut zeros = 0_usize;
        for &r in &self.registers {
            if r == 0 {
                zeros += 1;
            }
            harmonic += 2.0_f64.powi(-(r as i32));
        }
        let raw = Self::ALPHA_M * m * m / harmonic;
        let corrected = if raw <= 2.5 * m && zeros > 0 {
            m * (m / (zeros as f64)).ln()
        } else {
            raw
        };
        corrected.round().max(0.0) as u64
    }
}

impl Default for HyperLogLog {
    fn default() -> Self {
        Self::new()
    }
}

/// Bounded-memory Space-Saving sketch for Top-K frequent items.
// ponytail: SpaceSavingTopK uses O(k) min-scan (k=512, ~1us); upgrade to min-heap if capacity > 4096.
pub struct SpaceSavingTopK {
    capacity: usize,
    counts: HashMap<Vec<u8>, u64>,
}

impl SpaceSavingTopK {
    pub fn new(capacity: usize) -> Self {
        let cap = capacity.max(16);
        Self {
            capacity: cap,
            counts: HashMap::with_capacity(cap),
        }
    }

    #[inline]
    pub fn add(&mut self, item: &[u8]) {
        if let Some(c) = self.counts.get_mut(item) {
            *c += 1;
            return;
        }
        if self.counts.len() < self.capacity {
            self.counts.insert(item.to_vec(), 1);
            return;
        }
        if let Some((min_key, min_val)) = self
            .counts
            .iter()
            .min_by_key(|(_, &v)| v)
            .map(|(k, &v)| (k.clone(), v))
        {
            self.counts.remove(&min_key);
            self.counts.insert(item.to_vec(), min_val + 1);
        }
    }

    pub fn top_k(&self, k: usize) -> Vec<(String, u64)> {
        let mut items: Vec<(String, u64)> = self
            .counts
            .iter()
            .map(|(key, &count)| (String::from_utf8_lossy(key).into_owned(), count))
            .collect();
        items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        items.truncate(k);
        items
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hll_accuracy_within_bounds() {
        let mut hll = HyperLogLog::new();
        let exact = 50_000_u64;
        for i in 0..exact {
            hll.add(format!("cust_{i:08x}").as_bytes());
        }
        let est = hll.estimate();
        let rel_err = ((est as f64) - (exact as f64)).abs() / (exact as f64);
        assert!(rel_err < 0.025, "HLL error too high: {rel_err:.4} (est={est})");
    }

    #[test]
    fn space_saving_finds_heavy_hitter() {
        let mut ss = SpaceSavingTopK::new(32);
        for _ in 0..500 {
            ss.add(b"alpha.com");
        }
        for i in 0..200 {
            ss.add(format!("noise{i}.net").as_bytes());
        }
        let top = ss.top_k(1);
        assert_eq!(top[0].0, "alpha.com");
        assert!(top[0].1 >= 500);
    }
}
