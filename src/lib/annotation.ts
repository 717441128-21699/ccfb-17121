import type { AnnotationFile, BreedId, BreedSpec, FrameAnnotation, LightingScheme } from '../types';
import {
  TOTAL_MINUTES,
  buildPhaseTable,
  bodySizeAt,
  dayAt,
  groundTruthActivity,
  isEcdysisMinute,
  isFeedingMinute,
  lightAt,
  phaseAt,
} from './lifecycle';

/** 为某品种 × 光照安排生成逐帧标注(帧索引 == 模拟分钟) */
export function buildAnnotation(
  breed: BreedSpec,
  lighting: LightingScheme,
  generatedAt: string,
): AnnotationFile {
  const table = buildPhaseTable(breed);
  const frames: FrameAnnotation[] = new Array(TOTAL_MINUTES);
  for (let m = 0; m < TOTAL_MINUTES; m++) {
    const p = phaseAt(table, m);
    frames[m] = {
      frame: m,
      simMinute: m,
      day: dayAt(m),
      instar: p.instar,
      phase: p.phase,
      light: lightAt(lighting, m),
      feeding: isFeedingMinute(table, m),
      ecdysis: isEcdysisMinute(table, m),
      bodySize: bodySizeAt(table, breed, m),
      groundTruthActivity: groundTruthActivity(table, m),
    };
  }
  return {
    version: 1,
    breed: breed.id as BreedId,
    lighting,
    width: 1920,
    height: 1080,
    fps: 1,
    simMinutesPerFrame: 1,
    totalFrames: TOTAL_MINUTES,
    startSimMinute: 0,
    generatedAt,
    frames,
  };
}
