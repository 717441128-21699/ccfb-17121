/**
 * 滑音关系拟合（Web Worker / Node 共用）。
 *
 * 对一条追踪轨道 (t_i, f_i, a_i)：
 *  1. 用高崩溃点稳健回归拟合振幅衰减包络 ln a(t) = ln C - t/tau_e
 *     （Theil-Sen 中位斜率 + MAD 剔除 + 内点 OLS），把帧振幅换算成
 *     “敲击峰值尺度”的无量纲归一化振幅 x_i = a_i / C，使 x(0)=1、
 *     衰减到 0 —— 与合成/物理模型里的 env(t) 同尺度，
 *     从而滑音系数 g 不随分析窗长、绝对增益、轻/重力度变化。
 *  2. 质量门控：x 过低的弱尾帧不进拟合；近拍交叉/身份重锁产生的
 *     成段高杠杆错误帧由 Theil-Sen 稳健回归自动剔除。
 *  3. 对 f_i = f0 + m·x_i 做同样的稳健直线拟合，得到本来音高 f0
 *     （x→0 截距）与斜率 m；滑音系数 g = m / f0。
 *     g>0 下滑（虎音锣），g<0 上翘（奉锣）。
 */

import type { PartialTrack, TrackPoint } from './tracker.js';
import { median, quantile, clamp } from './fft.js';

export type GlideDirection = 'down' | 'up' | 'flat';

export interface GlideFit {
  trackId: number;
  seedF: number;
  /** 本来音高（振幅→0）Hz */
  f0: number;
  /** 滑音系数（相对斜率，无量纲）：f = f0*(1 + g*x) */
  glide: number;
  /** 方向：down = 越响越高、衰减往下滑（虎音）；up = 衰减往上翘（奉锣） */
  direction: GlideDirection;
  /** 峰值处总滑音幅度（音分，带符号）= 1200 log2(1+g) */
  totalCents: number;
  /** 振幅包络时间常数（秒） */
  tauEnv: number;
  /** 拟合使用的点数 */
  nUsed: number;
  /** 轨道总点数 */
  nPoints: number;
  /** 拟合残差 RMS（音分，仅在保留点上） */
  residualCentsRms: number;
  /** 决定系数（保留点） */
  r2: number;
  /** 斜率的标准误（Hz/单位 x），用于显著性 */
  slopeSe: number;
  /** 门控阈值（x 下限） */
  xGate: number;
  /** 该轨道是否可信（点数足够、斜率显著） */
  reliable: boolean;
  /** 参与拟合的点（供绘图） */
  usedPoints: TrackPoint[];
  /** 与 usedPoints 同序的归一化振幅 x（供 f-x 散点图） */
  xUsed: number[];
  /** 被门控/稳健剔除的点（供绘图与诊断） */
  rejectedPoints: TrackPoint[];
  /** 拟合直线在各 used x 上的预测频率（与 usedPoints 同序） */
  fittedF: number[];
}

export interface FitOptions {
  /** 振幅门限：x < xGate 的弱尾帧不参与拟合（默认 0.08） */
  xGate?: number;
  /** 振幅峰值分位数（抗单帧尖峰，默认 0.98） */
  peakQuantile?: number;
  /** 硬剔除阈值（×MAD sigma，默认 2.5：近拍边界污染帧需较紧剔除） */
  rejectK?: number;
  /** 方向判定的最小 |g|（低于视为 flat，默认 0.0012 ≈ 2 音分） */
  minGlide?: number;
  /** 最少有效点数 */
  minPoints?: number;
}

interface RobustLineResult {
  intercept: number;
  slope: number;
  /** 每个输入点是否为最终保留的内点 */
  inlier: boolean[];
  /** 稳健残差尺度 */
  sigma: number;
  /** 最终直线下的全量残差（与输入同序） */
  resid: number[];
  /** 内点上的斜率标准误 */
  slopeSe: number;
  /** 内点 R² */
  r2: number;
}

function wlsSolve(xs: number[], ys: number[], w: number[]): { intercept: number; slope: number } {
  let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < xs.length; i++) {
    const wi = w[i];
    sw += wi;
    sx += wi * xs[i];
    sy += wi * ys[i];
    sxx += wi * xs[i] * xs[i];
    sxy += wi * xs[i] * ys[i];
  }
  const det = sw * sxx - sx * sx;
  if (Math.abs(det) < 1e-15) return { intercept: ys.reduce((a, b) => a + b, 0) / Math.max(1, ys.length), slope: 0 };
  const slope = (sw * sxy - sx * sy) / det;
  const intercept = (sy - slope * sx) / sw;
  return { intercept, slope };
}

/**
 * 高崩溃点一元稳健直线：
 *  Theil-Sen 中位成对斜率初始化（崩溃点约 29%，对成段高杠杆离群
 *  —— 如近拍交叉后的身份重锁帧 —— 不敏感）→ MAD 尺度硬剔除 →
 *  保留点 OLS 精修，剔除/重拟合两轮。
 */
function robustLine(
  xs: number[],
  ys: number[],
  opts: { rejectK?: number; minInliers?: number } = {},
): RobustLineResult {
  const n = xs.length;
  const rejectK = opts.rejectK ?? 2.5;
  const minInliers = opts.minInliers ?? 6;

  let intercept: number;
  let slope: number;

  if (n >= 12) {
    const slopes: number[] = [];
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = xs[j] - xs[i];
        if (Math.abs(dx) > 1e-12) slopes.push((ys[j] - ys[i]) / dx);
      }
    }
    slope = median(slopes);
    intercept = median(ys.map((y, i) => y - slope * xs[i]));
  } else {
    const ols = wlsSolve(xs, ys, xs.map(() => 1));
    slope = ols.slope;
    intercept = ols.intercept;
  }

  let resid = ys.map((y, i) => y - (intercept + slope * xs[i]));
  let medR = median(resid);
  let mad = median(resid.map((r) => Math.abs(r - medR)));
  let sigma = Math.max(1e-9, 1.4826 * mad);
  let inlier = resid.map((r) => Math.abs(r - medR) <= rejectK * sigma);
  if (inlier.filter(Boolean).length < minInliers) {
    inlier = resid.map((r) => Math.abs(r - medR) <= 5 * sigma);
  }

  for (let round = 0; round < 2; round++) {
    const idx = inlier.map((k, i) => (k ? i : -1)).filter((i) => i >= 0);
    const xi = idx.map((i) => xs[i]);
    const yi = idx.map((i) => ys[i]);
    const fit = wlsSolve(xi, yi, xi.map(() => 1));
    intercept = fit.intercept;
    slope = fit.slope;
    resid = ys.map((y, i) => y - (intercept + slope * xs[i]));
    const inResid = idx.map((i) => resid[i]);
    medR = median(inResid);
    mad = median(inResid.map((r) => Math.abs(r - medR)));
    sigma = Math.max(1e-9, 1.4826 * mad);
    const next = resid.map((r) => Math.abs(r - medR) <= rejectK * sigma);
    if (next.filter(Boolean).length >= minInliers) inlier = next;
  }

  // 最终统计（内点）
  const idx = inlier.map((k, i) => (k ? i : -1)).filter((i) => i >= 0);
  const xi = idx.map((i) => xs[i]);
  const yi = idx.map((i) => ys[i]);
  const fit = wlsSolve(xi, yi, xi.map(() => 1));
  intercept = fit.intercept;
  slope = fit.slope;
  const k = idx.length;
  let rss = 0;
  const yMean = yi.reduce((a, b) => a + b, 0) / Math.max(1, k);
  let ssTot = 0;
  for (let p = 0; p < k; p++) {
    const r = yi[p] - (intercept + slope * xi[p]);
    rss += r * r;
    ssTot += (yi[p] - yMean) ** 2;
  }
  const xMean = xi.reduce((a, x) => a + x, 0) / Math.max(1, k);
  const sxx = xi.reduce((a, x) => a + (x - xMean) ** 2, 0);
  const sigma2 = rss / Math.max(1, k - 2);
  const slopeSe = Math.sqrt(sigma2 / Math.max(1e-12, sxx));
  const r2 = ssTot > 1e-12 ? Math.max(0, 1 - rss / ssTot) : 0;
  const fullResid = ys.map((y, i) => y - (intercept + slope * xs[i]));

  return { intercept, slope, inlier, sigma, resid: fullResid, slopeSe, r2 };
}

/** 对数振幅包络稳健拟合：ln a = ln C - t/tau。返回 C 与 tau。 */
function fitEnvelopeTime(points: TrackPoint[]): { C: number; tau: number } {
  const ts = points.map((p) => p.t);
  const la = points.map((p) => Math.log(Math.max(p.a, 1e-12)));
  const rl = robustLine(ts, la, { rejectK: 3.5, minInliers: 10 });
  const C = Math.exp(clamp(rl.intercept, -40, 40));
  const tau = rl.slope < -1e-6 ? -1 / rl.slope : 100;
  return { C, tau };
}

export function fitGlide(track: PartialTrack, opts: FitOptions = {}): GlideFit | null {
  const xGate = opts.xGate ?? 0.08;
  const peakQ = opts.peakQuantile ?? 0.98;
  const minPoints = opts.minPoints ?? 12;
  const minGlide = opts.minGlide ?? 0.0012;

  const pts = track.points;
  if (pts.length < 8) return null;

  // 振幅峰值尺度（高分位，抗尖峰）
  const peakA = quantile(
    pts.map((p) => p.a),
    peakQ,
  );
  if (!(peakA > 1e-9)) return null;

  // 时间包络拟合给出 t=0 尺度的振幅 C（比“帧内峰值”更贴近敲击峰值，
  // 且对第一帧窗偏移不敏感）；用 C 归一化得到与物理 env 同尺度的 x。
  // 只用振幅仍在峰值 15% 以上的帧做包络拟合，稳健回归再剔除晚期异常帧。
  const envClean = pts.filter((p) => p.a > 1e-9 && p.a >= 0.15 * peakA && !p.bad);
  const envSource = envClean.length >= 10 ? envClean : pts.filter((p) => p.a > 1e-9 && !p.bad);
  const env = fitEnvelopeTime(envSource);
  const C = clamp(env.C, peakA * 0.6, peakA * 4); // 防止极端拟合把 C 拉飞
  const tauEnv = env.tau;

  const normX = pts.map((p) => clamp(p.a / C, 0, 1.25));

  // 弱尾剔除 + 追踪置信标记：x 过低或被追踪器判为不可信（近拍合并/跳变）
  // 的帧不进拟合——这些时刻物理上不可分辨或估计已被邻音夺走。
  const candidateIdx: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    if (!pts[i].bad && normX[i] >= xGate && pts[i].a > 1e-9) candidateIdx.push(i);
  }
  // 若门控后太少（衰减极快），放宽到一半门限
  let gateUsed = xGate;
  if (candidateIdx.length < minPoints) {
    gateUsed = xGate * 0.5;
    candidateIdx.length = 0;
    for (let i = 0; i < pts.length; i++) {
      if (!pts[i].bad && normX[i] >= gateUsed) candidateIdx.push(i);
    }
  }
  if (candidateIdx.length < Math.min(6, minPoints)) return null;

  const xs = candidateIdx.map((i) => normX[i]);
  const ys = candidateIdx.map((i) => pts[i].f);

  const rl = robustLine(xs, ys, {
    rejectK: opts.rejectK ?? 2.5,
    minInliers: Math.min(minPoints, candidateIdx.length),
  });

  const f0 = rl.intercept;
  const m = rl.slope;
  if (!(f0 > 20 && f0 < 20000)) return null;
  const glide = m / f0;

  const direction: GlideDirection =
    glide > minGlide && Math.abs(m) > 2.5 * rl.slopeSe ? 'down'
    : glide < -minGlide && Math.abs(m) > 2.5 * rl.slopeSe ? 'up'
    : 'flat';

  const totalCents = 1200 * Math.log2(1 + glide);

  const usedCandidatePos = rl.inlier.map((ok, pos) => (ok ? pos : -1)).filter((pos) => pos >= 0);
  const usedSet = new Set(usedCandidatePos.map((pos) => candidateIdx[pos]));
  const usedPoints = usedCandidatePos.map((pos) => pts[candidateIdx[pos]]);
  const xUsed = usedCandidatePos.map((pos) => xs[pos]);
  const rejectedPoints = pts.filter((_, i) => !usedSet.has(i));
  const fittedF = usedCandidatePos.map((pos) => f0 + m * xs[pos]);

  const residualCentsRms =
    Math.sqrt(
      usedCandidatePos.reduce((a, pos) => a + rl.resid[pos] ** 2, 0) /
        Math.max(1, usedCandidatePos.length),
    ) * (1200 / (Math.LN2 * f0));

  const reliable =
    usedPoints.length >= minPoints &&
    rl.r2 > 0.55 &&
    residualCentsRms < 25 &&
    direction !== 'flat';

  return {
    trackId: track.id,
    seedF: track.seedF,
    f0,
    glide,
    direction,
    totalCents,
    tauEnv,
    nUsed: usedPoints.length,
    nPoints: pts.length,
    residualCentsRms,
    r2: rl.r2,
    slopeSe: rl.slopeSe,
    xGate: gateUsed,
    reliable,
    usedPoints,
    xUsed,
    rejectedPoints,
    fittedF,
  };
}

export interface TakeFit {
  /** 录音标识 */
  takeId: string;
  /** 力度标签（轻/中/重/未知） */
  velocityLabel: string;
  /** 该次录音各轨道的拟合 */
  fits: GlideFit[];
  /** 分析耗时 ms */
  elapsedMs: number;
  /** 追踪结果（绘图用） */
  tracks: PartialTrack[];
  sr: number;
}

/**
 * 多力度录音融合：把多次敲击中“同一分音”的拟合系数对齐后取稳健中心。
 * 分音对齐按 f0 邻近（容忍 1.5%）匹配。
 */
export interface FusedPartial {
  /** 融合后的本来音高 Hz（各次 f0 的中位） */
  f0: number;
  /** 融合滑音系数（中位） */
  glide: number;
  direction: GlideDirection;
  /** 各次录音对该分音的 glide 估计 */
  glidePerTake: number[];
  /** 各次录音对该分音的 f0 估计 */
  f0PerTake: number[];
  /** 系数一致性：相对极差（max-min)/|median|，越小越一致 */
  spread: number;
  /** 方向是否全部一致 */
  directionConsistent: boolean;
  /** 参与融合的录音数 */
  takeCount: number;
  /** 代表性拟合（用于绘图/建议） */
  representative: GlideFit | null;
}

export function fuseTakes(takes: TakeFit[]): FusedPartial[] {
  if (takes.length === 0) return [];
  const base = takes[0].fits.filter((f) => f.reliable).sort((a, b) => a.f0 - b.f0);
  const fused: FusedPartial[] = [];

  for (const bf of base) {
    const f0PerTake: number[] = [bf.f0];
    const glidePerTake: number[] = [bf.glide];
    const reps: GlideFit[] = [bf];
    const dirs: GlideDirection[] = [bf.direction];

    for (let ti = 1; ti < takes.length; ti++) {
      const cand = takes[ti].fits
        .filter((f) => f.reliable)
        .map((f) => ({ f, d: Math.abs(f.f0 - bf.f0) / bf.f0 }))
        .filter((x) => x.d < 0.015)
        .sort((a, b) => a.d - b.d);
      if (cand.length > 0) {
        f0PerTake.push(cand[0].f.f0);
        glidePerTake.push(cand[0].f.glide);
        reps.push(cand[0].f);
        dirs.push(cand[0].f.direction);
      }
    }

    const f0Med = median(f0PerTake);
    const gMed = median(glidePerTake);
    const gAbs = Math.abs(gMed) || 1e-6;
    const spread = (Math.max(...glidePerTake) - Math.min(...glidePerTake)) / gAbs;
    const directionConsistent = dirs.every((d) => d === dirs[0]) && dirs[0] !== 'flat';
    fused.push({
      f0: f0Med,
      glide: gMed,
      direction: gMed > 0 ? 'down' : gMed < 0 ? 'up' : 'flat',
      glidePerTake,
      f0PerTake,
      spread,
      directionConsistent,
      takeCount: f0PerTake.length,
      representative: reps.sort((a, b) => b.nUsed - a.nUsed)[0],
    });
  }
  return fused.sort((a, b) => a.f0 - b.f0);
}

/** 取锣的“主分音”：最低频且方向明确的融合分音（基音）。 */
export function principalPartial(fused: FusedPartial[]): FusedPartial | null {
  const valid = fused.filter((p) => p.direction !== 'flat');
  if (valid.length === 0) return fused[0] ?? null;
  return valid[0];
}
