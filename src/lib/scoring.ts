import type { FrameMetrics, ScoredFrame } from '../types';
import { isEcdysisMinute, isFeedingMinute, phaseAt, type PhaseInterval } from './lifecycle';

/**
 * 「值得看」评分。三路信号融合:
 *  1. 蚕的活动量(帧间差异)
 *  2. 喂叶时桑叶铺上去的瞬时变化(绿色覆盖差)
 *  3. 蚕身变大的速度(蚕体覆盖面积的变化率)
 * 眠期与夜间静止片段天然得到低分,在规划阶段被大间隔跳过。
 * 生命周期表只用于把「蜕皮」窗口识别出来加权,不直接决定分数,
 * 这样对没有标注的真实录像,评分仍然成立(无表时 phaseTable 传 null)。
 */
export interface ScoreOptions {
  phaseTable: PhaseInterval[] | null;
  /** 各信号权重,和为 1 附近即可,内部会归一 */
  weights?: { activity: number; feeding: number; growth: number; ecdysis: number };
}

const DEFAULT_WEIGHTS = { activity: 0.42, feeding: 0.3, growth: 0.16, ecdysis: 0.12 };

function smooth(values: number[], radius: number): number[] {
  const n = values.length;
  const out = new Array<number>(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += values[i];
    if (i >= radius * 2 + 1) sum -= values[i - radius * 2 - 1];
    const start = Math.max(0, i - radius * 2);
    out[i] = sum / (i - start + 1);
  }
  return out;
}

export function scoreFrames(metrics: FrameMetrics[], opts: ScoreOptions): ScoredFrame[] {
  const n = metrics.length;
  if (n === 0) return [];
  const w = { ...DEFAULT_WEIGHTS, ...(opts.weights ?? {}) };

  const activity = metrics.map((m) => m.activity);
  const feeding = metrics.map((m) => m.feedingDelta);
  // 生长速度:bodyCoverage 一阶差分,负变化(蜕皮后短暂收缩)截到 0
  const growth = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) {
    growth[i] = Math.max(0, metrics[i].bodyCoverage - metrics[i - 1].bodyCoverage) * 4;
  }
  // 蜕皮窗口由生命周期表标注;无标注录像退化为 0,仍可工作
  const ecdysis = metrics.map((m) => {
    if (!opts.phaseTable) return 0;
    return isEcdysisMinute(opts.phaseTable, m.frame) ? 1 : 0;
  });
  // 喂叶事件也用生命周期表做一次确认(真实录像仅靠 feedingDelta)
  const feedingBoost = metrics.map((m) =>
    opts.phaseTable && isFeedingMinute(opts.phaseTable, m.frame) ? 1 : 0,
  );

  const sActivity = smooth(activity, 3);
  const sFeeding = smooth(feeding, 2);
  const sGrowth = smooth(growth, 6);
  const sEcdysis = smooth(ecdysis, 10);
  const sFeedBoost = smooth(feedingBoost, 5);

  const wSum = w.activity + w.feeding + w.growth + w.ecdysis;
  const scored: ScoredFrame[] = metrics.map((m, i) => {
    const feedSignal = Math.max(sFeeding[i], sFeedBoost[i] * 0.9);
    let raw =
      (w.activity * sActivity[i] +
        w.feeding * feedSignal +
        w.growth * Math.min(1, sGrowth[i]) +
        w.ecdysis * sEcdysis[i]) /
      wSum;
    // 深眠硬压低:有生命周期表且处于眠相、活动量又极低时再降一档
    if (opts.phaseTable) {
      const p = phaseAt(opts.phaseTable, m.frame);
      if (p.sleep && m.activity < 0.08) raw *= 0.35;
    }
    const score = Math.max(0, Math.min(1, raw));
    return {
      frame: m.frame,
      metrics: m,
      score,
      manualOffset: 0,
      effectiveScore: score,
    };
  });
  return scored;
}

/** 剪辑师在时间线上手动拉高/压低某一段;offset 范围 -0.5..0.5 */
export function applyManualAdjustment(
  scored: ScoredFrame[],
  startFrame: number,
  endFrame: number,
  offset: number,
): ScoredFrame[] {
  const clamped = Math.max(-0.5, Math.min(0.5, offset));
  return scored.map((s) => {
    if (s.frame < startFrame || s.frame > endFrame) return s;
    const manualOffset = Math.max(-0.5, Math.min(0.5, s.manualOffset + clamped));
    const effectiveScore = Math.max(0, Math.min(1, s.score + manualOffset));
    return { ...s, manualOffset, effectiveScore };
  });
}

export function resetManualAdjustment(scored: ScoredFrame[]): ScoredFrame[] {
  return scored.map((s) => ({ ...s, manualOffset: 0, effectiveScore: s.score }));
}
