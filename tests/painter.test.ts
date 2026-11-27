import { describe, it, expect, beforeAll } from 'vitest';
import { installDomStubs, FakeOffscreenCanvas } from './helpers/dom-stub';
import { ScenePainter } from '../src/synth/painter';
import { buildAnnotation } from '../src/lib/annotation';
import { BREEDS, BREED_LIST } from '../src/lib/breeds';
import type { LightingScheme } from '../src/types';

beforeAll(() => installDomStubs());

describe('蚕房场景合成器', () => {
  const lightings: LightingScheme[] = ['day-window-night-lamp', 'day-window-night-dark', 'all-day-lamp'];

  it.each(BREED_LIST.map((b) => [b.id, b] as const))('品种 %s 可绘制任意分钟的帧', (_id, breed) => {
    const painter = new ScenePainter(breed, 'day-window-night-lamp', 1920, 1080, 12345);
    const annotation = buildAnnotation(breed, 'day-window-night-lamp', 'x');
    for (const minute of [0, 5000, 14400, 25 * 1440, 30 * 1440, 57599]) {
      const canvas = painter.frame(minute, annotation.frames[minute]);
      expect(canvas).toBeInstanceOf(FakeOffscreenCanvas);
      expect((canvas as unknown as FakeOffscreenCanvas).width).toBe(1920);
    }
  });

  it.each(lightings)('光照 %s 下白天与黑夜的绘制调用量稳定(无崩溃)', (lighting) => {
    const painter = new ScenePainter(BREEDS.haoyue, lighting, 1920, 1080, 777);
    const annotation = buildAnnotation(BREEDS.haoyue, lighting, 'x');
    const dayFrame = painter.frame(12 * 60, annotation.frames[12 * 60]);
    const nightFrame = painter.frame(23 * 60, annotation.frames[23 * 60]);
    const dayCtx = dayFrame.getContext('2d') as unknown as { fillRects: unknown[] };
    const nightCtx = nightFrame.getContext('2d') as unknown as { fillRects: unknown[] };
    expect(dayCtx.fillRects.length).toBeGreaterThan(10);
    expect(nightCtx.fillRects.length).toBeGreaterThan(10);
  });

  it('同分钟两次绘制结果确定性一致(同一 RNG 种子)', () => {
    const p1 = new ScenePainter(BREEDS.baiyu, 'all-day-lamp', 1920, 1080, 4242);
    const p2 = new ScenePainter(BREEDS.baiyu, 'all-day-lamp', 1920, 1080, 4242);
    const a = buildAnnotation(BREEDS.baiyu, 'all-day-lamp', 'x');
    const c1 = p1.frame(33333, a.frames[33333]).getContext('2d') as unknown as { fillRects: unknown[] };
    const c2 = p2.frame(33333, a.frames[33333]).getContext('2d') as unknown as { fillRects: unknown[] };
    expect(c1.fillRects.length).toBe(c2.fillRects.length);
  });

  it('上蔟之后画蔟架与茧而非食桑场景', () => {
    const painter = new ScenePainter(BREEDS.haoyue, 'day-window-night-lamp', 1920, 1080, 1);
    const a = buildAnnotation(BREEDS.haoyue, 'day-window-night-lamp', 'x');
    const cocoon = painter.frame(30 * 1440, a.frames[30 * 1440]);
    const ctx = cocoon.getContext('2d') as unknown as { strokes: unknown[]; texts: unknown[] };
    // 蔟架网格产生大量 stroke 调用
    expect(ctx.strokes.length).toBeGreaterThan(20);
  });
});
