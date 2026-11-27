/// <reference lib="webworker" />
import { Mp4Demuxer, ensureDecoderConfig } from '../codecs/demuxer';
import { analyzeFrame, type GridSample } from '../lib/metrics';
import type { AnalyzeRequest, AnalyzeResult } from './protocol';
import { postProgress, handleWorker } from './protocol';

const scope = self as DedicatedWorkerGlobalScope;

handleWorker(scope, async (raw: AnalyzeRequest) => {
  if (raw.type !== 'analyze') return;
  const demuxer = new Mp4Demuxer(raw.file);
  const info = await demuxer.open();

  const A_W = 480;
  const A_H = Math.round((A_W * info.height) / info.width);
  const canvas = new OffscreenCanvas(A_W, A_H);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

  const total = info.frameCount;
  const activity = new Float32Array(total);
  const feedingDelta = new Float32Array(total);
  const leaf = new Float32Array(total);
  const body = new Float32Array(total);
  const luma = new Float32Array(total);
  const warm = new Float32Array(total);
  const rMean = new Float32Array(total);
  const gMean = new Float32Array(total);
  const bMean = new Float32Array(total);

  let prev: GridSample | null = null;
  let frameIndex = 0;
  let decoderError: Error | null = null;
  // 每解码出一帧就在回调里顺序分析;VideoDecoder 保证按呈现顺序回调
  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        ctx.drawImage(frame, 0, 0, A_W, A_H);
        const image = ctx.getImageData(0, 0, A_W, A_H);
        const { metrics, sample } = analyzeFrame(frameIndex, image, prev);
        prev = sample;
        activity[frameIndex] = metrics.activity;
        feedingDelta[frameIndex] = metrics.feedingDelta;
        leaf[frameIndex] = metrics.leafCoverage;
        body[frameIndex] = metrics.bodyCoverage;
        luma[frameIndex] = metrics.meanLuma;
        warm[frameIndex] = metrics.warmShift;
        rMean[frameIndex] = metrics.channelMean[0];
        gMean[frameIndex] = metrics.channelMean[1];
        bMean[frameIndex] = metrics.channelMean[2];
        frameIndex++;
        frame.close();
        if (frameIndex % 100 === 0) postProgress(scope, '分析活动量', frameIndex, total);
      } catch (e) {
        decoderError = e instanceof Error ? e : new Error(String(e));
      }
    },
    error: (e) => {
      decoderError = e instanceof Error ? e : new Error(String(e));
    },
  });

  const config = await ensureDecoderConfig({
    codec: info.codec,
    codedWidth: info.width,
    codedHeight: info.height,
    description: info.description.byteLength > 0 ? info.description : undefined,
    optimizeForLatency: true,
  });
  decoder.configure(config);

  // 背压:用 dequeue 事件等待队列消化,避免 setTimeout 轮询在低帧率下死等
  const waitForRoom = () =>
    new Promise<void>((resolve, reject) => {
      if (decoder.decodeQueueSize < 12) return resolve();
      const onDequeue = () => {
        if (decoderError) {
          decoder.removeEventListener('dequeue', onDequeue);
          reject(decoderError);
        } else if (decoder.decodeQueueSize < 12) {
          decoder.removeEventListener('dequeue', onDequeue);
          resolve();
        }
      };
      decoder.addEventListener('dequeue', onDequeue);
    });

  for (;;) {
    if (decoderError) throw decoderError;
    const item = await demuxer.next();
    if (!item) break;
    decoder.decode(item.chunk);
    await waitForRoom();
  }
  await decoder.flush();
  if (decoderError) throw decoderError;
  decoder.close();

  const result: AnalyzeResult = {
    type: 'analyze-done',
    width: info.width,
    height: info.height,
    frameCount: frameIndex,
    fps: Math.round(frameIndex / Math.max(0.001, info.durationSec)),
    durationSec: info.durationSec,
    activity,
    feedingDelta,
    leafCoverage: leaf,
    bodyCoverage: body,
    meanLuma: luma,
    warmShift: warm,
    meanR: rMean,
    meanG: gMean,
    meanB: bMean,
  };
  scope.postMessage(result);
});
