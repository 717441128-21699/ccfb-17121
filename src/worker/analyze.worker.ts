/**
 * 分析 Web Worker：在后台线程运行完整的分音追踪 + 滑音拟合管线
 * （与 npm run verify 验收脚本、AudioWorklet 共用同一套 src/dsp 核心）。
 */
import { analyzeRecording } from '../dsp/analyze.js';

interface AnalyzeRequest {
  id: number;
  samples: ArrayBuffer;
  sr: number;
  takeId: string;
  velocityLabel: string;
}

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (e: MessageEvent<AnalyzeRequest>) => {
  const { id, samples, sr, takeId, velocityLabel } = e.data;
  try {
    const data = new Float32Array(samples);
    const result = analyzeRecording(data, sr, { takeId, velocityLabel });
    ctx.postMessage({ id, ok: true, result });
  } catch (err) {
    ctx.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
