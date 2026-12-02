/**
 * 一次录音的完整分析：分音追踪 → 逐分音滑音拟合。
 * Web Worker 与 Node 验收脚本共用此入口，保证“测的就是跑的”。
 */

import { trackPartials, type TrackResult } from './tracker.js';
import { fitGlide, type GlideFit, type TakeFit } from './fit.js';

export interface AnalyzeOptions {
  takeId?: string;
  velocityLabel?: string;
  /** 透传给 trackPartials */
  track?: Parameters<typeof trackPartials>[2];
  /** 透传给 fitGlide */
  fit?: Parameters<typeof fitGlide>[1];
}

export interface AnalysisResult extends TakeFit {
  trackResult: TrackResult;
  /** 从样本到结果的总耗时 ms（不含解码） */
  totalMs: number;
}

export function analyzeRecording(
  samples: ArrayLike<number>,
  sr: number,
  opts: AnalyzeOptions = {},
): AnalysisResult {
  const t0 = performanceNow();
  const trackResult = trackPartials(samples, sr, opts.track ?? {});
  const tTrack = performanceNow();

  const fits: GlideFit[] = [];
  for (const tr of trackResult.tracks) {
    const gf = fitGlide(tr, opts.fit ?? {});
    if (gf) fits.push(gf);
  }
  const tFit = performanceNow();

  return {
    takeId: opts.takeId ?? 'take',
    velocityLabel: opts.velocityLabel ?? '未知',
    fits,
    tracks: trackResult.tracks,
    sr,
    trackResult,
    elapsedMs: tFit - tTrack,
    totalMs: tFit - t0,
  };
}

/** 跨环境的高精度计时（Node 与浏览器都有 performance）。 */
function performanceNow(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}
