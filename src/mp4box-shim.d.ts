/// <reference types="vite/client" />

declare module 'mp4box' {
  export interface MP4TrackInfo {
    id: number;
    type: string;
    video?: {
      width: number;
      height: number;
      timescale: number;
      nb_samples: number;
      duration: number;
    };
    created?: Date;
    modified?: Date;
    movie_duration?: number;
    timescale?: number;
    duration?: number;
    bitrate?: number;
    codec: string;
    language?: string;
    nb_samples?: number;
    track_width?: number;
    track_height?: number;
    description?: ArrayBuffer;
  }
  export interface MP4Info {
    duration: number;
    timescale: number;
    isFragmented: boolean;
    tracks: MP4TrackInfo[];
  }
  export interface MP4Sample {
    track_id: number;
    description: ArrayBuffer;
    is_sync: boolean;
    dts: number;
    cts: number;
    duration: number;
    timescale: number;
    size: number;
    offset: number;
    data: ArrayBuffer;
  }
  export class DataStream {
    static arrayToBuffer(a: ArrayBufferView): ArrayBuffer;
  }
  export class MP4File {
    onReady: (info: MP4Info) => void;
    onSamples: (id: number, user: unknown, samples: MP4Sample[]) => void;
    onError: (reason: string) => void;
    appendBuffer(buffer: ArrayBuffer): number;
    flush(): void;
    getInfo(): MP4Info;
    selectTracks(tracks: number[]): void;
    setExtractionOptions(track: number, user?: unknown, opts?: { nbSamples?: number }): void;
    start(): void;
    seek(time: number, useRAP?: boolean): { offset: number; time: number };
    flush(): void;
  }
  export function createFile(): MP4File;
}
