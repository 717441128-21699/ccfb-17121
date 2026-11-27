import { Muxer, ArrayBufferTarget } from 'mp4-muxer';

export interface EncodeOptions {
  width: number;
  height: number;
  fps: number;
  bitrateBps: number;
  codec?: string;
}

export interface FrameTicket {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  timestamp: number; // 微秒
}

/**
 * WebCodecs H.264 编码 + mp4-muxer 封装。
 * 输出带 fastStart 的 MP4,可直接双击播放/拖进剪辑软件时间线。
 */
export class Mp4Encoder {
  private muxer: Muxer<ArrayBufferTarget>;
  private encoder: VideoEncoder;
  private frameCount = 0;
  private encoderError: Error | null = null;
  private readonly frameDurationUs: number;
  readonly framesTotal: number;

  constructor(opts: EncodeOptions, framesTotal: number) {
    this.framesTotal = framesTotal;
    this.frameDurationUs = Math.round(1_000_000 / opts.fps);
    this.muxer = new Muxer({
      target: new ArrayBufferTarget(),
      video: { codec: 'avc', width: opts.width, height: opts.height },
      fastStart: 'in-memory',
    });
    this.encoder = new VideoEncoder({
      output: (chunk, meta) => this.muxer.addVideoChunk(chunk, meta),
      // 异步回调里 throw 无法被调用方捕获,记录下来在 await 点抛出
      error: (e) => {
        this.encoderError = e instanceof Error ? e : new Error(String(e));
      },
    });
    const codec = opts.codec ?? 'avc1.640028'; // H.264 High@L4.0,1080p 通用
    this.encoder.configure({
      codec,
      width: opts.width,
      height: opts.height,
      bitrate: opts.bitrateBps,
      framerate: opts.fps,
      latencyMode: 'quality',
    });
  }

  private throwIfErrored() {
    if (this.encoderError) throw this.encoderError;
  }

  async addFrame(ticket: FrameTicket): Promise<void> {
    this.throwIfErrored();
    const frame = new VideoFrame(ticket.canvas, {
      timestamp: ticket.timestamp,
      duration: this.frameDurationUs,
    });
    this.encoder.encode(frame);
    frame.close();
    // 背压:队列太深时等待一次 dequeue 事件再继续。
    // 不能轮询「降到某个阈值」——低帧率(如 1fps)下硬件编码器按真实节奏出帧,
    // 阈值可能长时间达不到而死等;dequeue 事件每输出一帧就触发,可靠且及时。
    if (this.encoder.encodeQueueSize > 24) {
      await new Promise<void>((resolve, reject) => {
        const onDequeue = () => {
          this.encoder.removeEventListener('dequeue', onDequeue);
          if (this.encoderError) reject(this.encoderError);
          else resolve();
        };
        this.encoder.addEventListener('dequeue', onDequeue);
      });
    }
    this.frameCount++;
  }

  async finalize(): Promise<Blob> {
    this.throwIfErrored();
    await this.encoder.flush();
    this.throwIfErrored();
    this.muxer.finalize();
    const buffer = this.muxer.target.buffer;
    return new Blob([buffer], { type: 'video/mp4' });
  }

  get count() {
    return this.frameCount;
  }
}
