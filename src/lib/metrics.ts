import type { FrameMetrics } from '../types';

/**
 * 单帧视觉指标,纯 ImageData 计算,Worker 与单元测试共用。
 * 内部先降采样到 192x108 网格,保证 1080p 长录像的分析速度。
 */
const GRID_W = 192;
const GRID_H = 108;

export interface GridSample {
  grid: Uint8ClampedArray; // 灰度
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  meanLuma: number;
  meanR: number;
  meanG: number;
  meanB: number;
  leafCoverage: number;
  bodyCoverage: number;
}

export function sampleGrid(image: ImageData): GridSample {
  const { width, height, data } = image;
  const cellW = width / GRID_W;
  const cellH = height / GRID_H;
  const grid = new Uint8ClampedArray(GRID_W * GRID_H);
  const rArr = new Float32Array(GRID_W * GRID_H);
  const gArr = new Float32Array(GRID_W * GRID_H);
  const bArr = new Float32Array(GRID_W * GRID_H);
  let sumLuma = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let leafCells = 0;
  let bodyCells = 0;

  for (let gy = 0; gy < GRID_H; gy++) {
    const y0 = Math.floor(gy * cellH);
    const y1 = Math.max(y0 + 1, Math.floor((gy + 1) * cellH));
    for (let gx = 0; gx < GRID_W; gx++) {
      const x0 = Math.floor(gx * cellW);
      const x1 = Math.max(x0 + 1, Math.floor((gx + 1) * cellW));
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 4) {
        for (let x = x0; x < x1; x += 4) {
          const idx = (y * width + x) * 4;
          r += data[idx];
          g += data[idx + 1];
          b += data[idx + 2];
          count++;
        }
      }
      r = Math.round(r / count);
      g = Math.round(g / count);
      b = Math.round(b / count);
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const i = gy * GRID_W + gx;
      grid[i] = luma;
      rArr[i] = r;
      gArr[i] = g;
      bArr[i] = b;
      sumLuma += luma;
      sumR += r;
      sumG += g;
      sumB += b;
      // 桑叶:绿色显著占优且有一定饱和度
      if (g > r + 18 && g > b + 12 && g > 55) leafCells++;
      // 蚕体:高亮、低饱和的浅色团块
      if (luma > 150 && Math.max(r, g, b) - Math.min(r, g, b) < 38) bodyCells++;
    }
  }
  const cells = GRID_W * GRID_H;
  return {
    grid,
    r: rArr,
    g: gArr,
    b: bArr,
    meanLuma: sumLuma / cells,
    meanR: sumR / cells,
    meanG: sumG / cells,
    meanB: sumB / cells,
    leafCoverage: leafCells / cells,
    bodyCoverage: bodyCells / cells,
  };
}

export function analyzeFrame(frame: number, image: ImageData, prev: GridSample | null): {
  metrics: FrameMetrics;
  sample: GridSample;
} {
  const s = sampleGrid(image);
  let activity = 0;
  let feedingDelta = 0;
  if (prev) {
    let diffSum = 0;
    const cells = GRID_W * GRID_H;
    for (let i = 0; i < cells; i++) {
      diffSum += Math.abs(s.grid[i] - prev.grid[i]);
    }
    // 归一到 0-1:按 192x108 网格实测标定,食桑期蚕蠕动的平均灰度差约 2-6,
    // 除以 12 后落在 0.15-0.5;眠期/夜里近乎静止接近 0,大幅运动饱和到 1
    activity = Math.min(1, diffSum / cells / 12);
    feedingDelta = Math.min(1, Math.abs(s.leafCoverage - prev.leafCoverage) * 6);
  }
  const warmShift = (s.meanR - s.meanB) / 2;
  return {
    metrics: {
      frame,
      activity,
      feedingDelta,
      leafCoverage: s.leafCoverage,
      bodyCoverage: s.bodyCoverage,
      meanLuma: s.meanLuma,
      warmShift,
      channelMean: [s.meanR, s.meanG, s.meanB],
    },
    sample: s,
  };
}
