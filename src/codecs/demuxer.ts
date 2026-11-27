import MP4Box from 'mp4box';

export interface DemuxerInfo {
  width: number;
  height: number;
  codec: string;
  frameCount: number;
  timescale: number;
  durationSec: number;
  description: ArrayBuffer;
}

export interface DemuxedChunk {
  chunk: EncodedVideoChunk;
  isSync: boolean;
}

/**
 * mp4box 解封装:浏览器端顺序读取 MP4,输出 EncodedVideoChunk 给 VideoDecoder。
 * 读取按 4MB 分块进行,不把整个文件读入内存。
 */
export class Mp4Demuxer {
  private mp4 = MP4Box.createFile();
  private resolveReady: ((info: DemuxerInfo) => void) | null = null;
  private rejectReady: ((err: Error) => void) | null = null;
  private infoPromise: Promise<DemuxerInfo> | null = null;
  private sampleQueue: DemuxedChunk[] = [];
  private waiters: Array<(c: DemuxedChunk | null) => void> = [];
  private finished = false;

  constructor(private file: File) {
    this.mp4.onError = (reason) => {
      const err = new Error(`MP4 解封装失败:${reason}`);
      this.rejectReady?.(err);
      this.drainNull(err);
    };
    this.mp4.onReady = (info) => {
      const track = info.tracks.find((t) => t.type === 'video');
      if (!track || !track.video) {
        this.rejectReady?.(new Error('文件中没有视频轨'));
        return;
      }
      // 该 mp4box 版本无 selectTracks;setExtractionOptions 隐含选中该轨,start 后开始抽帧
      this.mp4.setExtractionOptions(track.id, null, { nbSamples: 100 });
      this.mp4.start();
      const description = this.extractAvcDescription(track);
      this.resolveReady?.({
        width: track.video.width,
        height: track.video.height,
        codec: track.codec,
        frameCount: track.nb_samples ?? track.video.nb_samples,
        timescale: track.video.timescale,
        durationSec: track.video.duration / track.video.timescale,
        description,
      });
    };
    this.mp4.onSamples = (_id, _user, samples) => {
      for (const s of samples) {
        const chunk = new EncodedVideoChunk({
          type: s.is_sync ? 'key' : 'delta',
          timestamp: Math.round((s.cts * 1_000_000) / s.timescale),
          duration: Math.round((s.duration * 1_000_000) / s.timescale),
          data: s.data,
        });
        const item = { chunk, isSync: s.is_sync };
        const waiter = this.waiters.shift();
        if (waiter) waiter(item);
        else this.sampleQueue.push(item);
      }
    };
  }

  /**
   * 构造 AVC 解码器需要的 avcC(AVCDecoderConfigurationRecord)字节。
   * 该 mp4box 版本 onReady 的 track.description 为 undefined,
   * avcC 实际挂在 getTrackById(id).samples[0].description.avcC,SPS/PPS 为 {length,nalu:Uint8Array}。
   */
  private extractAvcDescription(track: { id: number }): ArrayBuffer {
    const id = track.id;
    const internal = (this.mp4 as unknown as {
      getTrackById?: (id: number) => {
        samples?: Array<{
          description?: {
            avcC?: {
              configurationVersion: number;
              AVCProfileIndication: number;
              profile_compatibility: number;
              AVCLevelIndication: number;
              lengthSizeMinusOne: number;
              SPS: Array<{ length: number; nalu: Uint8Array }>;
              PPS: Array<{ length: number; nalu: Uint8Array }>;
            };
          };
        }>;
      };
    }).getTrackById;
    if (typeof internal !== 'function') return new ArrayBuffer(0);
    const t = internal.call(this.mp4, id);
    const avcC = t?.samples?.[0]?.description?.avcC;
    if (!avcC || !avcC.SPS?.length || !avcC.PPS?.length) return new ArrayBuffer(0);

    const sps = avcC.SPS[0].nalu;
    const pps = avcC.PPS[0].nalu;
    // AVCDecoderConfigurationRecord:8 字节头 + SPS(2 长度前缀)+ PPS
    const bytes: number[] = [
      avcC.configurationVersion ?? 1,
      avcC.AVCProfileIndication,
      avcC.profile_compatibility,
      avcC.AVCLevelIndication,
      0xff, // 6 bits reserved + lengthSizeMinusOne(2)=3 → 4 字节 NAL 长度前缀
      0xe0 | avcC.SPS.length, // 3 bits reserved + SPS 计数(5 bits)
      (sps.length >> 8) & 0xff,
      sps.length & 0xff,
      ...Array.from(sps),
      avcC.PPS.length & 0xff,
      (pps.length >> 8) & 0xff,
      pps.length & 0xff,
      ...Array.from(pps),
    ];
    return new Uint8Array(bytes).buffer;
  }

  private drainNull(err: Error) {
    const q = this.waiters;
    this.waiters = [];
    for (const w of q) w(null);
    void err;
  }

  async open(): Promise<DemuxerInfo> {
    if (!this.infoPromise) {
      this.infoPromise = new Promise<DemuxerInfo>((resolve, reject) => {
        this.resolveReady = resolve;
        this.rejectReady = reject;
      });
      this.pumpFile().catch((e) => this.rejectReady?.(e as Error));
    }
    return this.infoPromise;
  }

  private async pumpFile() {
    const CHUNK = 4 * 1024 * 1024;
    let offset = 0;
    while (offset < this.file.size) {
      const end = Math.min(offset + CHUNK, this.file.size);
      const buf = (await this.file.slice(offset, end).arrayBuffer()) as ArrayBuffer & {
        fileStart?: number;
      };
      // mp4box 依赖 fileStart 字段定位字节偏移
      buf.fileStart = offset;
      offset = this.mp4.appendBuffer(buf);
    }
    this.mp4.flush();
    this.finished = true;
    const waiter = this.waiters.shift();
    if (waiter) waiter(null);
  }

  /** 取下一个编码块;流结束返回 null */
  async next(): Promise<DemuxedChunk | null> {
    const queued = this.sampleQueue.shift();
    if (queued) return queued;
    if (this.finished) return null;
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

export async function ensureDecoderConfig(config: VideoDecoderConfig): Promise<VideoDecoderConfig> {
  const support = await VideoDecoder.isConfigSupported(config);
  if (support.supported) return config;
  // 兜底:去掉 description 再试一次
  const fallback = { ...config };
  delete (fallback as Partial<VideoDecoderConfig>).description;
  const support2 = await VideoDecoder.isConfigSupported(fallback);
  if (!support2.supported) throw new Error(`当前浏览器不支持解码 ${config.codec}`);
  return fallback;
}
