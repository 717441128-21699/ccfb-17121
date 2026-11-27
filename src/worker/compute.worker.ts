/// <reference lib="webworker" />
import type { FrameMetrics, ScoredFrame } from '../types';
import type { ComputeRequest, ComputeResult } from './protocol';
import { scoreFrames } from '../lib/scoring';
import { planSampling } from '../lib/planner';
import { computeColorCorrection } from '../lib/color';
import { buildPhaseTable } from '../lib/lifecycle';
import { BREEDS } from '../lib/breeds';

const scope = self as DedicatedWorkerGlobalScope;

scope.onmessage = (ev: MessageEvent<ComputeRequest>) => {
  const req = ev.data;
  if (req.type !== 'compute') return;
  const n = req.metrics.activity.length;
  const metrics: FrameMetrics[] = new Array(n);
  for (let i = 0; i < n; i++) {
    metrics[i] = {
      frame: i,
      activity: req.metrics.activity[i],
      feedingDelta: req.metrics.feedingDelta[i],
      leafCoverage: req.metrics.leafCoverage[i],
      bodyCoverage: req.metrics.bodyCoverage[i],
      meanLuma: req.metrics.meanLuma[i],
      warmShift: req.metrics.warmShift[i],
      channelMean: [req.metrics.meanR[i], req.metrics.meanG[i], req.metrics.meanB[i]],
    };
  }

  const phaseTable = req.breed ? buildPhaseTable(BREEDS[req.breed]) : null;
  let scored: ScoredFrame[] = scoreFrames(metrics, { phaseTable });
  if (req.manualOffsets.some((v: number) => v !== 0)) {
    scored = scored.map((s, i) => {
      const manualOffset = req.manualOffsets[i] ?? 0;
      return {
        ...s,
        manualOffset,
        effectiveScore: Math.max(0, Math.min(1, s.score + manualOffset)),
      };
    });
  }

  const hasStaticMask = req.staticMask.some((v: number) => v === 1);
  const plan = planSampling(scored, {
    targetDurationSec: req.targetDurationSec,
    outputFps: req.outputFps,
    isStaticFrame: hasStaticMask ? (f: number) => req.staticMask[f] === 1 : undefined,
  });
  const correction = computeColorCorrection(metrics, plan, { lighting: req.lighting });

  const result: ComputeResult = {
    type: 'compute-done',
    score: new Float32Array(scored.map((s) => s.score)),
    effectiveScore: new Float32Array(scored.map((s) => s.effectiveScore)),
    sourceFrames: Int32Array.from(plan.sourceFrames),
    speedCurve: Float32Array.from(plan.speedCurve),
    sampleCounts: Int32Array.from(plan.sampleCounts),
    brightness: Float32Array.from(correction.brightness),
    warm: Float32Array.from(correction.warm),
    crossfade: Float32Array.from(correction.crossfade),
    achievedDurationSec: plan.achievedDurationSec,
    maxSpeedRatio: 0, // 主线程用 planner 工具复核
  };
  scope.postMessage(result);
};
