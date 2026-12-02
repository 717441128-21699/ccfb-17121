/**
 * 极简 radix-2 复数 FFT（原地），供分音追踪的频谱峰值发现使用。
 * 输入长度必须是 2 的幂。
 */

export function fftInPlace(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length;
  if (n <= 1) return;
  if ((n & (n - 1)) !== 0) throw new Error(`FFT length must be power of two, got ${n}`);

  // 位反转置换
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }

  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (sign * 2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const ur = re[a];
        const ui = im[a];
        const vr = re[b] * cr - im[b] * ci;
        const vi = re[b] * ci + im[b] * cr;
        re[a] = ur + vr;
        im[a] = ui + vi;
        re[b] = ur - vr;
        im[b] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }

  if (inverse) {
    const inv = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= inv;
      im[i] *= inv;
    }
  }
}

/** 对一段加窗信号做零填充 FFT，返回单边幅度谱（长度 nfft/2+1）。 */
export function magnitudeSpectrum(
  samples: ArrayLike<number>,
  window: Float64Array | null,
  nfft: number,
  sr: number,
): { mag: Float64Array; freqs: Float64Array } {
  const n = samples.length;
  const re = new Float64Array(nfft);
  const im = new Float64Array(nfft);
  for (let i = 0; i < n; i++) {
    re[i] = samples[i] * (window ? window[i] : 1);
  }
  fftInPlace(re, im, false);
  const half = nfft >> 1;
  const mag = new Float64Array(half + 1);
  const freqs = new Float64Array(half + 1);
  const scale = 2 / (window ? windowCoherentGain(window) * n : n);
  for (let b = 0; b <= half; b++) {
    mag[b] = Math.hypot(re[b], im[b]) * scale;
    freqs[b] = (b * sr) / nfft;
  }
  return { mag, freqs };
}

export function hannWindow(n: number): Float64Array {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
  }
  return w;
}

export function windowCoherentGain(w: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < w.length; i++) s += w[i];
  return s / w.length;
}

/** 三点抛物线插值，返回相对于峰值 bin 的频率修正（bin 单位，约 [-1,1]）。 */
export function parabolicShift(m: ArrayLike<number>, b: number): number {
  const m0 = m[b - 1];
  const m1 = m[b];
  const m2 = m[b + 1];
  const denom = m0 - 2 * m1 + m2;
  if (Math.abs(denom) < 1e-12) return 0;
  const d = (0.5 * (m0 - m2)) / denom;
  return Math.max(-1, Math.min(1, d));
}

export function centsBetween(f1: number, f2: number): number {
  return 1200 * Math.log2(f1 / f2);
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

/** 分位数（线性插值），q∈[0,1]。 */
export function quantile(values: ArrayLike<number>, q: number): number {
  const n = values.length;
  if (n === 0) return 0;
  const arr = Array.from(values);
  arr.sort((a, b) => a - b);
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return arr[lo];
  return arr[lo] * (hi - pos) + arr[hi] * (pos - lo);
}
