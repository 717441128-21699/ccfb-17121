import type { AnnotationFile, BreedSpec, PhaseId, RenderPlan, SubtitleInfo } from '../types';
import { buildPhaseTable, dayAt, phaseAt, phaseLabel, subtitleText } from './lifecycle';

/**
 * 角标字幕。字幕严格按成片帧对应的「源帧」生成,
 * 第几天/第几龄与画面内容同源,天然不错位;
 * validateSubtitles 再与标注文件逐帧核对作为验收依据。
 *
 * 约定:plan.sourceFrames[k] 是源视频的「数组下标」(第几个源帧,范围 0..N-1),
 * 与标注数组 annotation.frames 的下标一一对应;
 * 抽稀录像里帧自身的 frame/simMinute 是模拟分钟(可能为 0,30,60…),
 * 不能用它做下标,否则字幕会全部回落到末帧。
 */
export function subtitlesForPlan(
  plan: RenderPlan,
  breed: BreedSpec,
  annotation: AnnotationFile | null,
): SubtitleInfo[] {
  const table = buildPhaseTable(breed);
  return plan.sourceFrames.map((srcIndex) => {
    if (annotation) {
      const a = annotation.frames[Math.min(srcIndex, annotation.frames.length - 1)];
      return {
        day: a.day,
        instar: a.instar,
        phase: a.phase,
        text: subtitleText(a.day, a.phase),
      };
    }
    const phase = phaseAt(table, srcIndex);
    const day = dayAt(srcIndex);
    return { day, instar: phase.instar, phase: phase.phase, text: subtitleText(day, phase.phase) };
  });
}

/** 逐成片帧核对字幕与源标注的日子/龄期是否一致,返回不一致条数 */
export function validateSubtitles(
  subtitles: SubtitleInfo[],
  plan: RenderPlan,
  annotation: AnnotationFile,
): number {
  let mismatches = 0;
  for (let k = 0; k < subtitles.length; k++) {
    const srcIndex = plan.sourceFrames[k];
    const a = annotation.frames[Math.min(srcIndex, annotation.frames.length - 1)];
    if (a.day !== subtitles[k].day || a.instar !== subtitles[k].instar) mismatches++;
  }
  return mismatches;
}

export function phaseShortLabel(phase: PhaseId): string {
  return phaseLabel(phase);
}
