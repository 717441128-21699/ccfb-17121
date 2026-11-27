import type {
  AnnotationFile,
  BreedId,
  ColorCorrection,
  FrameMetrics,
  LightingScheme,
  ProjectState,
  RenderPlan,
  ScoredFrame,
} from './types';
import { scoreFrames } from './lib/scoring';
import { planSampling } from './lib/planner';
import { computeColorCorrection } from './lib/color';
import { buildPhaseTable } from './lib/lifecycle';
import { BREEDS } from './lib/breeds';
import { runCompute } from './worker-client';

/**
 * 极简发布订阅状态中心。Worker 返回的大数组转成领域对象存这里,
 * 四个页面只读订阅、通过 action 修改。
 */
export type PageId = 'import' | 'curve' | 'timeline' | 'export';

export interface StoreState {
  page: PageId;
  busy: boolean;
  busyStage: string;
  busyDone: number;
  busyTotal: number;
  error: string | null;
  videoFile: File | null;
  annotation: AnnotationFile | null;
  breed: BreedId | null;
  lighting: LightingScheme | null;
  width: number;
  height: number;
  sourceFps: number;
  sourceFrameCount: number;
  sourceDurationSec: number;
  metrics: FrameMetrics[];
  scored: ScoredFrame[];
  plan: RenderPlan | null;
  correction: ColorCorrection | null;
  targetDurationSec: number;
  outputFps: number;
  bitrateBps: number;
  colorEnabled: boolean;
  subtitleEnabled: boolean;
  outputBlob: Blob | null;
  outputUrl: string | null;
}

const initial: StoreState = {
  page: 'import',
  busy: false,
  busyStage: '',
  busyDone: 0,
  busyTotal: 1,
  error: null,
  videoFile: null,
  annotation: null,
  breed: null,
  lighting: null,
  width: 1920,
  height: 1080,
  sourceFps: 1,
  sourceFrameCount: 0,
  sourceDurationSec: 0,
  metrics: [],
  scored: [],
  plan: null,
  correction: null,
  targetDurationSec: 180,
  outputFps: 30,
  bitrateBps: 7_500_000,
  colorEnabled: true,
  subtitleEnabled: true,
  outputBlob: null,
  outputUrl: null,
};

type Listener = (state: StoreState) => void;

class Store {
  private state: StoreState = { ...initial };
  private listeners = new Set<Listener>();

  get(): StoreState {
    return this.state;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  set(patch: Partial<StoreState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn(this.state);
  }

  /** 分析完成后重建指标与评分 */
  setAnalysis(
    arrays: {
      activity: Float32Array;
      feedingDelta: Float32Array;
      leafCoverage: Float32Array;
      bodyCoverage: Float32Array;
      meanLuma: Float32Array;
      warmShift: Float32Array;
      meanR: Float32Array;
      meanG: Float32Array;
      meanB: Float32Array;
    },
    meta: { width: number; height: number; frameCount: number; fps: number; durationSec: number },
  ) {
    const metrics: FrameMetrics[] = new Array(meta.frameCount);
    for (let i = 0; i < meta.frameCount; i++) {
      metrics[i] = {
        frame: i,
        activity: arrays.activity[i],
        feedingDelta: arrays.feedingDelta[i],
        leafCoverage: arrays.leafCoverage[i],
        bodyCoverage: arrays.bodyCoverage[i],
        meanLuma: arrays.meanLuma[i],
        warmShift: arrays.warmShift[i],
        channelMean: [arrays.meanR[i], arrays.meanG[i], arrays.meanB[i]],
      };
    }
    const phaseTable = this.state.breed ? buildPhaseTable(BREEDS[this.state.breed]) : null;
    const scored = scoreFrames(metrics, { phaseTable });
    this.set({
      metrics,
      scored,
      width: meta.width,
      height: meta.height,
      sourceFps: meta.fps,
      sourceFrameCount: meta.frameCount,
      sourceDurationSec: meta.durationSec,
      plan: null,
      correction: null,
      outputBlob: null,
    });
  }

  /** 基于标注生成语义静止帧掩码;无标注返回全 0 */
  private buildStaticMask(): Uint8Array {
    const { annotation, scored } = this.state;
    const mask = new Uint8Array(scored.length);
    if (!annotation) return mask;
    for (let i = 0; i < scored.length; i++) {
      const a = annotation.frames[Math.min(i, annotation.frames.length - 1)];
      if (!a) continue;
      const sleepPhase = a.phase.startsWith('molt') || a.phase === 'cocoon' || a.phase === 'pupa';
      const idleDark = a.light === 'dark' && !a.feeding && !a.ecdysis;
      if (sleepPhase || idleDark) mask[i] = 1;
    }
    return mask;
  }

  /** 手动调整后重新规划抽帧与色彩(主线程,小数据量/兜底路径) */
  recompute() {
    const { scored, targetDurationSec, outputFps, lighting } = this.state;
    if (scored.length < 2) return;
    const mask = this.buildStaticMask();
    const hasMask = mask.some((v) => v === 1);
    const plan = planSampling(scored, {
      targetDurationSec,
      outputFps,
      isStaticFrame: hasMask ? (f: number) => mask[f] === 1 : undefined,
    });
    const correction = computeColorCorrection(this.state.metrics, plan, { lighting });
    this.set({ plan, correction, outputBlob: null });
  }

  /** 在计算 Worker 中重算评分/抽帧/色彩,避免阻塞 UI(主路径) */
  async recomputeInWorker(): Promise<void> {
    const { scored, metrics, breed, lighting, targetDurationSec, outputFps } = this.state;
    if (scored.length < 2) return;
    const n = metrics.length;
    const pick = (fn: (m: FrameMetrics) => number) => {
      const arr = new Float32Array(n);
      for (let i = 0; i < n; i++) arr[i] = fn(metrics[i]);
      return arr;
    };
    const result = await runCompute(
      {
        type: 'compute',
        metrics: {
          activity: pick((m) => m.activity),
          feedingDelta: pick((m) => m.feedingDelta),
          leafCoverage: pick((m) => m.leafCoverage),
          bodyCoverage: pick((m) => m.bodyCoverage),
          meanLuma: pick((m) => m.meanLuma),
          warmShift: pick((m) => m.warmShift),
          meanR: pick((m) => m.channelMean[0]),
          meanG: pick((m) => m.channelMean[1]),
          meanB: pick((m) => m.channelMean[2]),
        },
        breed,
        lighting,
        manualOffsets: Float32Array.from(scored.map((s) => s.manualOffset)),
        targetDurationSec,
        outputFps,
        staticMask: this.buildStaticMask(),
      },
      () => {},
    );
    // 用 Worker 结果回填手动调整后的分数
    const rescored = scored.map((s, i) => ({
      ...s,
      score: result.score[i],
      effectiveScore: result.effectiveScore[i],
    }));
    const plan: RenderPlan = {
      sourceFrames: Array.from(result.sourceFrames),
      speedCurve: Array.from(result.speedCurve),
      outputFps,
      targetDurationSec,
      achievedDurationSec: result.achievedDurationSec,
      sampleCounts: Array.from(result.sampleCounts),
    };
    const correction: ColorCorrection = {
      brightness: Array.from(result.brightness),
      warm: Array.from(result.warm),
      crossfade: Array.from(result.crossfade),
    };
    this.set({ scored: rescored, plan, correction, outputBlob: null });
  }

  setVideo(file: File, annotation: AnnotationFile | null) {
    if (this.state.outputUrl) URL.revokeObjectURL(this.state.outputUrl);
    this.set({
      videoFile: file,
      annotation,
      breed: annotation?.breed ?? null,
      lighting: annotation?.lighting ?? null,
      metrics: [],
      scored: [],
      plan: null,
      correction: null,
      outputBlob: null,
      outputUrl: null,
      error: null,
    });
  }

  reset() {
    if (this.state.outputUrl) URL.revokeObjectURL(this.state.outputUrl);
    this.state = { ...initial };
    for (const fn of this.listeners) fn(this.state);
  }
}

export const store = new Store();
export type ProjectSnapshot = ProjectState;

// 开发期可观测性:便于调试与端到端探针读取内部状态
if (typeof window !== 'undefined') {
  (window as unknown as { __store?: Store }).__store = store;
}
