/// <reference lib="webworker" />
import { ScenePainter } from '../synth/painter';
import { buildAnnotation } from '../lib/annotation';
import { BREEDS } from '../lib/breeds';
import { TOTAL_MINUTES } from '../lib/lifecycle';
import { Mp4Encoder } from '../codecs/encoder';
import type { SynthRequest, SynthResult } from './protocol';
import { postProgress } from './protocol';

const scope = self as DedicatedWorkerGlobalScope;

scope.onmessage = async (ev: MessageEvent<SynthRequest>) => {
  const req = ev.data;
  if (req.type !== 'synthesize') return;
  const breed = BREEDS[req.breed];
  const fullAnnotation = buildAnnotation(breed, req.lighting, new Date(0).toISOString());

  const painter = new ScenePainter(breed, req.lighting, req.width, req.height, req.seedBase);
  const selectedMinutes: number[] = [];
  for (let m = 0; m < TOTAL_MINUTES; m += req.frameStride) selectedMinutes.push(m);
  if (selectedMinutes[selectedMinutes.length - 1] !== TOTAL_MINUTES - 1) {
    selectedMinutes.push(TOTAL_MINUTES - 1);
  }

  // 容器用 30fps 全速编码,避免 WebCodecs 按低帧率真实节流导致长任务卡死;
  // 帧索引↔模拟分钟的语义映射由标注 JSON 的 frame/simMinute 字段维护,与容器帧率无关
  const ENCODE_FPS = 30;
  const frameDurationUs = Math.round(1_000_000 / ENCODE_FPS);
  const encoder = new Mp4Encoder(
    {
      width: req.width,
      height: req.height,
      fps: ENCODE_FPS,
      bitrateBps: req.bitrateBps,
    },
    selectedMinutes.length,
  );

  for (let i = 0; i < selectedMinutes.length; i++) {
    const minute = selectedMinutes[i];
    const a = fullAnnotation.frames[minute];
    const canvas = painter.frame(minute, a);
    await encoder.addFrame({ canvas, timestamp: i * frameDurationUs });
    if (i % 60 === 0) postProgress(scope, '合成蚕房录像', i, selectedMinutes.length);
  }
  const blob = await encoder.finalize();

  const annotation = {
    ...fullAnnotation,
    fps: req.fps,
    simMinutesPerFrame: req.frameStride,
    totalFrames: selectedMinutes.length,
    frames: selectedMinutes.map((m) => fullAnnotation.frames[m]),
  };

  const result: SynthResult = {
    type: 'synth-done',
    video: blob,
    annotationJson: JSON.stringify(annotation),
    frameCount: selectedMinutes.length,
  };
  scope.postMessage(result);
};
