import { describe, it, expect } from 'vitest';
import { buildExportReport, evaluateAcceptance, isSleepOrNightFrame, makeStaticFrameJudge } from '../src/lib/validation';
import { planSampling, lowActivityRatios } from '../src/lib/planner';
import { scoreFrames } from '../src/lib/scoring';
import { buildAnnotation } from '../src/lib/annotation';
import { subtitlesForPlan } from '../src/lib/subtitles';
import { buildPhaseTable, TOTAL_MINUTES } from '../src/lib/lifecycle';
import { BREEDS } from '../src/lib/breeds';

describe('验收报告', () => {
  const annotation = buildAnnotation(BREEDS.haoyue, 'day-window-night-lamp', 'x');
  const scored = scoreFrames(
    annotation.frames.map((f) => ({
      frame: f.frame,
      activity: f.groundTruthActivity,
      feedingDelta: f.feeding ? 0.85 : 0,
      leafCoverage: 0.1,
      bodyCoverage: 0.02 + 0.15 * Math.min(1, f.frame / (24 * 1440)),
      meanLuma: f.light === 'day' ? 185 : f.light === 'lamp' ? 120 : 50,
      warmShift: f.light === 'lamp' ? 40 : 4,
      channelMean: [120, 120, 110] as [number, number, number],
    })),
    { phaseTable: buildPhaseTable(BREEDS.haoyue) },
  );
  // 规划与验收用同一套标注感知静止判定,保证口径一致
  const isStatic = makeStaticFrameJudge(annotation, scored);
  const plan = planSampling(scored, {
    targetDurationSec: 180,
    outputFps: 30,
    isStaticFrame: isStatic,
  });
  const subtitles = subtitlesForPlan(plan, BREEDS.haoyue, annotation);

  it('全部六项验收通过(模拟 7.5Mbps、8 分钟渲染)', () => {
    const outputBytes = Math.round((7_200_000 / 8) * plan.achievedDurationSec);
    const report = buildExportReport({
      plan,
      scored,
      subtitles,
      annotation,
      width: 1920,
      height: 1080,
      outputBytes,
      renderWallTimeMs: 8 * 60 * 1000,
    });
    const result = evaluateAcceptance(report);
    for (const c of result.checks) {
      expect(c.pass, `${c.name}:${c.detail}`).toBe(true);
    }
    expect(result.ok).toBe(true);
    expect(report.bitrateBps).toBeLessThanOrEqual(8_000_000);
  });

  it('超码率/超时长预算/字幕错位会被正确判失败', () => {
    const report = buildExportReport({
      plan,
      scored,
      subtitles: subtitles.map((s, i) => (i === 100 ? { ...s, day: s.day + 1 } : s)),
      annotation,
      width: 1920,
      height: 1080,
      outputBytes: 200_000_000, // ≈8.9 Mbps,超过 8M 红线
      renderWallTimeMs: 25 * 60 * 1000,
    });
    const result = evaluateAcceptance(report);
    expect(result.ok).toBe(false);
    const failed = result.checks.filter((c) => !c.pass).map((c) => c.name);
    expect(failed).toContain('码率 ≤ 8 Mbps');
    expect(failed).toContain('40 天 1080p 三分钟成片渲染 ≤ 20 分钟');
    expect(failed).toContain('字幕与画面日子/龄期零错位');
  });

  it('静止段口径与占比统计一致', () => {
    const isLow = (f: number) => isSleepOrNightFrame(scored, f);
    const ratios = lowActivityRatios(scored, plan, isLow);
    expect(ratios.sourceRatio).toBeGreaterThan(0);
    expect(ratios.outputRatio).toBeLessThan(ratios.sourceRatio);
    expect(TOTAL_MINUTES).toBe(57600);
  });
});
