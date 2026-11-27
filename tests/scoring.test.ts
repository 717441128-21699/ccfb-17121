import { describe, it, expect } from 'vitest';
import { scoreFrames, applyManualAdjustment, resetManualAdjustment } from '../src/lib/scoring';
import { buildPhaseTable, TOTAL_MINUTES, groundTruthActivity, isFeedingMinute } from '../src/lib/lifecycle';
import { BREEDS } from '../src/lib/breeds';
import type { FrameMetrics } from '../src/types';

function metricsFromTruth(): FrameMetrics[] {
  const table = buildPhaseTable(BREEDS.haoyue);
  const arr: FrameMetrics[] = new Array(TOTAL_MINUTES);
  for (let f = 0; f < TOTAL_MINUTES; f++) {
    const gt = groundTruthActivity(table, f);
    arr[f] = {
      frame: f,
      activity: gt,
      feedingDelta: isFeedingMinute(table, f) ? 0.85 : 0,
      leafCoverage: 0.1,
      bodyCoverage: 0.02 + 0.15 * Math.min(1, f / (24 * 1440)),
      meanLuma: 120,
      warmShift: 0,
      channelMean: [120, 120, 120],
    };
  }
  return arr;
}

describe('值得看评分', () => {
  const table = buildPhaseTable(BREEDS.haoyue);

  it('喂叶分钟的分数显著高于深眠分钟', () => {
    const scored = scoreFrames(metricsFromTruth(), { phaseTable: table });
    const feedIdx = 7 * 60 + 5; // 第 1 天第一次给桑窗口内
    const molt = table.find((p) => p.phase === 'molt3')!;
    const sleepIdx = molt.startMinute + 30;
    expect(scored[feedIdx].effectiveScore).toBeGreaterThan(scored[sleepIdx].effectiveScore * 2);
  });

  it('无生命周期表(真实无标注录像)也能输出 0-1 分数', () => {
    const scored = scoreFrames(metricsFromTruth(), { phaseTable: null });
    expect(scored).toHaveLength(TOTAL_MINUTES);
    for (const s of scored) {
      expect(s.effectiveScore).toBeGreaterThanOrEqual(0);
      expect(s.effectiveScore).toBeLessThanOrEqual(1);
    }
  });

  it('手动修正可叠加、可钳制、可重置', () => {
    const scored = scoreFrames(metricsFromTruth().slice(0, 500), { phaseTable: table });
    const adjusted = applyManualAdjustment(scored, 100, 200, 0.5);
    expect(adjusted[150].manualOffset).toBeCloseTo(0.5);
    const again = applyManualAdjustment(adjusted, 100, 200, 0.5);
    expect(again[150].manualOffset).toBe(0.5); // 钳制上限
    expect(again[150].effectiveScore).toBeLessThanOrEqual(1);
    expect(again[50].manualOffset).toBe(0); // 区间外不变
    const reset = resetManualAdjustment(again);
    expect(reset[150].effectiveScore).toBeCloseTo(scored[150].score);
  });
});
