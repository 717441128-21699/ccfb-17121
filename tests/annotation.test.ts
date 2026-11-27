import { describe, it, expect } from 'vitest';
import { buildAnnotation } from '../src/lib/annotation';
import { subtitlesForPlan, validateSubtitles } from '../src/lib/subtitles';
import { planSampling } from '../src/lib/planner';
import { scoreFrames } from '../src/lib/scoring';
import { buildPhaseTable, TOTAL_MINUTES, dayAt, phaseAt } from '../src/lib/lifecycle';
import { BREEDS, BREED_LIST } from '../src/lib/breeds';
import type { AnnotationFile } from '../src/types';

describe('标注与字幕对齐', () => {
  it('三个品种 × 三种光照都能生成 57600 帧完整标注', () => {
    const lightings = ['day-window-night-lamp', 'day-window-night-dark', 'all-day-lamp'] as const;
    for (const breed of BREED_LIST) {
      for (const lighting of lightings) {
        const a = buildAnnotation(breed, lighting, '1970-01-01T00:00:00.000Z');
        expect(a.frames).toHaveLength(TOTAL_MINUTES);
        expect(a.frames[0].day).toBe(1);
        expect(a.frames[TOTAL_MINUTES - 1].day).toBe(40);
        expect(a.frames.every((f) => f.instar >= 1 && f.instar <= 5)).toBe(true);
        expect(a.lighting).toBe(lighting);
      }
    }
  });

  it('标注内部自洽:天数、龄期与生命周期表一致', () => {
    const a = buildAnnotation(BREEDS.jingsong, 'day-window-night-dark', 'x');
    const table = buildPhaseTable(BREEDS.jingsong);
    for (const f of a.frames) {
      expect(f.day).toBe(dayAt(f.simMinute));
      expect(f.instar).toBe(phaseAt(table, f.simMinute).instar);
      expect(f.phase).toBe(phaseAt(table, f.simMinute).phase);
    }
  });

  it('成片字幕逐帧与标注对齐,错位数为 0', () => {
    const annotation: AnnotationFile = buildAnnotation(BREEDS.haoyue, 'day-window-night-lamp', 'x');
    const scored = scoreFrames(
      annotation.frames.map((f) => ({
        frame: f.frame,
        activity: f.groundTruthActivity,
        feedingDelta: f.feeding ? 0.8 : 0,
        leafCoverage: 0.1,
        bodyCoverage: 0.05,
        meanLuma: f.light === 'day' ? 180 : 70,
        warmShift: f.light === 'lamp' ? 40 : 0,
        channelMean: [100, 100, 100] as [number, number, number],
      })),
      { phaseTable: buildPhaseTable(BREEDS.haoyue) },
    );
    const plan = planSampling(scored, { targetDurationSec: 180, outputFps: 30 });
    const subtitles = subtitlesForPlan(plan, BREEDS.haoyue, annotation);
    expect(subtitles).toHaveLength(plan.sourceFrames.length);
    expect(validateSubtitles(subtitles, plan, annotation)).toBe(0);
    // 文案包含天数与龄期文字
    expect(subtitles[0].text).toContain('第 1 天');
    const last = subtitles[subtitles.length - 1];
    expect(last.text).toContain('第 40 天');
  });

  it('抽稀合成录像的标注(每 30 分钟一帧)仍与字幕对齐', () => {
    const full = buildAnnotation(BREEDS.baiyu, 'all-day-lamp', 'x');
    const stride = 30;
    const annotation: AnnotationFile = {
      ...full,
      simMinutesPerFrame: stride,
      totalFrames: full.frames.filter((_, i) => i % stride === 0).length,
      frames: full.frames.filter((_, i) => i % stride === 0),
    };
    const scored = scoreFrames(
      annotation.frames.map((f) => ({
        frame: f.frame,
        activity: f.groundTruthActivity,
        feedingDelta: f.feeding ? 0.8 : 0,
        leafCoverage: 0.1,
        bodyCoverage: 0.05,
        meanLuma: 150,
        warmShift: 0,
        channelMean: [100, 100, 100] as [number, number, number],
      })),
      { phaseTable: buildPhaseTable(BREEDS.baiyu) },
    );
    const plan = planSampling(scored, { targetDurationSec: 120, outputFps: 30 });
    const subtitles = subtitlesForPlan(plan, BREEDS.baiyu, annotation);
    expect(validateSubtitles(subtitles, plan, annotation)).toBe(0);
    // 字幕必须随源帧推进:首帧对应第 1 天附近,不能全部回落到末帧(第 40 天)
    const firstSrc = plan.sourceFrames[0];
    expect(subtitles[0].day).toBe(annotation.frames[firstSrc].day);
    expect(subtitles[0].day).toBeLessThan(3);
    const distinctDays = new Set(subtitles.map((s) => s.day));
    expect(distinctDays.size).toBeGreaterThan(20);
    // 末帧字幕对应最后一条标注
    const lastK = subtitles.length - 1;
    const lastSrc = plan.sourceFrames[lastK];
    expect(subtitles[lastK].day).toBe(annotation.frames[lastSrc].day);
  });
});
