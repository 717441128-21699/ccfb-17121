/// <reference lib="webworker" />
import { Mp4Demuxer, ensureDecoderConfig } from '../codecs/demuxer';
import { Mp4Encoder } from '../codecs/encoder';
import type { RenderRequest, RenderResult } from './protocol';
import { postProgress, handleWorker } from './protocol';

const scope = self as DedicatedWorkerGlobalScope;

handleWorker(scope, async (raw: RenderRequest) => {
  if (raw.type !== 'render') return;
  const req = raw;
  const { width: w, height: h } = req;
  const demuxer = new Mp4Demuxer(req.file);
  const info = await demuxer.open();

  const work = new OffscreenCanvas(w, h);
  const wctx = work.getContext('2d')!;
  const cache = new OffscreenCanvas(w, h);
  const cctx = cache.getContext('2d')!;
  const prevOut = new OffscreenCanvas(w, h);
  const pctx = prevOut.getContext('2d')!;

  const outN = req.sourceFrames.length;
  const encoder = new Mp4Encoder(
    { width: w, height: h, fps: req.outputFps, bitrateBps: req.bitrateBps },
    outN,
  );

  const drawSubtitle = (text: string) => {
    if (!req.subtitleEnabled) return;
    wctx.save();
    wctx.font = 'bold 34px "Microsoft YaHei", "PingFang SC", sans-serif';
    const padding = 14;
    const metrics = wctx.measureText(text);
    const boxW = metrics.width + padding * 2;
    const boxH = 52;
    const x = 28;
    const y = 26;
    wctx.fillStyle = 'rgba(20,24,20,0.55)';
    wctx.fillRect(x, y, boxW, boxH);
    wctx.fillStyle = '#f4f1e6';
    wctx.textBaseline = 'middle';
    wctx.fillText(text, x + padding, y + boxH / 2 + 1);
    wctx.restore();
  };

  const renderOutput = async (k: number) => {
    const xfade = req.crossfade[k];
    wctx.globalCompositeOperation = 'source-over';
    wctx.clearRect(0, 0, w, h);
    if (xfade < 1 && k > 0) {
      wctx.globalAlpha = 1 - xfade;
      wctx.drawImage(prevOut, 0, 0);
      wctx.globalAlpha = xfade;
      wctx.drawImage(cache, 0, 0, w, h);
      wctx.globalAlpha = 1;
    } else {
      wctx.drawImage(cache, 0, 0, w, h);
    }
    if (req.colorEnabled) {
      const b = req.brightness[k];
      const warm = req.warm[k];
      const clamp255 = (v: number) => Math.max(1, Math.min(255, Math.round(v)));
      const br = clamp255(b * (1 + 0.6 * warm) * 255);
      const bg = clamp255(b * 255);
      const bb = clamp255(b * (1 - 0.8 * warm) * 255);
      wctx.globalCompositeOperation = 'multiply';
      wctx.fillStyle = `rgb(${br},${bg},${bb})`;
      wctx.fillRect(0, 0, w, h);
      wctx.globalCompositeOperation = 'source-over';
    }
    drawSubtitle(req.subtitles[k] ?? '');
    await encoder.addFrame({ canvas: work, timestamp: Math.round((k * 1_000_000) / req.outputFps) });
    pctx.clearRect(0, 0, w, h);
    pctx.drawImage(work, 0, 0);
  };

  let k = 0; // 下一个待输出帧
  let decodeIndex = 0;
  let workerError: Error | null = null;
  let pending = 0; // 已解码但尚未完成渲染的帧数
  // 处理链:把每个解码帧的异步渲染串成严格顺序的 promise 链,
  // output 回调只同步入队,所有 async 工作在链上排队,避免并发踩解码器状态
  let chain: Promise<void> = Promise.resolve();

  const enqueueFrame = (frame: VideoFrame) => {
    const myDecodeIndex = decodeIndex++;
    pending++;
    chain = chain.then(async () => {
      try {
        if (k < outN && req.sourceFrames[k] === myDecodeIndex) {
          cctx.clearRect(0, 0, w, h);
          cctx.drawImage(frame, 0, 0, w, h);
        }
        while (k < outN && req.sourceFrames[k] === myDecodeIndex) {
          await renderOutput(k);
          k++;
        }
        if (k % 100 === 0) postProgress(scope, '渲染编码成片', k, outN);
      } catch (e) {
        workerError = e instanceof Error ? e : new Error(String(e));
      } finally {
        frame.close();
        pending--;
      }
    });
  };

  const decoder = new VideoDecoder({
    output: (frame) => enqueueFrame(frame),
    error: (e) => {
      workerError = e instanceof Error ? e : new Error(String(e));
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

  // 背压:同时限制「解码器队列」和「待渲染帧数」,防止内存膨胀与状态竞争
  const waitForRoom = () =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (workerError) return reject(workerError);
        if (decoder.decodeQueueSize < 8 && pending < 16) return resolve();
        setTimeout(check, 4);
      };
      check();
    });

  for (;;) {
    if (workerError) throw workerError;
    const item = await demuxer.next();
    if (!item) break;
    decoder.decode(item.chunk);
    await waitForRoom();
  }
  await decoder.flush();
  await chain; // 等所有已入队帧渲染完成
  if (workerError) throw workerError;
  decoder.close();

  if (k !== outN) {
    throw new Error(`抽帧计划引用了不存在的源帧:已渲染 ${k}/${outN}`);
  }
  const blob = await encoder.finalize();
  const result: RenderResult = { type: 'render-done', video: blob, outputBytes: blob.size };
  scope.postMessage(result);
});
