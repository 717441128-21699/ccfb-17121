// @ts-nocheck
/**
 * AudioWorklet 实时分音追踪处理器（运行在 AudioWorkletGlobalScope）。
 *
 * 逐采样接收音频块，用与离线/验收完全相同的 StreamingTracker 核心
 * （贪心减谱发现种子 → 顺序坐标精修 → 帧间预测），每出一帧就把
 * 各分音的时刻/频率/振幅 postMessage 给主线程渲染。
 *
 * 本文件经 `npm run build:worklet`（esbuild 打包，含 dsp 核心）
 * 输出到 public/worklet/tracker.worklet.js，由主线程 addModule 加载。
 */
import { StreamingTracker, type StreamFrame } from '../dsp/tracker.js';

const sr: number =
  typeof (globalThis as { sampleRate?: number }).sampleRate === 'number'
    ? (globalThis as { sampleRate: number }).sampleRate
    : 44100;

class GongTrackerProcessor extends AudioWorkletProcessor {
  private tracker: StreamingTracker;

  constructor() {
    super();
    // 实时路径用稍大的帧跳（46ms）控制音频线程开销；发现窗 12288
    // 足够锁定主要分音，近拍精细分离以 Worker 离线高精度结果为准。
    this.tracker = new StreamingTracker(sr, {
      window: 8192,
      hop: 2048,
      discoverWindow: 12288,
      maxK: 9,
      sweeps: 2,
    });
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    const channel = input && input.length > 0 ? input[0] : null;
    if (channel && channel.length > 0) {
      const frames: StreamFrame[] = this.tracker.push(channel);
      for (const frame of frames) {
        this.port.postMessage({ type: 'frame', ...frame });
      }
    }
    // 始终返回 true 保持处理器存活（播放停止后由主线程断开节点）
    return true;
  }
}

registerProcessor('gong-tracker', GongTrackerProcessor);
