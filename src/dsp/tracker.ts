/**
 * 分音追踪核心（纯 TypeScript，无 DOM 依赖，可同时跑在 Node 验收脚本、
 * Web Worker 与 AudioWorklet 打包产物中）。
 *
 * 方法：
 *  1. discoverSeeds：在一个响亮的早期长窗上做贪心减谱（RELAX-lite）——
 *     每轮取 Hann 窗 FFT 最强峰、抛物线插值 + 单分量 Gauss-Newton 精修频率，
 *     再把该分量（不加窗的时域正弦模型）从残差中减去。近拍的两个分音
 *     因此能被先后独立发现。
 *  2. trackPartials：逐帧（短窗、高重叠）对每条轨道做“顺序坐标精修”：
 *     固定其余分音的当前重建，对残差中的该分音做可分离最小二乘
 *     （频率非线性用 Gauss-Newton + 回溯线搜索，cos/sin 系数线性求解）。
 *     时域拟合不加分析窗——LS 直接估计帧内正弦的频率与幅度，
 *     帧长相对衰减时间常数很短，幅度近似帧中心振幅；多次扫描使近拍对分离。
 *     帧间用线性外推作种子，保持轨道身份。
 *  3. StreamingTracker：AudioWorklet 用的分块流式版本，算法完全相同。
 */

import { fftInPlace, hannWindow, parabolicShift, clamp } from './fft.js';

export interface Seed {
  f: number;
  a: number;
}

export interface TrackPoint {
  /** 帧中心时间（秒） */
  t: number;
  /** 该时刻估计瞬时频率 Hz */
  f: number;
  /** 该时刻估计振幅（与输入同尺度） */
  a: number;
  /**
   * 该帧是否不可信：近拍两音频率近到接近窗分辨率（物理上难以分辨）、
   * 振幅崩溃、或频率相对平滑外推发生跳变。拟合器默认剔除这些帧，
   * 但仍保留在轨道中供界面展示与逐时刻真值对照。
   */
  bad?: boolean;
}

export interface PartialTrack {
  id: number;
  /** 发现时的种子频率 */
  seedF: number;
  points: TrackPoint[];
}

export interface TrackResult {
  sr: number;
  hop: number;
  window: number;
  frameTimes: number[];
  seeds: Seed[];
  tracks: PartialTrack[];
  /** 每帧残差能量占比（追踪可信度参考） */
  frameResidualRatio: number[];
}

interface TrackState {
  f: number;
  c: number;
  s: number;
  hist: number[];
  /** 该轨道迄今最大帧振幅（质量门控用） */
  peakA: number;
  /** 最近一个可信帧的频率（丢失后用它做预测种子，防止外推 runaway） */
  goodF: number;
  /** 连续不可信帧数 */
  lost: number;
}

export interface RefineResult {
  f: number;
  c: number;
  s: number;
  a: number;
  rss: number;
}

const F_MIN = 45;
const F_MAX_DEFAULT = 11000;

/** 计算频率 freq 下、不加窗正弦基的线性最小二乘系数 c,s 与残差。
 *  RSS 用投影恒等式 rᵀr − (p·c + q·s)，单遍累加即可。 */
function solveTone(
  r: ArrayLike<number>,
  sr: number,
  freq: number,
): { c: number; s: number; rss: number; rEnergy: number } {
  const W = r.length;
  const alpha = (2 * Math.PI * freq) / sr;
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

export interface RefineOptions {
  /** 搜索初始半径 Hz（种子到局部极小的最大距离） */
  radius?: number;
  /** 模式搜索轮数（每轮半径 ×0.35） */
  rounds?: number;
  fMax?: number;
}

/**
 * 对残差信号 r 中的单个正弦分量做频率精修。
 * 模型：m[n] = c cos(2π f n/sr) + s sin(...)（不加窗）；
 * 给定 f 时 c,s 是线性 LS 解，轮廓 RSS(f) 光滑近二次。
 * 用“对称三点 + 二次插值顶点 + 逐轮收缩”的有界模式搜索求 RSS 最小，
 * 有界性保证轨道不会在干扰/弱尾时跳到别的分音。
 */
export function refineComponent(
  r: ArrayLike<number>,
  sr: number,
  fSeed: number,
  opts: RefineOptions = {},
): RefineResult {
  const radius0 = opts.radius ?? 5;
  const rounds = opts.rounds ?? 4;
  const fLo = F_MIN;
  const fHi = Math.min(opts.fMax ?? F_MAX_DEFAULT, sr * 0.46);
  const seed = clamp(fSeed, fLo, fHi);
  // 固定搜索括号：后续轮次即使以最优点为中心收缩，也不允许漂出该括号，
  // 防止近拍干扰下逐轮“走步”爬到相邻分音。
  const bracketLo = clamp(seed - radius0, fLo, fHi);
  const bracketHi = clamp(seed + radius0, fLo, fHi);
  let f = seed;
  let best: { c: number; s: number; rss: number } = solveTone(r, sr, f);

  let h = radius0;
  for (let round = 0; round < rounds; round++) {
    const fL = clamp(f - h, bracketLo, bracketHi);
    const fR = clamp(f + h, bracketLo, bracketHi);
    const mL = solveTone(r, sr, fL);
    const mR = solveTone(r, sr, fR);

    // 过 (f-h,mL),(f,best.rss),(f+h,mR) 的二次曲线顶点相对 f 的偏移
    const denom = mL.rss - 2 * best.rss + mR.rss;
    let fv = f;
    if (Math.abs(denom) > 1e-9) {
      const d = (0.5 * h * (mL.rss - mR.rss)) / denom;
      fv = clamp(f + clamp(d, -h, h), bracketLo, bracketHi);
    }
    const mv = solveTone(r, sr, fv);

    // 在四个候选里取最优（保证单调不降质）
    const candidates: Array<{ f: number; fit: { c: number; s: number; rss: number } }> = [
      { f, fit: best },
      { f: fL, fit: mL },
      { f: fR, fit: mR },
      { f: fv, fit: mv },
    ];
    candidates.sort((a, b) => a.fit.rss - b.fit.rss);
    const winner = candidates[0];
    f = winner.f;
    best = winner.fit;
    h *= 0.35;
  }

  return { f, c: best.c, s: best.s, a: Math.hypot(best.c, best.s), rss: best.rss };
}

/** 从残差中减去一个已拟合的不加窗正弦分量（原地）。 */
function subtractTone(
  res: Float64Array,
  sr: number,
  f: number,
  c: number,
  s: number,
): void {
  const W = res.length;
  const alpha = (2 * Math.PI * f) / sr;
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

/** 计算一帧内若干状态分量的重建能量。 */
function reconstructionEnergy(states: TrackState[], W: number, sr: number): number {
  let e = 0;
  for (const st of states) {
    if (st.c === 0 && st.s === 0) continue;
    const alpha = (2 * Math.PI * st.f) / sr;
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

export interface DiscoverOptions {
  /** 发现窗长（样本） */
  window?: number;
  /** 发现窗中心时间（秒），选在敲后不久的响亮段 */
  centerT?: number;
  maxK?: number;
  minRelPeak?: number;
  fMax?: number;
}

/**
 * 贪心减谱发现主要分音种子。返回按频率升序排列的种子（轨道身份由此固定）。
 */
export function discoverSeeds(
  samples: ArrayLike<number>,
  sr: number,
  opts: DiscoverOptions = {},
): Seed[] {
  const Wd = opts.window ?? 16384;
  const centerT = opts.centerT ?? 0.22;
  const maxK = opts.maxK ?? 12;
  const minRel = opts.minRelPeak ?? 0.035;
  const fMax = opts.fMax ?? F_MAX_DEFAULT;

  const W = Math.min(Wd, samples.length) & ~1;
  const center = Math.floor(centerT * sr);
  let start = center - (W >> 1);
  if (start < 0) start = 0;
  if (start + W > samples.length) start = Math.max(0, samples.length - W);

  const res = new Float64Array(W);
  for (let i = 0; i < W; i++) res[i] = samples[start + i];
  const w = hannWindow(W);

  let nfft = 1;
  while (nfft < W * 2) nfft <<= 1;

  const binLo = Math.max(1, Math.floor((F_MIN * nfft) / sr));
  const binHi = Math.min((nfft >> 1) - 1, Math.floor((fMax * nfft) / sr));

  const seeds: Seed[] = [];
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
    const fPeak = ((bestB + shift) * sr) / nfft;

    const refined = refineComponent(res, sr, fPeak, { radius: 10, rounds: 5, fMax });

    const dup = seeds.some((sd) => Math.abs(sd.f - refined.f) < 1.2);
    if (!dup) seeds.push({ f: refined.f, a: refined.a });
    subtractTone(res, sr, refined.f, refined.c, refined.s);
  }

  seeds.sort((a, b) => a.f - b.f);

  // 幽灵种子修剪：减谱残差的旁瓣/拍打伪峰常贴着强分音出现（频率差几 Hz、
  // 振幅不到强音的 35%）。真实近拍对振幅相当（比值 >0.5），不会被误删。
  const kept: Seed[] = [];
  const byStrength = [...seeds].sort((a, b) => b.a - a.a);
  for (const sd of byStrength) {
    const near = kept.find((k) => Math.abs(k.f - sd.f) < 6);
    if (near && sd.a < 0.35 * near.a) continue;
    // 同时与已保留的更强种子过近且更弱：丢弃（上面的 near 只查 kept，
    // kept 按强度顺序填充，所以 near 一定更强或同级）
    kept.push(sd);
  }
  kept.sort((a, b) => a.f - b.f);
  return kept;
}

export interface FrameRefineOptions {
  /** 顺序扫描遍数（近拍分离，默认 2） */
  sweeps?: number;
  /** 每个分量频率精修的模式搜索轮数（默认 3） */
  rounds?: number;
  /** 帧内频率搜索半径 Hz（默认 4，靠帧间预测种子） */
  radius?: number;
  fMax?: number;
}

/**
 * 对一帧做顺序坐标精修。states 为每条轨道的当前状态（原地更新）。
 * 返回与 states 同序的 {f,a}。
 */
export function refineFrame(
  seg: ArrayLike<number>,
  sr: number,
  states: TrackState[],
  opts: FrameRefineOptions = {},
): Array<{ f: number; a: number }> {
  const sweeps = opts.sweeps ?? 2;
  const rounds = opts.rounds ?? 3;
  const radius = opts.radius ?? 4;
  const fMax = opts.fMax ?? F_MAX_DEFAULT;
  const K = states.length;
  const W = seg.length;

  const x = new Float64Array(W);
  for (let n = 0; n < W; n++) x[n] = seg[n];

  const out: Array<{ f: number; a: number }> = new Array(K);

  for (let sweep = 0; sweep < sweeps; sweep++) {
    for (let k = 0; k < K; k++) {
      const st = states[k];
      // 预测种子：丢失轨道用最近可信频率；否则用最近两帧线性外推
      let seed = st.f;
      if (st.lost > 0 && st.goodF > 0) {
        seed = st.goodF;
      } else if (st.hist.length >= 2) {
        const n = st.hist.length;
        seed = st.f + (st.f - st.hist[n - 2]);
      }
      seed = clamp(seed, F_MIN, Math.min(fMax, sr * 0.46));

      // 残差 = 原帧 - 其余分量当前重建
      const r = new Float64Array(W);
      r.set(x);
      for (let l = 0; l < K; l++) {
        if (l === k) continue;
        const o = states[l];
        if (o.c === 0 && o.s === 0) continue;
        const alpha = (2 * Math.PI * o.f) / sr;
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

      const rr = refineComponent(r, sr, seed, { radius, rounds, fMax });
      st.f = rr.f;
      st.c = rr.c;
      st.s = rr.s;
      if (sweep === sweeps - 1) out[k] = { f: rr.f, a: rr.a };
    }
  }

  return out;
}

export interface TrackOptions extends FrameRefineOptions {
  /** 分析窗长（样本） */
  window?: number;
  /** 帧跳（样本） */
  hop?: number;
  discoverCenterT?: number;
  discoverWindow?: number;
  maxK?: number;
  minRelPeak?: number;
  /** 只保留中心时间在 [tMin,tMax] 内的帧（秒） */
  tMin?: number;
  tMax?: number;
}

/**
 * 首帧后修剪幽灵轨道：按首帧振幅从强到弱处理，若某轨道与一条已保留的
 * 更强轨道频率相距 < mergeHz 且振幅不足其 ratio，则判为减谱伪峰删除。
 * 真实近拍对振幅相当（比值通常 >0.6），不会被删。返回保留的旧索引（升序）。
 */
export function pruneGhostTracks(
  est: Array<{ f: number; a: number }>,
  mergeHz = 7,
  ratio = 0.45,
): number[] {
  const order = est.map((_, i) => i).sort((i, j) => est[j].a - est[i].a);
  const keptIdx: number[] = [];
  const keep = new Array<boolean>(est.length).fill(false);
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
  return keep.map((k, i) => (k ? i : -1)).filter((i) => i >= 0).sort((a, b) => a - b);
}

/**
 * 把一帧的估计结果按质量门控写入状态/轨道，并给每个点打 bad 标记：
 *  - 振幅相对自身峰值过低（弱尾/崩溃）；
 *  - 频率相对最近两可信帧的线性外推跳变 > 3Hz（身份被邻音夺走；
 *    密帧下真实滑音每帧移动 <1.5Hz）；
 *  - 与另一条轨道的频率近到接近分析窗分辨率（近拍合并区，不可分辨）。
 * bad 帧不进拟合；但只要振幅健康，仍更新频率历史（避免首帧偏差造成
 * 历史冻结的正反馈），只有振幅崩溃才把种子回退到最近好频率。
 */
function commitFrame(
  states: TrackState[],
  tracks: PartialTrack[],
  est: Array<{ f: number; a: number }>,
  t: number,
  resolutionHz: number,
): void {
  const K = states.length;
  // 近拍合并区阈值：约 1.1 倍窗分辨率（W=8192@44.1k 时 ≈5.9Hz）。
  // 间隔小于此值时短窗 LS 的频率/幅度会互相牵引，这些帧只作展示、
  // 不进拟合——拟合只用分离充分的段落（滑音关系是线性的，无需合并区）。
  const dAmb = clamp(resolutionHz * 1.1, 4.5, 9);
  const near = new Array<boolean>(K).fill(false);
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

    // 频率跳变检测（需要两帧以上可信历史才能估趋势）
    let jumpBad = false;
    if (st.hist.length >= 2) {
      const n = st.hist.length;
      const pred = st.hist[n - 1] + (st.hist[n - 1] - st.hist[n - 2]);
      jumpBad = Math.abs(est[k].f - pred) > 3.0;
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

/** 离线整段追踪：发现种子 → 逐帧精修 → 组装轨道。 */
export function trackPartials(
  samples: ArrayLike<number>,
  sr: number,
  opts: TrackOptions = {},
): TrackResult {
  const W = opts.window ?? 8192;
  const H = opts.hop ?? 1024; // 23ms 密帧：近拍轨道靠帧间连续性锁定身份
  const seeds = discoverSeeds(samples, sr, {
    window: opts.discoverWindow ?? 16384,
    centerT: opts.discoverCenterT ?? 0.22,
    maxK: opts.maxK ?? 12,
    minRelPeak: opts.minRelPeak ?? 0.035,
    fMax: opts.fMax,
  });

  let K = seeds.length;
  let states: TrackState[] = seeds.map((sd) => ({
    f: sd.f, c: 0, s: 0, hist: [], peakA: 0, goodF: sd.f, lost: 0,
  }));
  let tracks: PartialTrack[] = seeds.map((sd, id) => ({ id, seedF: sd.f, points: [] }));
  const frameTimes: number[] = [];
  const frameResidualRatio: number[] = [];

  const L = samples.length;
  const tMin = opts.tMin ?? 0;
  const tMax = opts.tMax ?? Infinity;

  for (let c = W >> 1; c + (W >> 1) <= L; c += H) {
    const t = c / sr;
    if (t < tMin) continue;
    if (t > tMax) break;
    const start = c - (W >> 1);
    const seg = new Float32Array(W);
    for (let i = 0; i < W; i++) seg[i] = samples[start + i];

    const firstFrame = frameTimes.length === 0;
    let est = refineFrame(seg, sr, states, {
      // 首帧冷启动（邻音系数为 0）用 2 遍扫描 + 较多搜索轮；
      // 后续帧用前一帧温暖重建扣除邻音，1 遍扫描 + 1 轮二次插值即可。
      sweeps: opts.sweeps ?? (firstFrame ? 2 : 1),
      rounds: firstFrame ? (opts.rounds ?? 3) : (opts.rounds ?? 2),
      radius: firstFrame ? (opts.radius ?? 8) : (opts.radius ?? 3),
      fMax: opts.fMax,
    });

    // 首帧后修剪幽灵轨道（用首帧真实振幅/频率）
    if (firstFrame && K > 1) {
      const keep = pruneGhostTracks(est);
      if (keep.length < K) {
        states = keep.map((i) => states[i]);
        tracks = keep.map((i, newId) => ({ id: newId, seedF: tracks[i].seedF, points: [] as TrackPoint[] }));
        est = keep.map((i) => est[i]);
        K = states.length;
      }
    }

    frameTimes.push(t);
    let frameEnergy = 0;
    for (let i = 0; i < W; i++) frameEnergy += seg[i] * seg[i];
    const reconEnergy = reconstructionEnergy(states, W, sr);
    frameResidualRatio.push(Math.max(0, 1 - reconEnergy / (frameEnergy + 1e-12)));

    commitFrame(states, tracks, est, t, sr / W);
  }

  return { sr, hop: H, window: W, frameTimes, seeds, tracks, frameResidualRatio };
}

export interface StreamFrame {
  t: number;
  tracks: Array<{ id: number; f: number; a: number }>;
  residualRatio: number;
}

export interface StreamingOptions extends FrameRefineOptions {
  window?: number;
  hop?: number;
  discoverWindow?: number;
  maxK?: number;
  minRelPeak?: number;
}

/**
 * 流式追踪器（AudioWorklet 与分块测试共用）。
 * 累积样本直到发现窗长度 → discoverSeeds；之后按滑动窗每 H 个新样本出一帧。
 */
export class StreamingTracker {
  private sr: number;
  private W: number;
  private H: number;
  private acc: Float32Array = new Float32Array(0);
  private accLen = 0;
  private states: TrackState[] | null = null;
  private tracks: PartialTrack[] = [];
  private frameIndex = 0;
  private discoverWindow: number;
  private opts: StreamingOptions;

  constructor(sr: number, opts: StreamingOptions = {}) {
    this.sr = sr;
    this.W = opts.window ?? 8192;
    this.H = opts.hop ?? 1024;
    this.discoverWindow = opts.discoverWindow ?? 16384;
    this.opts = opts;
  }

  get ready(): boolean {
    return this.states !== null;
  }

  get seedCount(): number {
    return this.states?.length ?? 0;
  }

  /** 送入一个采样块，返回本次产生的所有新帧。 */
  push(block: Float32Array): StreamFrame[] {
    const need = this.accLen + block.length;
    let buf: Float32Array;
    if (this.acc.length >= need) {
      buf = this.acc;
    } else {
      buf = new Float32Array(Math.max(need, this.acc.length * 2));
      buf.set(this.acc.subarray(0, this.accLen), 0);
      this.acc = buf;
    }
    buf.set(block, this.accLen);
    this.accLen = need;

    const frames: StreamFrame[] = [];

    if (!this.states) {
      if (this.accLen < this.discoverWindow) return frames;
      const discSeg = this.acc.subarray(0, this.discoverWindow);
      const seeds = discoverSeeds(discSeg, this.sr, {
        window: this.discoverWindow,
        centerT: this.discoverWindow / 2 / this.sr,
        maxK: this.opts.maxK ?? 12,
        minRelPeak: this.opts.minRelPeak ?? 0.035,
        fMax: this.opts.fMax,
      });
      this.states = seeds.map((sd) => ({
        f: sd.f, c: 0, s: 0, hist: [], peakA: 0, goodF: sd.f, lost: 0,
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
        rounds: first ? (this.opts.rounds ?? 3) : (this.opts.rounds ?? 2),
        radius: first ? (this.opts.radius ?? 8) : (this.opts.radius ?? 3),
        fMax: this.opts.fMax,
      });

      // 首帧后修剪幽灵轨道
      if (first && states.length > 1) {
        const keep = pruneGhostTracks(est);
        if (keep.length < states.length) {
          states = keep.map((i) => states![i]);
          tracks = keep.map((i, newId) => ({ id: newId, seedF: tracks[i].seedF, points: [] as TrackPoint[] }));
          est = keep.map((i) => est[i]);
          this.states = states;
          this.tracks = tracks;
        }
      }

      let frameEnergy = 0;
      for (let i = 0; i < this.W; i++) frameEnergy += seg[i] * seg[i];
      const reconEnergy = reconstructionEnergy(states, this.W, this.sr);

      commitFrame(states, tracks, est, t, this.sr / this.W);

      const outTracks: Array<{ id: number; f: number; a: number }> =
        est.map((e, k) => ({ id: k, f: e.f, a: e.a }));
      frames.push({
        t,
        tracks: outTracks,
        residualRatio: Math.max(0, 1 - reconEnergy / (frameEnergy + 1e-12)),
      });

      const remaining = this.accLen - this.H;
      if (remaining > 0) this.acc.copyWithin(0, this.H, this.accLen);
      this.accLen = Math.max(0, remaining);
      this.frameIndex++;
      if (this.accLen < this.W) break;
    }

    return frames;
  }

  getTracks(): PartialTrack[] {
    return this.tracks;
  }
}
