import { describe, it, expect } from 'vitest';
import { analyzeFrame, sampleGrid } from '../src/lib/metrics';

function makeImage(w: number, h: number, fill: (x: number, y: number) => [number, number, number]): ImageData {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = fill(x, y);
      const i = (y * w + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return new ImageData(data, w, h);
}

describe('帧视觉指标', () => {
  it('静态两帧活动量为 0,全画面突变产生高活动量', () => {
    const gray = makeImage(192, 108, () => [100, 100, 100]);
    const bright = makeImage(192, 108, () => [220, 220, 220]);
    const first = analyzeFrame(0, gray, null);
    expect(first.metrics.activity).toBe(0);
    const moved = analyzeFrame(1, bright, first.sample);
    expect(moved.metrics.activity).toBeGreaterThan(0.5);
    const still = analyzeFrame(2, bright, moved.sample);
    expect(still.metrics.activity).toBe(0);
  });

  it('绿色帧被识别为桑叶覆盖,高亮低饱和帧被识别为蚕体', () => {
    const leaf = makeImage(192, 108, (x) => (x < 96 ? [40, 140, 50] : [60, 60, 60]));
    const s = sampleGrid(leaf);
    expect(s.leafCoverage).toBeGreaterThan(0.3);
    const worm = makeImage(192, 108, (x, y) => (x > 140 && y > 70 ? [235, 235, 225] : [80, 80, 80]));
    const ws = sampleGrid(worm);
    expect(ws.bodyCoverage).toBeGreaterThan(0);
  });

  it('桑叶突然铺上去时 feedingDelta 显著', () => {
    const tray = makeImage(192, 108, () => [120, 100, 70]);
    const fed = makeImage(192, 108, () => [45, 135, 55]);
    const base = analyzeFrame(0, tray, null);
    const after = analyzeFrame(1, fed, base.sample);
    expect(after.metrics.feedingDelta).toBeGreaterThan(0.3);
  });

  it('暖黄帧的 warmShift 大于中性帧', () => {
    const warm = analyzeFrame(0, makeImage(192, 108, () => [200, 150, 90]), null).metrics;
    const neutral = analyzeFrame(1, makeImage(192, 108, () => [150, 150, 150]), null).metrics;
    expect(warm.warmShift).toBeGreaterThan(neutral.warmShift);
  });
});
