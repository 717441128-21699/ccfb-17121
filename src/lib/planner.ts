import type { RenderPlan, ScoredFrame } from '../types';

/**
 * 变密度抽帧规划器。
 *
 * 两段式:
 * 1. 由 effectiveScore 经累积分布逆映射得到初始「输出帧 -> 源帧」表,
 *    高分片段(喂叶/蜕皮/上蔟)密度高、倍速慢;眠期与夜里密度低、被跳过;
 * 2. 在输出域计算每 2 秒窗口的倍速包络,对相邻窗口做几何均值约束,
 *    强制相邻窗口倍速比 ≤ 2(对应「相邻两秒倍速差不超过一倍」),
 *    再线性插值回逐帧速度、保持总和不变地积分重建映射。
 * 重建只改变速度形状不改变总位移,所以成片帧数/时长始终精确。
 */

export interface PlannerOptions {
  targetDurationSec: number;
  outputFps: number;
  /** 最低密度相对值:眠期也不会被无限快进,保证全程可回溯 */
  epsilon?: number;
  /** 单次抽帧最大源帧间隔(模拟分钟),避免跳过整段事件 */
  maxSourceStep?: number;
  /** 速度约束:相邻两秒窗口倍速比上限 */
  maxWindowSpeedRatio?: number;
  /** 包络约束最大迭代轮数 */
  maxEnvelopeIterations?: number;
  /** 密度幂:>1 进一步压低低分(眠期/夜里)片段的采样密度 */
  densityPower?: number;
  /** 可选:语义级静止判定(基于标注),命中的源帧按步长配额大间隔采样 */
  isStaticFrame?: (frame: number) => boolean;
}

const DEFAULTS = {
  epsilon: 0.01,
  maxSourceStep: 240,
  maxWindowSpeedRatio: 2.0,
  maxEnvelopeIterations: 400,
  /** 密度幂:>1 进一步压低低分(眠期/夜里)片段的采样密度 */
  densityPower: 2.0,
};

/** 由密度累积分布逆映射生成输出帧->源帧表 */
function inverseCdfMap(density: number[], outFrameCount: number, maxStep: number): number[] {
  const n = density.length;
  const cum = new Array<number>(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += density[i];
    cum[i] = acc;
  }
  const total = Math.max(acc, 1e-9);
  const map = new Array<number>(outFrameCount);
  let src = 0;
  let prev = 0;
  for (let k = 0; k < outFrameCount; k++) {
    const target = (k / Math.max(1, outFrameCount - 1)) * total;
    while (src < n - 1 && cum[src] < target) src++;
    let f = src;
    if (src > 0) {
      const c0 = cum[src - 1];
      const c1 = cum[src];
      const t = c1 > c0 ? (target - c0) / (c1 - c0) : 0;
      f = src - 1 + t;
    }
    let rounded = Math.round(f);
    rounded = Math.max(prev, Math.min(n - 1, rounded));
    rounded = Math.min(rounded, prev + maxStep);
    map[k] = rounded;
    prev = rounded;
  }
  map[outFrameCount - 1] = n - 1;
  return map;
}

/** 计算相邻两秒窗口的倍速比最大值(源帧/输出帧即倍速的等比例量) */
export function maxAdjacentWindowSpeedRatio(map: number[], outputFps: number): number {
  const windowSize = 2 * outputFps;
  const windowCount = Math.floor(map.length / windowSize);
  if (windowCount < 2) return 1;
  const speeds = new Array<number>(windowCount);
  for (let j = 0; j < windowCount; j++) {
    const a = j * windowSize;
    const b = Math.min(map.length - 1, a + windowSize);
    speeds[j] = Math.max(1e-9, (map[b] - map[a]) / (b - a));
  }
  let worst = 1;
  for (let j = 1; j < windowCount; j++) {
    const ratio = Math.max(speeds[j] / speeds[j - 1], speeds[j - 1] / speeds[j]);
    if (ratio > worst) worst = ratio;
  }
  return worst;
}

/**
 * 对窗口速度包络做相邻比约束。对每一对超界窗口,在「保持两者之和不变」
 * 的前提下把它们拉到刚好等于比值上限,迭代直到全部满足。
 */
function constrainEnvelope(windowSpeeds: number[], maxRatio: number, maxIter: number): number[] {
  const w = windowSpeeds.map((v) => (Number.isFinite(v) && v > 0 ? v : 1e-6));
  for (let iter = 0; iter < maxIter; iter++) {
    let worstPair = -1;
    let worstRatio = 1;
    for (let j = 1; j < w.length; j++) {
      const r = Math.max(w[j] / w[j - 1], w[j - 1] / w[j]);
      if (Number.isFinite(r) && r > worstRatio) {
        worstRatio = r;
        worstPair = j;
      }
    }
    if (worstPair < 0 || worstRatio <= maxRatio) break;
    const j = worstPair;
    const hi = Math.max(w[j - 1], w[j]);
    const lo = Math.min(w[j - 1], w[j]);
    const sum = hi + lo;
    // hi'/lo' = maxRatio 且 hi'+lo' = sum
    const newLo = Math.max(1e-6, sum / (maxRatio + 1));
    const newHi = newLo * maxRatio;
    if (w[j - 1] >= w[j]) {
      w[j - 1] = newHi;
      w[j] = newLo;
    } else {
      w[j - 1] = newLo;
      w[j] = newHi;
    }
  }
  return w;
}

/** 由逐帧速度积分重建单调源帧映射,总位移严格等于源帧跨度 */
function rebuildMap(perFrameSpeed: number[], sourceSpan: number, maxStep: number): number[] {
  const L = perFrameSpeed.length;
  let sum = 0;
  for (const v of perFrameSpeed) sum += v;
  const scale = sourceSpan / Math.max(1e-9, sum);
  const map = new Array<number>(L);
  map[0] = 0;
  let acc = 0;
  let prev = 0;
  for (let k = 1; k < L; k++) {
    acc += perFrameSpeed[k] * scale;
    let rounded = Math.round(acc);
    rounded = Math.max(prev, Math.min(sourceSpan, rounded));
    rounded = Math.min(rounded, prev + maxStep);
    map[k] = rounded;
    prev = rounded;
  }
  map[L - 1] = sourceSpan;
  return map;
}

/** 逐帧步长速度,首帧沿用第二帧,避免除零/NaN */
function stepSpeeds(map: number[]): number[] {
  const L = map.length;
  const speeds = new Array<number>(L);
  for (let k = 1; k < L; k++) speeds[k] = Math.max(1e-9, map[k] - map[k - 1]);
  speeds[0] = speeds[1] ?? 1;
  return speeds;
}

export function planSampling(scored: ScoredFrame[], options: PlannerOptions): RenderPlan {
  const opts = { ...DEFAULTS, ...options };
  const n = scored.length;
  if (n < 2) throw new Error('源帧数量不足以规划抽帧');
  const outFrameCount = Math.round(opts.targetDurationSec * opts.outputFps);
  const windowSize = 2 * opts.outputFps;

  // 采样密度由生效分数经幂曲线映射。
  const baseDensity = scored.map((s) =>
    opts.epsilon + (1 - opts.epsilon) * Math.pow(s.effectiveScore, opts.densityPower),
  );
  let map: number[];
  let staticSourceCount = 0;
  const targetCut = 0.35;
  if (opts.isStaticFrame) {
    // 步长配额采样:沿单一时间轴为每个输出帧选源帧,
    // 落在静态区时用大步长(少留帧)、活动区用小步长(多留帧)。
    // 先按「每源帧权重」累积:静态帧权重 smallStep、活动帧权重 largeStep,
    // 输出帧在权重轴上等间隔分布,逆推回源帧号 → 精确控制两类时段的留帧比例。

    staticSourceCount = Array.from({ length: n }, (_, i) => i).filter(opts.isStaticFrame).length;
    const activeSourceCount = n - staticSourceCount;
    const staticSourceRatio = staticSourceCount / n;
    const targetStaticOut = outFrameCount * staticSourceRatio * targetCut;
    const targetActiveOut = outFrameCount - targetStaticOut;
    // 权重 = 每源帧占用的「输出轴长度」:静态帧 w_s、活动帧 w_a
    const wStatic = targetStaticOut / Math.max(1, staticSourceCount);
    const wActive = targetActiveOut / Math.max(1, activeSourceCount);
    const weight = new Float64Array(n);
    let totalW = 0;
    for (let i = 0; i < n; i++) {
      weight[i] = opts.isStaticFrame(i) ? wStatic : wActive;
      totalW += weight[i];
    }
    const cum = new Float64Array(n);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc += weight[i];
      cum[i] = acc;
    }
    map = new Array<number>(outFrameCount);
    let cursor = 0;
    for (let k = 0; k < outFrameCount; k++) {
      const target = (k / Math.max(1, outFrameCount - 1)) * totalW;
      while (cursor < n - 1 && cum[cursor] < target) cursor++;
      map[k] = cursor;
    }
    map[0] = 0;
    map[outFrameCount - 1] = n - 1;
  } else {
    map = inverseCdfMap(baseDensity, outFrameCount, opts.maxSourceStep);
  }

  // ---- 速度包络约束 ----
  const windowCount = Math.floor(outFrameCount / windowSize);
  if (windowCount >= 2 && !opts.isStaticFrame) {
    // 无标注路径:对速度包络做约束并积分重建,保证相邻两秒倍速差 ≤ 2。
    const rawWindowSpeeds = new Array<number>(windowCount);
    for (let j = 0; j < windowCount; j++) {
      const a = j * windowSize;
      const b = a + windowSize;
      rawWindowSpeeds[j] = Math.max(1e-6, (map[b] - map[a]) / windowSize);
    }
    const finalWindow = constrainEnvelope(
      rawWindowSpeeds,
      opts.maxWindowSpeedRatio,
      opts.maxEnvelopeIterations,
    ).map((v) => (Number.isFinite(v) && v > 0 ? v : 1e-6));
    // 窗口速度线性插值回逐帧速度(边界窗口向外延用端值),天然连续无台阶
    const perFrame = new Array<number>(outFrameCount);
    for (let k = 0; k < outFrameCount; k++) {
      const centerPos = k / windowSize - 0.5;
      const j0raw = Math.floor(centerPos);
      if (j0raw >= windowCount - 1) {
        perFrame[k] = finalWindow[windowCount - 1];
      } else if (j0raw < 0) {
        perFrame[k] = finalWindow[0];
      } else {
        const t = centerPos - j0raw;
        perFrame[k] = finalWindow[j0raw] * (1 - t) + finalWindow[j0raw + 1] * t;
      }
    }
    map = rebuildMap(perFrame, n - 1, opts.maxSourceStep);

    // 兜底:若取整误差导致轻微超界,再做一轮逐帧几何平滑(不改变总趋势)
    let guard = 0;
    while (maxAdjacentWindowSpeedRatio(map, opts.outputFps) > opts.maxWindowSpeedRatio && guard < 3) {
      const speeds = stepSpeeds(map);
      for (let k = 1; k < outFrameCount - 1; k++) {
        const g = Math.sqrt(speeds[k - 1] * speeds[k + 1]);
        speeds[k] = speeds[k] * 0.6 + g * 0.4;
      }
      map = rebuildMap(speeds, n - 1, opts.maxSourceStep);
      guard++;
    }
  } else if (opts.isStaticFrame) {
    // 标注路径:权重步长 map 已内含静止/活动配额(原始压缩比好,但窗口倍速比可能超 2)。
    // 采用最小干预:只在窗口倍速比超界的局部,对该窗口步长做收敛,
    // 逐轮检测、达标即停,最大限度保留静态/活动配额,而不是全局重建把速度拉平。
    let guard = 0;
    while (maxAdjacentWindowSpeedRatio(map, opts.outputFps) > opts.maxWindowSpeedRatio && guard < 40) {
      // 计算每个输出窗口的源帧跨度(速度)
      const winSpan = new Array<number>(windowCount);
      for (let j = 0; j < windowCount; j++) {
        const a = j * windowSize;
        const b = Math.min(outFrameCount - 1, a + windowSize);
        winSpan[j] = Math.max(1e-6, map[b] - map[a]);
      }
      // 找超界对,把高窗口向下、低窗口向上做温和几何靠拢(仅 30% 力度,减少配额扰动)
      for (let j = 1; j < windowCount; j++) {
        const r = Math.max(winSpan[j] / winSpan[j - 1], winSpan[j - 1] / winSpan[j]);
        if (r <= opts.maxWindowSpeedRatio) continue;
        const geo = Math.sqrt(winSpan[j] * winSpan[j - 1]);
        const hi = Math.max(winSpan[j], winSpan[j - 1]);
        const lo = Math.min(winSpan[j], winSpan[j - 1]);
        // 向「恰好等于比值上限」的目标收敛,0.65 力度保证在有限轮内达标
        const targetHi = geo * Math.sqrt(opts.maxWindowSpeedRatio);
        const targetLo = geo / Math.sqrt(opts.maxWindowSpeedRatio);
        const newHi = hi + (targetHi - hi) * 0.65;
        const newLo = lo + (targetLo - lo) * 0.65;
        if (winSpan[j] >= winSpan[j - 1]) {
          winSpan[j] = newHi;
          winSpan[j - 1] = newLo;
        } else {
          winSpan[j - 1] = newHi;
          winSpan[j] = newLo;
        }
      }
      // 用调整后的窗口跨度重建逐帧位置:窗口内线性分布,窗口间衔接
      const newMap = new Array<number>(outFrameCount);
      newMap[0] = 0;
      let boundary = 0;
      for (let j = 0; j < windowCount; j++) {
        const a = j * windowSize;
        const b = Math.min(outFrameCount - 1, a + windowSize);
        const startSrc = j === 0 ? 0 : boundary;
        const endSrc = Math.min(n - 1, Math.round(startSrc + winSpan[j]));
        for (let k = a; k <= b; k++) {
          const t = (k - a) / Math.max(1, b - a);
          newMap[k] = Math.round(startSrc + (endSrc - startSrc) * t);
        }
        boundary = endSrc;
      }
      for (let k = outFrameCount - windowSize * windowCount; k < outFrameCount; k++) {
        if (newMap[k] === undefined) newMap[k] = boundary;
      }
      newMap[outFrameCount - 1] = n - 1;
      // 强制单调不减
      let prev = 0;
      for (let k = 0; k < outFrameCount; k++) {
        newMap[k] = Math.max(prev, Math.min(n - 1, newMap[k]));
        prev = newMap[k];
      }
      map = newMap;
      guard++;
    }

    // 最终兜底:窗口重建的取整可能重新引入轻微超界。
    // 对窗口速度做一次保和约束(严格保证相邻 ≤2),再积分重建;此时 map 已接近目标,扰动很小。
    if (maxAdjacentWindowSpeedRatio(map, opts.outputFps) > opts.maxWindowSpeedRatio) {
      const winSpeeds = new Array<number>(windowCount);
      for (let j = 0; j < windowCount; j++) {
        const a = j * windowSize;
        const b = Math.min(outFrameCount - 1, a + windowSize);
        winSpeeds[j] = Math.max(1e-6, (map[b] - map[a]) / windowSize);
      }
      const finalSpeeds = constrainEnvelope(
        winSpeeds,
        opts.maxWindowSpeedRatio,
        opts.maxEnvelopeIterations,
      );
      const perFrame = new Array<number>(outFrameCount);
      for (let k = 0; k < outFrameCount; k++) {
        const centerPos = k / windowSize - 0.5;
        const j0raw = Math.floor(centerPos);
        if (j0raw >= windowCount - 1) perFrame[k] = finalSpeeds[windowCount - 1];
        else if (j0raw < 0) perFrame[k] = finalSpeeds[0];
        else perFrame[k] = finalSpeeds[j0raw] * (1 - (centerPos - j0raw)) + finalSpeeds[j0raw + 1] * (centerPos - j0raw);
      }
      map = rebuildMap(perFrame, n - 1, opts.maxSourceStep);
    }
  }

  const speedCurve = stepSpeeds(map).map((v) => Math.max(1, v));

  const sampleCounts = new Array<number>(n).fill(0);
  for (const f of map) sampleCounts[f]++;

  return {
    sourceFrames: map,
    speedCurve,
    outputFps: opts.outputFps,
    targetDurationSec: opts.targetDurationSec,
    achievedDurationSec: outFrameCount / opts.outputFps,
    sampleCounts,
  };
}

/** 统计成片中眠期/夜间低活动片段的帧占比,并与源录像占比对比 */
export function lowActivityRatios(
  scored: ScoredFrame[],
  plan: RenderPlan,
  isLowActivity: (frame: number) => boolean,
): { sourceRatio: number; outputRatio: number } {
  const sourceLow = scored.filter((s) => isLowActivity(s.frame)).length;
  let outputLow = 0;
  for (const f of plan.sourceFrames) if (isLowActivity(f)) outputLow++;
  return {
    sourceRatio: sourceLow / scored.length,
    outputRatio: outputLow / plan.sourceFrames.length,
  };
}
