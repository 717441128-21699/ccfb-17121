/**
 * 应用全局状态：录音素材（Take）、Worker 分析结果、当前页与选择。
 * 轻量发布订阅，各页面在 render 时读取快照并订阅变更。
 */
import type { AnalysisResult } from '../dsp/analyze.js';

export type TakeSource = 'file' | 'synth' | 'mic';
export type VelocityLabel = '轻敲' | '中敲' | '重敲' | '未知';

export interface Take {
  id: string;
  name: string;
  source: TakeSource;
  samples: Float32Array;
  sr: number;
  duration: number;
  peak: number;
  rms: number;
  velocity: VelocityLabel;
  /** 参与多力度互证/建议融合 */
  fuse: boolean;
  createdAt: number;
  /** 合成/来源说明 */
  kind?: string;
}

export interface Toast {
  id: number;
  kind: 'info' | 'success' | 'error';
  text: string;
}

export interface AppState {
  page: 'import' | 'track' | 'fit' | 'advice';
  takes: Take[];
  analyses: Record<string, AnalysisResult>;
  analyzingIds: Record<string, boolean>;
  progress: Record<string, number>;
  selectedTakeId: string | null;
  selectedPartialTrackId: number | null;
  gongTypeId: string;
  toasts: Toast[];
  /** Track 页实时 Worklet 状态 */
  liveTracking: boolean;
}

type Listener = (s: AppState) => void;

const state: AppState = {
  page: 'import',
  takes: [],
  analyses: {},
  analyzingIds: {},
  progress: {},
  selectedTakeId: null,
  selectedPartialTrackId: null,
  gongTypeId: 'huyin',
  toasts: [],
  liveTracking: false,
};

const listeners = new Set<Listener>();
let toastSeq = 1;

export const store = {
  get(): AppState {
    return state;
  },
  subscribe(fn: Listener): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  emit(): void {
    for (const fn of listeners) fn(state);
  },
  setPage(page: AppState['page']): void {
    state.page = page;
    this.emit();
  },
  addTake(take: Take): void {
    state.takes.push(take);
    if (!state.selectedTakeId) state.selectedTakeId = take.id;
    this.emit();
  },
  removeTake(id: string): void {
    state.takes = state.takes.filter((t) => t.id !== id);
    delete state.analyses[id];
    delete state.analyzingIds[id];
    if (state.selectedTakeId === id) state.selectedTakeId = state.takes[0]?.id ?? null;
    this.emit();
  },
  updateTake(id: string, patch: Partial<Take>): void {
    const t = state.takes.find((x) => x.id === id);
    if (t) Object.assign(t, patch);
    this.emit();
  },
  selectTake(id: string): void {
    state.selectedTakeId = id;
    state.selectedPartialTrackId = null;
    this.emit();
  },
  selectPartial(trackId: number | null): void {
    state.selectedPartialTrackId = trackId;
    this.emit();
  },
  setGongType(id: string): void {
    state.gongTypeId = id;
    this.emit();
  },
  setAnalyzing(id: string, on: boolean, progress = 0): void {
    state.analyzingIds[id] = on;
    state.progress[id] = progress;
    this.emit();
  },
  setAnalysis(id: string, result: AnalysisResult): void {
    state.analyses[id] = result;
    state.analyzingIds[id] = false;
    state.progress[id] = 1;
    this.emit();
  },
  setLiveTracking(on: boolean): void {
    if (state.liveTracking === on) return;
    state.liveTracking = on;
    this.emit();
  },
  toast(kind: Toast['kind'], text: string, ttl = 4200): void {
    const id = toastSeq++;
    state.toasts.push({ id, kind, text });
    this.emit();
    window.setTimeout(() => {
      state.toasts = state.toasts.filter((t) => t.id !== id);
      this.emit();
    }, ttl);
  },
};

export function makeTakeId(): string {
  return `take-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function measureLevels(samples: Float32Array): { peak: number; rms: number } {
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
    sumSq += samples[i] * samples[i];
  }
  return { peak, rms: Math.sqrt(sumSq / Math.max(1, samples.length)) };
}

/** 取当前选中的 Take（若没有则返回第一个）。 */
export function currentTake(s: AppState = store.get()): Take | null {
  return s.takes.find((t) => t.id === s.selectedTakeId) ?? s.takes[0] ?? null;
}
