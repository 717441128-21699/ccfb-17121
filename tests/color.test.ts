import { describe, it, expect } from 'vitest';
import { computeColorCorrection, channelMultipliers } from '../src/lib/color';
import { planSampling } from '../src/lib/planner';
import { scoreFrames } from '../src/lib/scoring';
import { buildPhaseTable, TOTAL_MINUTES, lightAt } from '../src/lib/lifecycle';
import { BREEDS } from '../src/lib/breeds';
import type { FrameMetrics, ScoredFrame } from '../src/types';

function dayNightMetrics(): FrameMetrics[] {
  const arr: FrameMetrics[] = new Array(TOTAL_MINUTES);
  for (let f = 0; f < TOTAL_MINUTES; f++) {
    const light = lightAt('day-window-night-lamp', f);
    const luma = light === 'day' ? 190 : light === 'lamp' ? 120 : 45;
    const warm = light === 'lamp' ? 45 : light === 'dark' ? 10 : 2;
    arr[f] = {
      frame: f,
      activity: 0.2,
      feedingDelta: 0,
      leafCoverage: 0.1,
      bodyCoverage: 0.05,
      meanLuma: luma,
      warmShift: warm,
      channelMean: [luma, luma * 0.95, luma * 0.85],
    };
  }
  return arr;
}

function planOf(scored: ScoredFrame[]) {
  return planSampling(scored, { targetDurationSec: 180, outputFps: 30 });
}

describe('色彩平滑校正', () => {
  it('暗帧被提亮、暖灯帧被中和,校正后向白天基准收敛', () => {
    const metrics = dayNightMetrics();
    const scored = scoreFrames(metrics, { phaseTable: buildPhaseTable(BREEDS.haoyue) });
    const plan = planOf(scored);
    const correction = computeColorCorrection(metrics, plan, { lighting: 'day-window-night-lamp' });
    expect(correction.brightness.length).toBe(plan.sourceFrames.length);

    // 找一个源自黑夜的输出帧
    // 找一个源自深夜(凌晨 2 点)的输出帧,避开晨昏过渡带
    let darkIdx = plan.sourceFrames.findIndex(
      (f) => lightAt('day-window-night-lamp', f) === 'dark' && f % 1440 < 4 * 60,
    );
    let dayIdx = plan.sourceFrames.findIndex((f) => lightAt('day-window-night-lamp', f) === 'day');
    expect(darkIdx).toBeGreaterThan(-1);
    expect(dayIdx).toBeGreaterThan(-1);
    expect(correction.brightness[darkIdx]).toBeGreaterThan(1.2);
    // 白天帧经大窗口平滑后略高于 1(晨昏过渡带的归一化影响),但明显低于深夜帧
    expect(correction.brightness[dayIdx]).toBeLessThan(1.7);
    expect(correction.brightness[darkIdx]).toBeGreaterThan(correction.brightness[dayIdx] + 0.3);
    // 灯帧偏暖,warmShift(45)高于白天基准(2),校正量为负 → 渲染端据此压红提蓝
    let lampIdx = plan.sourceFrames.findIndex(
      (f) => lightAt('day-window-night-lamp', f) === 'lamp' && f % 1440 > 19 * 60,
    );
    expect(lampIdx).toBeGreaterThan(-1);
    expect(correction.warm[lampIdx]).toBeLessThan(-0.1);
    // 通道乘数:负 warm 下红通道被压低、蓝通道被抬高
    const [mr, , mb] = channelMultipliers(1, correction.warm[lampIdx]);
    expect(mr).toBeLessThan(1);
    expect(mb).toBeGreaterThan(1);
  });

  it('亮度增益曲线平滑,相邻输出帧不存在大幅跳变', () => {
    const metrics = dayNightMetrics();
    const scored = scoreFrames(metrics, { phaseTable: buildPhaseTable(BREEDS.haoyue) });
    const plan = planOf(scored);
    const correction = computeColorCorrection(metrics, plan, { lighting: 'day-window-night-lamp' });
    let maxJump = 0;
    for (let i = 1; i < correction.brightness.length; i++) {
      maxJump = Math.max(maxJump, Math.abs(correction.brightness[i] - correction.brightness[i - 1]));
    }
    expect(maxJump).toBeLessThan(0.4);
  });

  it('开关灯跳变分钟附近生成 crossfade 淡化权重', () => {
    const metrics = dayNightMetrics();
    const scored = scoreFrames(metrics, { phaseTable: buildPhaseTable(BREEDS.haoyue) });
    const plan = planOf(scored);
    const correction = computeColorCorrection(metrics, plan, { lighting: 'day-window-night-lamp' });
    const fades = correction.crossfade.filter((v) => v < 1).length;
    expect(fades).toBeGreaterThan(0);
    // 权重爬坡单调(取淡化区起点后第一个完整爬坡)
    const firstFade = correction.crossfade.findIndex((v) => v < 1);
    expect(correction.crossfade[firstFade]).toBeLessThanOrEqual(correction.crossfade[firstFade + 1]);
  });

  it('通道乘数始终为正且受限,不会产生除零', () => {
    const [r, g, b] = channelMultipliers(2.1, 0.3);
    expect(r).toBeGreaterThan(0);
    expect(g).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(0);
    const [r2, , b2] = channelMultipliers(0.5, -0.3);
    expect(r2).toBeLessThan(2);
    expect(b2).toBeGreaterThan(0.2);
  });
});
