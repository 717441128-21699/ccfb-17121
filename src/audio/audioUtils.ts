/**
 * 音频工具：文件解码为单声道 Float32、AudioContext 单例、
 * 把 Take 采样包装成 AudioBuffer 播放、以及麦克风录音。
 */

let sharedCtx: AudioContext | null = null;

export function getAudioContext(): AudioContext {
  if (!sharedCtx) {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    sharedCtx = new Ctor();
  }
  if (sharedCtx.state === 'suspended') void sharedCtx.resume();
  return sharedCtx;
}

/** 解码音频文件（ArrayBuffer）为单声道 Float32 + 采样率。 */
export async function decodeAudioFile(data: ArrayBuffer): Promise<{ samples: Float32Array; sr: number }> {
  const ctx = getAudioContext();
  const buf = await ctx.decodeAudioData(data.slice(0));
  const sr = buf.sampleRate;
  const ch0 = buf.getChannelData(0);
  if (buf.numberOfChannels === 1) {
    return { samples: ch0.slice(), sr };
  }
  const mono = new Float32Array(ch0.length);
  for (let c = 1; c < buf.numberOfChannels; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < mono.length; i++) mono[i] += ch[i];
  }
  for (let i = 0; i < mono.length; i++) mono[i] /= buf.numberOfChannels;
  return { samples: mono, sr };
}

/** 把 Take 采样转为 AudioBuffer（用于播放/Worklet 图）。 */
export function toAudioBuffer(samples: Float32Array, sr: number): AudioBuffer {
  const ctx = getAudioContext();
  const buf = ctx.createBuffer(1, samples.length, sr);
  buf.copyToChannel(new Float32Array(samples), 0);
  return buf;
}

export interface PlaybackHandle {
  stop: () => void;
  onEnded?: () => void;
}

/** 简单播放（可指定音量），返回停止句柄。 */
export function playSamples(
  samples: Float32Array,
  sr: number,
  opts: { volume?: number; onEnded?: () => void } = {},
): PlaybackHandle {
  const ctx = getAudioContext();
  const buffer = toAudioBuffer(samples, sr);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const gain = ctx.createGain();
  gain.gain.value = opts.volume ?? 0.9;
  src.connect(gain).connect(ctx.destination);
  src.onended = () => opts.onEnded?.();
  src.start();
  return { stop: () => { try { src.onended = null; src.stop(); } catch { /* already stopped */ } }, onEnded: opts.onEnded };
}

export interface MicRecorder {
  stop: () => Promise<{ samples: Float32Array; sr: number; blob: Blob }>;
}

/** 启动麦克风录音（MediaRecorder）。停止后用 decodeAudioData 解码。 */
export async function startMicRecording(onLevel?: (level: number) => void): Promise<MicRecorder> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const ctx = getAudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  const src = ctx.createMediaStreamSource(stream);
  src.connect(analyser);
  const levelBuf = new Uint8Array(analyser.fftSize);
  let raf = 0;
  const tick = () => {
    analyser.getByteTimeDomainData(levelBuf);
    let sum = 0;
    for (let i = 0; i < levelBuf.length; i++) {
      const v = (levelBuf[i] - 128) / 128;
      sum += v * v;
    }
    onLevel?.(Math.sqrt(sum / levelBuf.length));
    raf = requestAnimationFrame(tick);
  };
  tick();

  const mimeCandidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
  const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks: BlobPart[] = [];
  rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
  rec.start(200);

  return {
    async stop() {
      cancelAnimationFrame(raf);
      stream.getTracks().forEach((t) => t.stop());
      src.disconnect();
      const blob = await new Promise<Blob>((resolve) => {
        rec.onstop = () => resolve(new Blob(chunks, { type: rec.mimeType || 'audio/webm' }));
        if (rec.state !== 'inactive') rec.stop();
        else resolve(new Blob(chunks, { type: rec.mimeType || 'audio/webm' }));
      });
      const arr = await blob.arrayBuffer();
      const decoded = await decodeAudioFile(arr);
      return { ...decoded, blob };
    },
  };
}

/** 加载并注册 AudioWorklet 处理器（带缓存）。workletUrl 由构建产物提供。 */
let workletLoaded = false;
export async function ensureTrackerWorklet(workletUrl = '/worklet/tracker.worklet.js'): Promise<AudioContext> {
  const ctx = getAudioContext();
  if (!workletLoaded) {
    await ctx.audioWorklet.addModule(workletUrl);
    workletLoaded = true;
  }
  return ctx;
}
