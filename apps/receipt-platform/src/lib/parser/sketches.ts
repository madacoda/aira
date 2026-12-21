/**
 * Zero-dependency streaming sketches and online statistics.
 * Pure 32-bit Math.imul hashing avoids BigInt heap allocations in hot CSV loops.
 */

export function hashPair64(str: string): [number, number] {
  let h1 = 0xdeadbeef ^ str.length;
  let h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return [h1 >>> 0, h2 >>> 0];
}

/**
 * HyperLogLog (p=14 => 16,384 registers => exactly 16 KB Uint8Array RAM).
 * Standard error ~0.81%, practical error typically <2% across millions of keys.
 */
export class HyperLogLog14 {
  static readonly P = 14;
  static readonly M = 1 << HyperLogLog14.P; // 16,384
  private static readonly ALPHA_M = 0.7213 / (1 + 1.079 / HyperLogLog14.M);
  private readonly registers = new Uint8Array(HyperLogLog14.M);

  add(value: string): void {
    const [h1, h2] = hashPair64(value);
    const idx = h1 >>> (32 - HyperLogLog14.P); // top 14 bits
    const remHi = (h1 << HyperLogLog14.P) >>> 0; // remaining 18 bits aligned to MSB
    const rank = remHi !== 0 ? Math.clz32(remHi) + 1 : 18 + Math.clz32(h2) + 1;
    if (rank > this.registers[idx]!) {
      this.registers[idx] = rank;
    }
  }

  estimate(): number {
    const m = HyperLogLog14.M;
    let harmonic = 0;
    let zeros = 0;
    for (let i = 0; i < m; i++) {
      const r = this.registers[i]!;
      if (r === 0) zeros++;
      harmonic += Math.pow(2, -r);
    }
    const raw = (HyperLogLog14.ALPHA_M * m * m) / harmonic;
    const corrected = raw <= 2.5 * m && zeros > 0 ? m * Math.log(m / zeros) : raw;
    return Math.max(0, Math.round(corrected));
  }
}

// ponytail: exact Set up to 4096 distinct values, then 16 KB HLL14; raise threshold only if exact distinct needed above 4k.
export class AdaptiveCardinality {
  static readonly EXACT_THRESHOLD = 4096;
  private exactSet: Set<string> | null = new Set<string>();
  private hll: HyperLogLog14 | null = null;

  get mode(): "exact" | "hll" {
    return this.hll ? "hll" : "exact";
  }

  add(value: string): void {
    if (this.hll) {
      this.hll.add(value);
      return;
    }
    const set = this.exactSet!;
    if (set.has(value)) return;
    if (set.size < AdaptiveCardinality.EXACT_THRESHOLD) {
      set.add(value);
      return;
    }
    const hll = new HyperLogLog14();
    for (const item of set) {
      hll.add(item);
    }
    hll.add(value);
    this.hll = hll;
    this.exactSet = null;
  }

  estimate(): number {
    return this.hll ? this.hll.estimate() : this.exactSet!.size;
  }

  exactValues(): Set<string> | null {
    return this.exactSet;
  }
}

// ponytail: SpaceSavingTopK uses a flat indexed binary min-heap (k=128, O(log k) eviction, zero external deps).
export class SpaceSavingTopK {
  private readonly capacity: number;
  private readonly keys: string[];
  private readonly counts: Uint32Array;
  private readonly errors: Uint32Array;
  private readonly index = new Map<string, number>();
  private size = 0;

  constructor(capacity = 128) {
    this.capacity = Math.max(16, capacity);
    this.keys = new Array<string>(this.capacity);
    this.counts = new Uint32Array(this.capacity);
    this.errors = new Uint32Array(this.capacity);
  }

  private swap(i: number, j: number): void {
    const ki = this.keys[i]!;
    const kj = this.keys[j]!;
    const ci = this.counts[i]!;
    const cj = this.counts[j]!;
    const ei = this.errors[i]!;
    const ej = this.errors[j]!;
    this.keys[i] = kj;
    this.keys[j] = ki;
    this.counts[i] = cj;
    this.counts[j] = ci;
    this.errors[i] = ej;
    this.errors[j] = ei;
    this.index.set(kj, i);
    this.index.set(ki, j);
  }

  private siftUp(pos: number): void {
    let i = pos;
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (this.counts[i]! >= this.counts[parent]!) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  private siftDown(pos: number): void {
    let i = pos;
    const n = this.size;
    while (true) {
      const left = (i << 1) + 1;
      if (left >= n) break;
      const right = left + 1;
      const smallest =
        right < n && this.counts[right]! < this.counts[left]! ? right : left;
      if (this.counts[i]! <= this.counts[smallest]!) break;
      this.swap(i, smallest);
      i = smallest;
    }
  }

  add(value: string): void {
    const pos = this.index.get(value);
    if (pos !== undefined) {
      this.counts[pos] = this.counts[pos]! + 1;
      this.siftDown(pos);
      return;
    }
    if (this.size < this.capacity) {
      const insertPos = this.size++;
      this.keys[insertPos] = value;
      this.counts[insertPos] = 1;
      this.errors[insertPos] = 0;
      this.index.set(value, insertPos);
      this.siftUp(insertPos);
      return;
    }
    // Full heap: evict minimum at root (index 0) and record overcount error = prevMin
    const evicted = this.keys[0]!;
    const prevMin = this.counts[0]!;
    this.index.delete(evicted);
    this.keys[0] = value;
    this.counts[0] = prevMin + 1;
    this.errors[0] = prevMin;
    this.index.set(value, 0);
    this.siftDown(0);
  }

  topK(limit: number): Array<{ value: string; count: number; error: number; guaranteed: number }> {
    const items: Array<{ value: string; count: number; error: number; guaranteed: number }> =
      new Array(this.size);
    for (let i = 0; i < this.size; i++) {
      const count = this.counts[i]!;
      const error = this.errors[i]!;
      items[i] = {
        value: this.keys[i]!,
        count,
        error,
        guaranteed: Math.max(0, count - error),
      };
    }
    items.sort(
      (a, b) =>
        b.guaranteed - a.guaranteed || b.count - a.count || a.value.localeCompare(b.value),
    );
    return items.slice(0, limit);
  }
}

/**
 * Online single-pass mean, variance, stddev, min, max, and sum using Welford's algorithm.
 */
export class WelfordStats {
  count = 0;
  min = Infinity;
  max = -Infinity;
  mean = 0;
  m2 = 0;
  sum = 0;
  zeros = 0;
  negatives = 0;

  add(x: number): void {
    if (!Number.isFinite(x)) return;
    this.count++;
    this.sum += x;
    if (x < this.min) this.min = x;
    if (x > this.max) this.max = x;
    if (x === 0) this.zeros++;
    else if (x < 0) this.negatives++;
    const delta = x - this.mean;
    this.mean += delta / this.count;
    const delta2 = x - this.mean;
    this.m2 += delta * delta2;
  }

  stddev(): number {
    if (this.count < 2) return 0;
    return Math.sqrt(Math.max(0, this.m2 / this.count));
  }
}
