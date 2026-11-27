import { describe, it, expect } from 'vitest';
import { planSampling, maxAdjacentWindowSpeedRatio, lowActivityRatios } from '../src/lib/planner';
import { scoreFrames } from '../src/lib/scoring';
import { buildPhaseTable, groundTruthActivity, isFeedingMinute, TOTAL_MINUTES } from '../src/lib/lifecycle';
import { BREEDS } from '../src/lib/breeds';
import type { FrameMetrics, ScoredFrame } from '../src/types';

/** 按标注真值合成 57600 帧指标,模拟 Worker 分析结果 */
function syntheticMetrics(noise = 0.02): FrameMetrics[] {
  const table = buildPhaseTable(BREEDS.haoyue);
  const metrics: FrameMetrics[] = new Array(TOTAL_MINUTES);
  for (let f = 0; f < TOTAL_MINUTES; f++) {
    const gt = groundTruthActivity(table, f);
    const feeding = isFeedingMinute(table, f);
    const body = 0.02 + 0.16 * Math.min(1, f / (24 * 1440));
    const n = (pseudo(f) - 0.5) * noise;
    metrics[f] = {
      frame: f,
      activity: Math.max(0, Math.min(1, gt * 0.9 + n)),
      feedingDelta: feeding ? 0.8 : Math.max(0, n * 0.5),
      leafCoverage: 0.1 + pseudo(f + 7) * 0.05,
      bodyCoverage: body,
      meanLuma: f % 1440 > 390 && f % 1440 < 1110 ? 180 : 70,
      warmShift: f % 1440 >= 1110 && f % 1440 < 1320 ? 40 : 5,
      channelMean: [120, 120, 110],
    };
  }
  return metrics;
}

function pseudo(i: number): number {
  let x = Math.sin(i * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

function scoredSet(): ScoredFrame[] {
  return scoreFrames(syntheticMetrics(), { phaseTable: buildPhaseTable(BREEDS.haoyue) });
}

describe('变密度抽帧规划', () => {
  it('成片帧数精确对应 180 秒 × 30fps,时长误差为 0', () => {
    const plan = planSampling(scoredSet(), { targetDurationSec: 180, outputFps: 30 });
    expect(plan.sourceFrames.length).toBe(5400);
    expect(plan.achievedDurationSec).toBe(180);
    expect(Math.abs(plan.achievedDurationSec - plan.targetDurationSec)).toBeLessThan(1 / 30);
  });

  it('源帧映射单调不减、首尾帧保留', () => {
    const plan = planSampling(scoredSet(), { targetDurationSec: 180, outputFps: 30 });
    const map = plan.sourceFrames;
    expect(map[0]).toBe(0);
    expect(map[map.length - 1]).toBe(TOTAL_MINUTES - 1);
    for (let i = 1; i < map.length; i++) expect(map[i]).toBeGreaterThanOrEqual(map[i - 1]);
  });

  it('相邻两秒窗口倍速比不超过 2(速度曲线连续)', () => {
    const plan = planSampling(scoredSet(), { targetDurationSec: 180, outputFps: 30 });
    const ratio = maxAdjacentWindowSpeedRatio(plan.sourceFrames, 30);
    expect(ratio).toBeLessThanOrEqual(2.02);
  });

  it('眠期/夜间静止段在成片中的占比显著低于原录像', () => {
    const scored = scoredSet();
    const plan = planSampling(scored, { targetDurationSec: 180, outputFps: 30 });
    const isLow = (f: number) => scored[f].metrics.activity < 0.12 && scored[f].metrics.feedingDelta < 0.05;
    const ratios = lowActivityRatios(scored, plan, isLow);
    expect(ratios.outputRatio).toBeLessThan(ratios.sourceRatio * 0.6);
    // 原录像里静止段本就占多数(眠期+黑夜)
    expect(ratios.sourceRatio).toBeGreaterThan(0.35);
  });

  it('喂叶时段的采样密度明显高于普通时段', () => {
    const scored = scoredSet();
    const plan = planSampling(scored, { targetDurationSec: 180, outputFps: 30 });
    const feedFrames = new Set<number>();
    const table = buildPhaseTable(BREEDS.haoyue);
    for (let f = 0; f < TOTAL_MINUTES; f++) if (isFeedingMinute(table, f)) feedFrames.add(f);
    const inFeed = plan.sourceFrames.filter((f) => [...feedFrames].some((t) => Math.abs(t - f) <= 10)).length;
    const feedMinuteShare = feedFrames.size / TOTAL_MINUTES;
    const feedOutputShare = inFeed / plan.sourceFrames.length;
    expect(feedOutputShare).toBeGreaterThan(feedMinuteShare * 1.8);
  });

  it('手动调高一段分数后,该段在成片中分到更多输出帧', () => {
    const scored = scoredSet();
    const planBefore = planSampling(scored, { targetDurationSec: 180, outputFps: 30 });
    const start = 10 * 1440;
    const end = 11 * 1440;
    const boosted = scored.map((s) =>
      s.frame >= start && s.frame <= end
        ? { ...s, manualOffset: 0.4, effectiveScore: Math.min(1, s.score + 0.4) }
        : s,
    );
    const planAfter = planSampling(boosted, { targetDurationSec: 180, outputFps: 30 });
    const count = (plan: typeof planBefore) =>
      plan.sourceFrames.filter((f) => f >= start && f < end).length;
    expect(count(planAfter)).toBeGreaterThan(count(planBefore) * 1.3);
    expect(planAfter.sourceFrames.length).toBe(planBefore.sourceFrames.length);
  });

  it('不同目标时长(60s/180s/300s)都满足全部平滑约束', () => {
    for (const dur of [60, 180, 300]) {
      const plan = planSampling(scoredSet(), { targetDurationSec: dur, outputFps: 30 });
      expect(plan.sourceFrames.length).toBe(dur * 30);
      expect(maxAdjacentWindowSpeedRatio(plan.sourceFrames, 30)).toBeLessThanOrEqual(2.02);
    }
  });
});
