import AnalyzeWorker from './worker/analyze.worker?worker';
import ComputeWorker from './worker/compute.worker?worker';
import SynthWorker from './worker/synth.worker?worker';
import RenderWorker from './worker/render.worker?worker';
import type {
  AnalyzeRequest,
  AnalyzeResult,
  ComputeRequest,
  ComputeResult,
  RenderRequest,
  RenderResult,
  SynthRequest,
  SynthResult,
} from './worker/protocol';

export interface Progress {
  stage: string;
  done: number;
  total: number;
}

function runWorker<TResult>(
  worker: Worker,
  payload: unknown,
  transfer: Transferable[],
  onProgress: (p: Progress) => void,
): Promise<TResult> {
  return new Promise<TResult>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { type: string } & Record<string, unknown>;
      if (msg.type === 'progress') {
        onProgress({ stage: msg.stage as string, done: msg.done as number, total: msg.total as number });
      } else if (msg.type === 'worker-error') {
        reject(new Error((msg.stack as string) || (msg.message as string)));
      } else if (msg.type.endsWith('-done')) {
        resolve(msg as unknown as TResult);
      }
    };
    worker.onerror = (e) => reject(new Error(e.message));
    worker.postMessage(payload, transfer);
  });
}

export function runAnalysis(
  req: AnalyzeRequest,
  onProgress: (p: Progress) => void,
): Promise<AnalyzeResult> {
  // File 不放入 transfer 列表:转移(detach)后主线程后续渲染还要用同一个 File
  return runWorker(new AnalyzeWorker(), req, [], onProgress);
}

export function runCompute(
  req: ComputeRequest,
  onProgress: (p: Progress) => void,
): Promise<ComputeResult> {
  // 指标与手动偏移数组在 store 中还要复用,不转移,走结构化克隆
  return runWorker(new ComputeWorker(), req, [], onProgress);
}

export function runSynthesis(
  req: SynthRequest,
  onProgress: (p: Progress) => void,
): Promise<SynthResult> {
  return runWorker(new SynthWorker(), req, [], onProgress);
}

export function runRender(
  req: RenderRequest,
  onProgress: (p: Progress) => void,
): Promise<RenderResult> {
  // File 走结构化克隆而非转移,避免 detach;仅转移定长类型化数组
  const transfer: Transferable[] = [
    req.sourceFrames.buffer,
    req.brightness.buffer,
    req.warm.buffer,
    req.crossfade.buffer,
  ];
  return runWorker(new RenderWorker(), req, transfer, onProgress);
}
