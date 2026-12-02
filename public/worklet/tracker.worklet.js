var __defProp = Object.defineProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);

// src/dsp/fft.ts
function fftInPlace(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1) return;
  if ((n & n - 1) !== 0) throw new Error(`FFT length must be power of two, got ${n}`);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = sign * 2 * Math.PI / len;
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
function hannWindow(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (n - 1)));
  }
  return w;
}
function parabolicShift(m, b) {
  const m0 = m[b - 1];
  const m1 = m[b];
  const m2 = m[b + 1];
  const denom = m0 - 2 * m1 + m2;
  if (Math.abs(denom) < 1e-12) return 0;
  const d = 0.5 * (m0 - m2) / denom;
  return Math.max(-1, Math.min(1, d));
}
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

// src/dsp/tracker.ts
var F_MIN = 45;
var F_MAX_DEFAULT = 11e3;
function solveTone(r, sr2, freq) {
  const W = r.length;
  const alpha = 2 * Math.PI * freq / sr2;
  const cosA = Math.cos(alpha);
  const sinA = Math.sin(alpha);
  let cc = 1;
  let ss = 0;
  let A = 0, B = 0, C = 0, p = 0, q = 0, rEnergy = 0;
  for (let n = 0; n < W; n++) {
    const cosT = cc;
    const sinT = ss;
    A += cosT * cosT;
    B += cosT * sinT;
    C += sinT * sinT;
    const rn = r[n];
    rEnergy += rn * rn;
    p += rn * cosT;
    q += rn * sinT;
    const ncc = cc * cosA - ss * sinA;
    ss = cc * sinA + ss * cosA;
    cc = ncc;
  }
  const det = A * C - B * B;
  let nc = 0;
  let ns = 0;
  if (Math.abs(det) > 1e-18) {
    nc = (p * C - q * B) / det;
    ns = (A * q - B * p) / det;
  }
  const rss = Math.max(0, rEnergy - (p * nc + q * ns));
  return { c: nc, s: ns, rss, rEnergy };
}
function refineComponent(r, sr2, fSeed, opts = {}) {
  const radius0 = opts.radius ?? 5;
  const rounds = opts.rounds ?? 4;
  const fLo = F_MIN;
  const fHi = Math.min(opts.fMax ?? F_MAX_DEFAULT, sr2 * 0.46);
  const seed = clamp(fSeed, fLo, fHi);
  const bracketLo = clamp(seed - radius0, fLo, fHi);
  const bracketHi = clamp(seed + radius0, fLo, fHi);
  let f = seed;
  let best = solveTone(r, sr2, f);
  let h = radius0;
  for (let round = 0; round < rounds; round++) {
    const fL = clamp(f - h, bracketLo, bracketHi);
    const fR = clamp(f + h, bracketLo, bracketHi);
    const mL = solveTone(r, sr2, fL);
    const mR = solveTone(r, sr2, fR);
    const denom = mL.rss - 2 * best.rss + mR.rss;
    let fv = f;
    if (Math.abs(denom) > 1e-9) {
      const d = 0.5 * h * (mL.rss - mR.rss) / denom;
      fv = clamp(f + clamp(d, -h, h), bracketLo, bracketHi);
    }
    const mv = solveTone(r, sr2, fv);
    const candidates = [
      { f, fit: best },
      { f: fL, fit: mL },
      { f: fR, fit: mR },
      { f: fv, fit: mv }
    ];
    candidates.sort((a, b) => a.fit.rss - b.fit.rss);
    const winner = candidates[0];
    f = winner.f;
    best = winner.fit;
    h *= 0.35;
  }
  return { f, c: best.c, s: best.s, a: Math.hypot(best.c, best.s), rss: best.rss };
}
function subtractTone(res, sr2, f, c, s) {
  const W = res.length;
  const alpha = 2 * Math.PI * f / sr2;
  const cosA = Math.cos(alpha);
  const sinA = Math.sin(alpha);
  let cc = 1;
  let ss = 0;
  for (let n = 0; n < W; n++) {
    res[n] -= c * cc + s * ss;
    const ncc = cc * cosA - ss * sinA;
    ss = cc * sinA + ss * cosA;
    cc = ncc;
  }
}
function reconstructionEnergy(states, W, sr2) {
  let e = 0;
  for (const st of states) {
    if (st.c === 0 && st.s === 0) continue;
    const alpha = 2 * Math.PI * st.f / sr2;
    const cosA = Math.cos(alpha);
    const sinA = Math.sin(alpha);
    let cc = 1;
    let ss = 0;
    for (let n = 0; n < W; n++) {
      const m = st.c * cc + st.s * ss;
      e += m * m;
      const ncc = cc * cosA - ss * sinA;
      ss = cc * sinA + ss * cosA;
      cc = ncc;
    }
  }
  return e;
}
function discoverSeeds(samples, sr2, opts = {}) {
  const Wd = opts.window ?? 16384;
  const centerT = opts.centerT ?? 0.22;
  const maxK = opts.maxK ?? 12;
  const minRel = opts.minRelPeak ?? 0.035;
  const fMax = opts.fMax ?? F_MAX_DEFAULT;
  const W = Math.min(Wd, samples.length) & ~1;
  const center = Math.floor(centerT * sr2);
  let start = center - (W >> 1);
  if (start < 0) start = 0;
  if (start + W > samples.length) start = Math.max(0, samples.length - W);
  const res = new Float64Array(W);
  for (let i = 0; i < W; i++) res[i] = samples[start + i];
  const w = hannWindow(W);
  let nfft = 1;
  while (nfft < W * 2) nfft <<= 1;
  const binLo = Math.max(1, Math.floor(F_MIN * nfft / sr2));
  const binHi = Math.min((nfft >> 1) - 1, Math.floor(fMax * nfft / sr2));
  const seeds = [];
  let firstMag = 0;
  for (let k = 0; k < maxK; k++) {
    const re = new Float64Array(nfft);
    const im = new Float64Array(nfft);
    for (let i = 0; i < W; i++) re[i] = res[i] * w[i];
    fftInPlace(re, im, false);
    let bestB = -1;
    let bestMag = -1;
    for (let b = binLo; b <= binHi; b++) {
      const m = Math.hypot(re[b], im[b]);
      if (m > bestMag) {
        bestMag = m;
        bestB = b;
      }
    }
    if (bestB < 0) break;
    if (k === 0) firstMag = bestMag;
    if (bestMag < minRel * firstMag) break;
    const mag = new Float64Array(nfft >> 1);
    for (let b = 0; b < mag.length; b++) mag[b] = Math.hypot(re[b], im[b]);
    const shift = parabolicShift(mag, bestB);
    const fPeak = (bestB + shift) * sr2 / nfft;
    const refined = refineComponent(res, sr2, fPeak, { radius: 10, rounds: 5, fMax });
    const dup = seeds.some((sd) => Math.abs(sd.f - refined.f) < 1.2);
    if (!dup) seeds.push({ f: refined.f, a: refined.a });
    subtractTone(res, sr2, refined.f, refined.c, refined.s);
  }
  seeds.sort((a, b) => a.f - b.f);
  const kept = [];
  const byStrength = [...seeds].sort((a, b) => b.a - a.a);
  for (const sd of byStrength) {
    const near = kept.find((k) => Math.abs(k.f - sd.f) < 6);
    if (near && sd.a < 0.35 * near.a) continue;
    kept.push(sd);
  }
  kept.sort((a, b) => a.f - b.f);
  return kept;
}
function refineFrame(seg, sr2, states, opts = {}) {
  const sweeps = opts.sweeps ?? 2;
  const rounds = opts.rounds ?? 3;
  const radius = opts.radius ?? 4;
  const fMax = opts.fMax ?? F_MAX_DEFAULT;
  const K = states.length;
  const W = seg.length;
  const x = new Float64Array(W);
  for (let n = 0; n < W; n++) x[n] = seg[n];
  const out = new Array(K);
  for (let sweep = 0; sweep < sweeps; sweep++) {
    for (let k = 0; k < K; k++) {
      const st = states[k];
      let seed = st.f;
      if (st.lost > 0 && st.goodF > 0) {
        seed = st.goodF;
      } else if (st.hist.length >= 2) {
        const n = st.hist.length;
        seed = st.f + (st.f - st.hist[n - 2]);
      }
      seed = clamp(seed, F_MIN, Math.min(fMax, sr2 * 0.46));
      const r = new Float64Array(W);
      r.set(x);
      for (let l = 0; l < K; l++) {
        if (l === k) continue;
        const o = states[l];
        if (o.c === 0 && o.s === 0) continue;
        const alpha = 2 * Math.PI * o.f / sr2;
        const cosA = Math.cos(alpha);
        const sinA = Math.sin(alpha);
        let cc = 1;
        let ss = 0;
        for (let n = 0; n < W; n++) {
          r[n] -= o.c * cc + o.s * ss;
          const ncc = cc * cosA - ss * sinA;
          ss = cc * sinA + ss * cosA;
          cc = ncc;
        }
      }
      const rr = refineComponent(r, sr2, seed, { radius, rounds, fMax });
      st.f = rr.f;
      st.c = rr.c;
      st.s = rr.s;
      if (sweep === sweeps - 1) out[k] = { f: rr.f, a: rr.a };
    }
  }
  return out;
}
function pruneGhostTracks(est, mergeHz = 7, ratio = 0.45) {
  const order = est.map((_, i) => i).sort((i, j) => est[j].a - est[i].a);
  const keptIdx = [];
  const keep = new Array(est.length).fill(false);
  for (const i of order) {
    let ghostOf = -1;
    for (const m of keptIdx) {
      if (Math.abs(est[i].f - est[m].f) < mergeHz) {
        ghostOf = m;
        break;
      }
    }
    if (ghostOf >= 0 && est[i].a < ratio * est[ghostOf].a) continue;
    keep[i] = true;
    keptIdx.push(i);
  }
  return keep.map((k, i) => k ? i : -1).filter((i) => i >= 0).sort((a, b) => a - b);
}
function commitFrame(states, tracks, est, t, resolutionHz) {
  const K = states.length;
  const dAmb = clamp(resolutionHz * 1.1, 4.5, 9);
  const near = new Array(K).fill(false);
  for (let k = 0; k < K; k++) {
    for (let l = 0; l < K; l++) {
      if (l !== k && Math.abs(est[k].f - est[l].f) < dAmb) {
        near[k] = true;
        break;
      }
    }
  }
  for (let k = 0; k < K; k++) {
    const st = states[k];
    const a = est[k].a;
    if (a > st.peakA) st.peakA = a;
    const ampGood = a > 1e-6 && a >= 0.1 * st.peakA;
    let jumpBad = false;
    if (st.hist.length >= 2) {
      const n = st.hist.length;
      const pred = st.hist[n - 1] + (st.hist[n - 1] - st.hist[n - 2]);
      jumpBad = Math.abs(est[k].f - pred) > 3;
    }
    const bad = !ampGood || jumpBad || near[k];
    if (ampGood) {
      st.lost = 0;
      st.goodF = est[k].f;
      st.hist.push(est[k].f);
      if (st.hist.length > 2) st.hist.shift();
    } else {
      st.lost++;
      st.f = st.goodF > 0 ? st.goodF : st.f;
    }
    tracks[k].points.push({ t, f: est[k].f, a, bad });
  }
}
var StreamingTracker = class {
  constructor(sr2, opts = {}) {
    __publicField(this, "sr");
    __publicField(this, "W");
    __publicField(this, "H");
    __publicField(this, "acc", new Float32Array(0));
    __publicField(this, "accLen", 0);
    __publicField(this, "states", null);
    __publicField(this, "tracks", []);
    __publicField(this, "frameIndex", 0);
    __publicField(this, "discoverWindow");
    __publicField(this, "opts");
    this.sr = sr2;
    this.W = opts.window ?? 8192;
    this.H = opts.hop ?? 1024;
    this.discoverWindow = opts.discoverWindow ?? 16384;
    this.opts = opts;
  }
  get ready() {
    return this.states !== null;
  }
  get seedCount() {
    return this.states?.length ?? 0;
  }
  /** 送入一个采样块，返回本次产生的所有新帧。 */
  push(block) {
    const need = this.accLen + block.length;
    let buf;
    if (this.acc.length >= need) {
      buf = this.acc;
    } else {
      buf = new Float32Array(Math.max(need, this.acc.length * 2));
      buf.set(this.acc.subarray(0, this.accLen), 0);
      this.acc = buf;
    }
    buf.set(block, this.accLen);
    this.accLen = need;
    const frames = [];
    if (!this.states) {
      if (this.accLen < this.discoverWindow) return frames;
      const discSeg = this.acc.subarray(0, this.discoverWindow);
      const seeds = discoverSeeds(discSeg, this.sr, {
        window: this.discoverWindow,
        centerT: this.discoverWindow / 2 / this.sr,
        maxK: this.opts.maxK ?? 12,
        minRelPeak: this.opts.minRelPeak ?? 0.035,
        fMax: this.opts.fMax
      });
      this.states = seeds.map((sd) => ({
        f: sd.f,
        c: 0,
        s: 0,
        hist: [],
        peakA: 0,
        goodF: sd.f,
        lost: 0
      }));
      this.tracks = seeds.map((sd, id) => ({ id, seedF: sd.f, points: [] }));
    }
    let states = this.states;
    let tracks = this.tracks;
    while (this.accLen >= this.W && states) {
      const seg = this.acc.subarray(0, this.W);
      const t = (this.frameIndex * this.H + (this.W >> 1)) / this.sr;
      const first = this.frameIndex === 0;
      let est = refineFrame(seg, this.sr, states, {
        sweeps: this.opts.sweeps ?? (first ? 2 : 1),
        rounds: first ? this.opts.rounds ?? 3 : this.opts.rounds ?? 2,
        radius: first ? this.opts.radius ?? 8 : this.opts.radius ?? 3,
        fMax: this.opts.fMax
      });
      if (first && states.length > 1) {
        const keep = pruneGhostTracks(est);
        if (keep.length < states.length) {
          states = keep.map((i) => states[i]);
          tracks = keep.map((i, newId) => ({ id: newId, seedF: tracks[i].seedF, points: [] }));
          est = keep.map((i) => est[i]);
          this.states = states;
          this.tracks = tracks;
        }
      }
      let frameEnergy = 0;
      for (let i = 0; i < this.W; i++) frameEnergy += seg[i] * seg[i];
      const reconEnergy = reconstructionEnergy(states, this.W, this.sr);
      commitFrame(states, tracks, est, t, this.sr / this.W);
      const outTracks = est.map((e, k) => ({ id: k, f: e.f, a: e.a }));
      frames.push({
        t,
        tracks: outTracks,
        residualRatio: Math.max(0, 1 - reconEnergy / (frameEnergy + 1e-12))
      });
      const remaining = this.accLen - this.H;
      if (remaining > 0) this.acc.copyWithin(0, this.H, this.accLen);
      this.accLen = Math.max(0, remaining);
      this.frameIndex++;
      if (this.accLen < this.W) break;
    }
    return frames;
  }
  getTracks() {
    return this.tracks;
  }
};

// src/worklet/tracker.worklet.ts
var sr = typeof globalThis.sampleRate === "number" ? globalThis.sampleRate : 44100;
var GongTrackerProcessor = class extends AudioWorkletProcessor {
  constructor() {
    super();
    __publicField(this, "tracker");
    this.tracker = new StreamingTracker(sr, {
      window: 8192,
      hop: 2048,
      discoverWindow: 12288,
      maxK: 9,
      sweeps: 2
    });
  }
  process(inputs) {
    const input = inputs[0];
    const channel = input && input.length > 0 ? input[0] : null;
    if (channel && channel.length > 0) {
      const frames = this.tracker.push(channel);
      for (const frame of frames) {
        this.port.postMessage({ type: "frame", ...frame });
      }
    }
    return true;
  }
};
registerProcessor("gong-tracker", GongTrackerProcessor);
