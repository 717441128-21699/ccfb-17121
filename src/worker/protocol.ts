import type { BreedId, LightingScheme } from '../types';

/** 主线程与各 Worker 之间的消息协议 */

export interface ProgressMessage {
  type: 'progress';
  done: number;
  total: number;
  stage: string;
}

export interface ErrorMessage {
  type: 'worker-error';
  message: string;
  stack?: string;
}

// ---- 分析 Worker ----
export interface AnalyzeRequest {
  type: 'analyze';
  file: File;
}
export interface AnalyzeResult {
  type: 'analyze-done';
  width: number;
  height: number;
  frameCount: number;
  fps: number;
  durationSec: number;
  activity: Float32Array;
  feedingDelta: Float32Array;
  leafCoverage: Float32Array;
  bodyCoverage: Float32Array;
  meanLuma: Float32Array;
  warmShift: Float32Array;
  meanR: Float32Array;
  meanG: Float32Array;
  meanB: Float32Array;
}

// ---- 计算 Worker(评分 + 抽帧 + 色彩) ----
export interface ComputeRequest {
  type: 'compute';
  metrics: {
    activity: Float32Array;
    feedingDelta: Float32Array;
    leafCoverage: Float32Array;
    bodyCoverage: Float32Array;
    meanLuma: Float32Array;
    warmShift: Float32Array;
    meanR: Float32Array;
    meanG: Float32Array;
    meanB: Float32Array;
  };
  breed: BreedId | null;
  lighting: LightingScheme | null;
  manualOffsets: Float32Array;
  targetDurationSec: number;
  outputFps: number;
  /** 语义静止帧掩码(基于标注);全 0 表示无标注,退回纯视觉判定 */
  staticMask: Uint8Array;
}
export interface ComputeResult {
  type: 'compute-done';
  score: Float32Array;
  effectiveScore: Float32Array;
  sourceFrames: Int32Array;
  speedCurve: Float32Array;
  sampleCounts: Int32Array;
  brightness: Float32Array;
  warm: Float32Array;
  crossfade: Float32Array;
  achievedDurationSec: number;
  maxSpeedRatio: number;
}

// ---- 合成 Worker ----
export interface SynthRequest {
  type: 'synthesize';
  breed: BreedId;
  lighting: LightingScheme;
  width: number;
  height: number;
  fps: number;
  frameStride: number;
  bitrateBps: number;
  seedBase: number;
}
export interface SynthResult {
  type: 'synth-done';
  video: Blob;
  annotationJson: string;
  frameCount: number;
}

// ---- 渲染 Worker ----
export interface RenderRequest {
  type: 'render';
  file: File;
  sourceFrames: Int32Array;
  brightness: Float32Array;
  warm: Float32Array;
  crossfade: Float32Array;
  subtitles: string[];
  width: number;
  height: number;
  outputFps: number;
  bitrateBps: number;
  colorEnabled: boolean;
  subtitleEnabled: boolean;
}
export interface RenderResult {
  type: 'render-done';
  video: Blob;
  outputBytes: number;
}

export type WorkerRequest = AnalyzeRequest | ComputeRequest | SynthRequest | RenderRequest;
export type WorkerResult = AnalyzeResult | ComputeResult | SynthResult | RenderResult | ProgressMessage | ErrorMessage;

export function postProgress(target: DedicatedWorkerGlobalScope, stage: string, done: number, total: number) {
  target.postMessage({ type: 'progress', stage, done, total } satisfies ProgressMessage);
}

/** 包裹 worker 主逻辑,把 async 抛出的错误显式回传(worker.onerror 对 async 异常不可靠) */
export function handleWorker(
  target: DedicatedWorkerGlobalScope,
  fn: (data: never) => Promise<void>,
) {
  target.onmessage = async (ev: MessageEvent) => {
    try {
      await fn(ev.data as never);
    } catch (e) {
      const err = e as Error;
      target.postMessage({
        type: 'worker-error',
        message: err?.message ?? String(e),
        stack: err?.stack,
      } satisfies ErrorMessage);
    }
  };
}
