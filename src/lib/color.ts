import type { ColorCorrection, FrameMetrics, LightingScheme, RenderPlan } from '../types';
import { lightSwitchMinutes } from './lifecycle';

/**
 * 色彩与亮度一致性校正。
 *
 * - 以白天自然光帧的亮度/色调中位数为基准,逐帧求增益,再在源时间轴上做大窗口
 *   平滑,使白天与夜里的亮度、色调「缓慢过渡到一致」,而不是每帧跳变;
 * - 开灯/关灯瞬间的阶跃,在成片侧检测亮度陡变(或利用已知开关灯分钟),
 *   生成 crossfade 权重,渲染器按权重把当前帧与上一输出帧混合,淡化跳变。
 * 校正量按「成片帧」对齐输出,渲染器直接逐帧取用。
 */

export interface ColorOptions {
  lighting?: LightingScheme | null;
  /** 源时间轴平滑半径(帧=模拟分钟) */
  smoothRadius?: number;
  /** 判定亮度跳变的阈值(0-255 量纲) */
  jumpLumaThreshold?: number;
  /** 跳变淡化过渡的成片帧数 */
  jumpFadeFrames?: number;
}

const COLOR_DEFAULTS = { smoothRadius: 45, jumpLumaThreshold: 45, jumpFadeFrames: 8 };

/** 保边平滑:只与亮度/暖调相近(同一光源)的邻帧做加权,跨越开关灯边界不混合 */
function edgePreservingSmooth(values: number[], metrics: FrameMetrics[], radius: number): number[] {
  const n = values.length;
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let wSum = 0;
    const refLuma = metrics[i].meanLuma;
    const refWarm = metrics[i].warmShift;
    for (let d = -radius; d <= radius; d++) {
      const j = Math.max(0, Math.min(n - 1, i + d));
      const lumaClose = Math.abs(metrics[j].meanLuma - refLuma) < 35;
      const warmClose = Math.abs(metrics[j].warmShift - refWarm) < 15;
      if (!lumaClose || !warmClose) continue;
      const spatial = Math.exp(-(d * d) / (2 * (radius / 2) ** 2));
      sum += values[j] * spatial;
      wSum += spatial;
    }
    out[i] = wSum > 0 ? sum / wSum : values[i];
  }
  return out;
}

function median(sample: number[]): number {
  if (sample.length === 0) return 128;
  const sorted = [...sample].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** 高斯窗平滑:边缘衰减柔和,昼夜边界不会像盒式窗那样产生阶梯泄漏 */
function gaussianSmooth(values: number[], radius: number, sigma: number): number[] {
  const n = values.length;
  const kernel: number[] = [];
  let kSum = 0;
  for (let d = -radius; d <= radius; d++) {
    const w = Math.exp(-(d * d) / (2 * sigma * sigma));
    kernel.push(w);
    kSum += w;
  }
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let d = -radius; d <= radius; d++) {
      const j = Math.max(0, Math.min(n - 1, i + d));
      sum += values[j] * kernel[d + radius];
    }
    out[i] = sum / kSum;
  }
  return out;
}

export function computeColorCorrection(
  metrics: FrameMetrics[],
  plan: RenderPlan,
  opts: ColorOptions = {},
): ColorCorrection {
  const cfg = { ...COLOR_DEFAULTS, ...opts };  const n = metrics.length;

  // 基准:取较亮的一半帧(白天/开灯)的中位数作为目标亮度,
  // 色调基准取 warmShift 中位数偏自然一侧
  const lumaSample: number[] = [];
  const warmSample: number[] = [];
  for (let i = 0; i < n; i += 10) {
    lumaSample.push(metrics[i].meanLuma);
    warmSample.push(metrics[i].warmShift);
  }
  // 目标亮度:所有「非暗场」帧(白天+开灯)的亮度中位数,避免被大量黑夜帧拉低
  const litLuma = lumaSample.filter((v) => v > 100);
  const targetLuma = median(litLuma.length > 0 ? litLuma : lumaSample);
  // 色调基准:取最亮 10% 的帧(自然光白天,排除暖灯)的暖调均值
  const indexed = lumaSample.map((l, i) => ({ l, w: warmSample[i] })).sort((a, b) => b.l - a.l);
  const topCount = Math.max(1, Math.floor(indexed.length * 0.1));
  const targetWarm = indexed.slice(0, topCount).reduce((s, x) => s + x.w, 0) / topCount;

  // 每源帧的原始校正量
  const rawGain = new Array<number>(n);
  const rawWarm = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const m = metrics[i];
    rawGain[i] = Math.max(0.45, Math.min(2.2, targetLuma / Math.max(16, m.meanLuma)));
    // 暖调差异最大约 ±45,除以 80 后落在 ±0.56,钳制放宽到 ±0.6 避免反号截断
    rawWarm[i] = Math.max(-0.6, Math.min(0.6, (targetWarm - m.warmShift) / 80));
  }
  // 大窗口高斯平滑:允许昼夜缓慢归一,禁止逐帧抖动。
  // 亮度跨晨昏渐变用大窗口;暖调做保边处理——灯段/白天/黑夜各自内部平滑,
  // 避免平滑核跨越光源边界把暖灯的正中和量稀释成负值
  const gainSmooth = gaussianSmooth(rawGain, cfg.smoothRadius, cfg.smoothRadius / 2);
  const warmSmooth = edgePreservingSmooth(rawWarm, metrics, 10);

  const outN = plan.sourceFrames.length;
  const brightness = new Array<number>(outN);
  const warm = new Array<number>(outN);
  const crossfade = new Array<number>(outN).fill(1);
  const usedLuma = new Array<number>(outN);

  for (let k = 0; k < outN; k++) {
    const f = plan.sourceFrames[k];
    brightness[k] = gainSmooth[f];
    warm[k] = warmSmooth[f];
    usedLuma[k] = metrics[f].meanLuma;
  }

  // 开关灯跳变:优先用已知开关灯分钟,否则用亮度陡变检测
  const knownSwitches = opts.lighting ? new Set(lightSwitchMinutes(opts.lighting)) : null;
  const markJump = (k0: number) => {
    for (let j = 0; j < cfg.jumpFadeFrames && k0 + j < outN; j++) {
      // 线性爬坡:靠近跳变点更多沿用前一帧,逐步回到当前帧
      crossfade[k0 + j] = Math.min(crossfade[k0 + j], (j + 1) / cfg.jumpFadeFrames);
    }
  };
  for (let k = 1; k < outN; k++) {
    const fPrev = plan.sourceFrames[k - 1];
    const fCur = plan.sourceFrames[k];
    const nearKnownSwitch =
      knownSwitches && [...knownSwitches].some((s) => Math.abs(s - fCur) <= Math.max(2, fCur - fPrev));
    const lumaJump = Math.abs(usedLuma[k] - usedLuma[k - 1]) >= cfg.jumpLumaThreshold;
    if (lumaJump || nearKnownSwitch) markJump(k);
  }

  return { brightness, warm, crossfade };
}

/**
 * 由亮度增益与暖调校正量得到 R/G/B 三通道乘数。
 * 约定:warmCorrection = targetWarm - frameWarm。
 * 灯帧偏暖(frameWarm 大)→ warmCorrection 为负 → 压红、提蓝,中和暖黄。
 */
export function channelMultipliers(brightness: number, warmCorrection: number): [number, number, number] {
  const w = warmCorrection;
  return [
    Math.max(0.2, brightness * (1 + 0.6 * w)),
    brightness,
    Math.max(0.2, brightness * (1 - 0.8 * w)),
  ];
}
