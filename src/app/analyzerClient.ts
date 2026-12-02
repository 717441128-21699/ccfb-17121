/**
 * Web Worker 分析客户端：把一声锣的采样交给 analyze.worker，
 * 追踪 + 滑音拟合都在 Worker 线程完成（界面不卡顿，<1s 返回）。
 */
import type { AnalysisResult } from '../dsp/analyze.js';

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: AnalysisResult;
  error?: string;
}

class AnalyzerClient {
  private worker: Worker | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (r: AnalysisResult) => void; reject: (e: Error) => void }>();

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    this.worker = new Worker(new URL('../worker/analyze.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const msg = e.data;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.ok && msg.result) p.resolve(msg.result);
      else p.reject(new Error(msg.error ?? 'Worker 分析失败'));
    };
    this.worker.onerror = (e) => {
      for (const [, p] of this.pending) p.reject(new Error(e.message || 'Worker 错误'));
      this.pending.clear();
    };
    return this.worker;
  }

  /** 分析一段录音。samples 会被复制后转移，原数组仍归 Take 所有（用于播放/Worklet）。 */
  analyze(
    samples: Float32Array,
    sr: number,
    meta: { takeId: string; velocityLabel: string },
  ): Promise<AnalysisResult> {
    const worker = this.ensureWorker();
    const id = ++this.seq;
    const copy = samples.slice();
    return new Promise<AnalysisResult>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage(
        { id, samples: copy.buffer, sr, takeId: meta.takeId, velocityLabel: meta.velocityLabel },
        [copy.buffer],
      );
    });
  }

  terminate(): void {
    this.worker?.terminate();
    this.worker = null;
    this.pending.clear();
  }
}

export const analyzerClient = new AnalyzerClient();
