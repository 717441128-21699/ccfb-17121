/**
 * 锣声滑音分析 —— 验收脚本（题目第 1、2 条指标的可执行判据）。
 *
 * 运行：npm run verify
 * 可选：npx tsx test/verify.ts --json test/acceptance-report.json
 *
 * 它做四件事：
 *  A. 自建合成锣声语料（方向/滑强/衰减/力度/近拍/尾巴全覆盖），
 *     每一声都带逐时刻真值频率；
 *  B. 用与浏览器 Worker / AudioWorklet 完全相同的核心管线分析；
 *  C. 把拟合出的本来音高、滑音系数、方向与真值逐一比对（含轨迹级匹配，
 *     近拍/交叉分音也能正确认亲）；
 *  D. 校验轻/重敲系数一致性、StreamingTracker（Worklet 算法路径）、
 *     1 秒时限，并输出报告与逐时刻真值对照 CSV。
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  buildCorpus,
  makeVelocityPair,
  renderGong,
  truthAt,
  type CorpusCase,
  type RenderedGong,
} from '../src/dsp/gongSynth.js';
import { analyzeRecording } from '../src/dsp/analyze.js';
import { fitGlide, fuseTakes, type TakeFit } from '../src/dsp/fit.js';
import { StreamingTracker } from '../src/dsp/tracker.js';
import { centsBetween, median } from '../src/dsp/fft.js';

/* ------------------------------ 判据常量 ------------------------------ */

const GATE_F0_CENTS = 5;        // 本来音高误差 ≤ 5 音分
const GATE_GLIDE_REL = 0.10;    // 滑音系数误差 ≤ 10%
const GATE_VELOCITY_SPREAD = 0.10; // 轻/重系数一致（相对差 ≤ 10%）
const GATE_TIME_MS = 1000;      // 一声锣分析 ≤ 1 秒
const GATE_TRACK_MEDIAN_CENTS = 12; // 逐时刻追踪中位误差（证据指标）

interface PairMetric {
  truthIndex: number;
  fitTrackId: number;
  f0True: number;
  f0Hat: number;
  f0ErrCents: number;
  gTrue: number;
  gHat: number;
  gErrRel: number;
  dirTrue: number;
  dirHat: string;
  directionOk: boolean;
  trackMedianCents: number;
  trackP95Cents: number;
  trackMaxCents: number;
  nPoints: number;
  passF0: boolean;
  passG: boolean;
  passDir: boolean;
}

interface CaseReport {
  id: string;
  description: string;
  duration: number;
  peak: number;
  elapsedMs: number;
  withinTime: boolean;
  nSeeds: number;
  nFits: number;
  pairs: PairMetric[];
  unmatchedTruth: number[];
  pass: boolean;
  failures: string[];
  strict: boolean;
  glideGate: number;
}

/* --------------------------- 真值-拟合匹配 --------------------------- */

/** 匈牙利算法（方阵，代价矩阵；返回 row->col  assignment）。 */
function hungarian(cost: number[][]): number[] {
  const n = cost.length;
  if (n === 0) return [];
  const m = cost[0].length;
  const N = Math.max(n, m);
  const a: number[][] = Array.from({ length: N }, (_, i) =>
    Array.from({ length: N }, (_, j) => (i < n && j < m ? cost[i][j] : 0)),
  );
  const u = new Array(N + 1).fill(0);
  const v = new Array(N + 1).fill(0);
  const p = new Array(N + 1).fill(0);
  const way = new Array(N + 1).fill(0);
  for (let i = 1; i <= N; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(N + 1).fill(Infinity);
    const used = new Array(N + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= N; j++) {
        if (!used[j]) {
          const cur = a[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }
      for (let j = 0; j <= N; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }
  const assign = new Array(n).fill(-1);
  for (let j = 1; j <= N; j++) {
    const i = p[j];
    if (i >= 1 && i <= n && j <= m) assign[i - 1] = j - 1;
  }
  return assign;
}

/** 计算一条拟合轨道相对某真值分音的逐时刻频率误差（音分序列）。
 *  trustRatio>0 时只统计振幅不低于该轨道峰值 trustRatio 的“可信帧”
 *  （近拍交叉合并、弱尾物理上不可分辨的帧不参与追踪精度评判）。 */
function trajectoryCentsErrors(
  trackPoints: { t: number; f: number; a: number; bad?: boolean }[],
  rendered: RenderedGong,
  truthIndex: number,
  trustRatio = 0.12,
): number[] {
  const errs: number[] = [];
  if (trackPoints.length === 0) return errs;
  let maxA = 0;
  for (const p of trackPoints) if (p.a > maxA) maxA = p.a;
  for (const pt of trackPoints) {
    if (pt.bad) continue; // 近拍合并/跳变等不可分辨时刻不参与轨迹精度评判
    if (trustRatio > 0 && maxA > 0 && pt.a < trustRatio * maxA) continue;
    if (pt.t > rendered.spec.duration) continue;
    const gt = truthAt(rendered, pt.t);
    const fTrue = gt.f[truthIndex];
    if (fTrue <= 0) continue;
    errs.push(Math.abs(centsBetween(pt.f, fTrue)));
  }
  return errs;
}

function pct(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] * (hi - pos) + sorted[hi] * (pos - lo);
}

/** 把一次分析的拟合与渲染真值做最优配对并计算全部指标。 */
function evaluateCase(
  caseDef: CorpusCase,
  rendered: RenderedGong,
  elapsedMs: number,
  res: ReturnType<typeof analyzeRecording>,
): CaseReport {
  const truth = rendered.spec.partials;
  const fits = res.fits;
  const T = truth.length;
  const F = fits.length;
  const strict = caseDef.strict !== false;
  const gGate = strict ? GATE_GLIDE_REL : (caseDef.glideGate ?? 0.30);

  // 代价：f0 音分误差 + 轨迹中位音分误差（权重 1，量纲都是 cents）
  const cost: number[][] = [];
  const trackErrCache: number[][] = [];
  for (let j = 0; j < T; j++) {
    const row: number[] = [];
    const cacheRow: number[] = [];
    for (let i = 0; i < F; i++) {
      const fit = fits[i];
      const track = res.tracks[fit.trackId];
      const errs = trajectoryCentsErrors(track.points, rendered, j).sort((a, b) => a - b);
      cacheRow.push(errs);
      const f0c = Math.abs(centsBetween(fit.f0, truth[j].f0));
      const med = errs.length ? median(errs) : 1000;
      row.push(f0c + med);
    }
    cost.push(row);
    trackErrCache.push(cacheRow);
  }

  const assign = hungarian(cost);

  const pairs: PairMetric[] = [];
  const unmatchedTruth: number[] = [];
  const focus = new Set(caseDef.focus ?? truth.map((_, i) => i));

  for (let j = 0; j < T; j++) {
    const i = assign[j];
    if (i < 0 || cost[j][i] >= 1e5) {
      unmatchedTruth.push(j);
      continue;
    }
    const fit = fits[i];
    const tj = truth[j];
    const errs = trackErrCache[j][i];
    const sorted = [...errs].sort((a, b) => a - b);
    const f0Err = Math.abs(centsBetween(fit.f0, tj.f0));
    const gErr = Math.abs(fit.glide - tj.glide) / Math.abs(tj.glide);
    const dirTrue = tj.glide >= 0 ? 1 : -1;
    const dirHat = fit.glide > 0 ? 1 : fit.glide < 0 ? -1 : 0;
    const pm: PairMetric = {
      truthIndex: j,
      fitTrackId: fit.trackId,
      f0True: tj.f0,
      f0Hat: fit.f0,
      f0ErrCents: f0Err,
      gTrue: tj.glide,
      gHat: fit.glide,
      gErrRel: gErr,
      dirTrue,
      dirHat: fit.direction === 'down' ? 1 : fit.direction === 'up' ? -1 : 0,
      directionOk: dirHat === dirTrue && fit.direction !== 'flat',
      trackMedianCents: sorted.length ? median(sorted) : Infinity,
      trackP95Cents: pct(sorted, 0.95),
      trackMaxCents: sorted.length ? sorted[sorted.length - 1] : Infinity,
      nPoints: fit.nUsed,
      passF0: f0Err <= GATE_F0_CENTS,
      passG: gErr <= gGate,
      passDir: dirHat === dirTrue && fit.direction !== 'flat',
    };
    pairs.push(pm);
  }

  const failures: string[] = [];
  const focusPairs = pairs.filter((p) => focus.has(p.truthIndex));
  for (const p of focusPairs) {
    if (!p.passF0)
      failures.push(`分音#${p.truthIndex} f0 误差 ${p.f0ErrCents.toFixed(2)} 音分 > ${GATE_F0_CENTS}`);
    if (!p.passG)
      failures.push(`分音#${p.truthIndex} glide 系数误差 ${(p.gErrRel * 100).toFixed(1)}% > ${(gGate * 100).toFixed(0)}%${strict ? '' : '（应力件放宽闸门）'}`);
    if (!p.passDir)
      failures.push(`分音#${p.truthIndex} 方向判反：真值 ${p.dirTrue > 0 ? '下滑' : '上翘'}，拟合 ${p.dirHat > 0 ? '下滑' : p.dirHat < 0 ? '上翘' : '平'}`);
  }
  for (const j of unmatchedTruth) {
    if (focus.has(j)) failures.push(`重点分音#${j} 未匹配到拟合轨道（发现 ${F} 条拟合 / 真值 ${T} 个分音）`);
  }
  const withinTime = elapsedMs <= GATE_TIME_MS;
  if (!withinTime) failures.push(`分析耗时 ${elapsedMs.toFixed(0)}ms > ${GATE_TIME_MS}ms`);

  return {
    id: caseDef.id,
    description: caseDef.description,
    duration: rendered.spec.duration,
    peak: rendered.peak,
    elapsedMs,
    withinTime,
    nSeeds: res.trackResult.seeds.length,
    nFits: F,
    pairs,
    unmatchedTruth,
    pass: failures.length === 0,
    failures,
    strict,
    glideGate: gGate,
  };
}

/* --------------------------- 流式路径校验 --------------------------- */

function evaluateStreaming(caseDef: CorpusCase, rendered: RenderedGong): {
  ok: boolean;
  messages: string[];
  medTrackCents: number;
  f0ErrMax: number;
  gErrMax: number;
} {
  const tracker = new StreamingTracker(rendered.sr, { window: 8192, hop: 1024, discoverWindow: 16384 });
  const block = 128;
  const allFrames: number = [];
  for (let off = 0; off < rendered.samples.length; off += block) {
    const chunk = rendered.samples.subarray(off, Math.min(off + block, rendered.samples.length));
    const frames = tracker.push(chunk);
    allFrames.push(frames.length);
  }
  const tracks = tracker.getTracks();
  const messages: string[] = [];
  if (!tracker.ready) return { ok: false, messages: ['StreamingTracker 未完成发现'], medTrackCents: Infinity, f0ErrMax: Infinity, gErrMax: Infinity };
  messages.push(`发现 ${tracker.seedCount} 条轨道，产出帧 ${allFrames.reduce((a, b) => a + b, 0)}`);

  // 流式轨道直接拟合
  const takeFit: TakeFit = {
    takeId: 'stream',
    velocityLabel: 'stream',
    fits: tracks.map((t) => fitGlide(t) ?? []).flat() as ReturnType<typeof fitGlide>[],
    tracks,
    sr: rendered.sr,
    elapsedMs: 0,
  };
  const fits = takeFit.fits.filter((f): f is NonNullable<typeof f> => f !== null);

  // 与真值按 f0 最近匹配（流式种子与离线同序）
  let medErrs: number[] = [];
  let f0ErrMax = 0;
  let gErrMax = 0;
  const usedTruth = new Set<number>();
  for (const fit of fits) {
    let bestJ = -1;
    let bestD = Infinity;
    rendered.spec.partials.forEach((p, j) => {
      if (usedTruth.has(j)) return;
      const d = Math.abs(centsBetween(fit.f0, p.f0));
      if (d < bestD) {
        bestD = d;
        bestJ = j;
      }
    });
    if (bestJ < 0 || bestD > 8) continue;
    usedTruth.add(bestJ);
    const p = rendered.spec.partials[bestJ];
    f0ErrMax = Math.max(f0ErrMax, Math.abs(centsBetween(fit.f0, p.f0)));
    gErrMax = Math.max(gErrMax, Math.abs(fit.glide - p.glide) / Math.abs(p.glide));
    const track = tracks[fit.trackId];
    medErrs = medErrs.concat(trajectoryCentsErrors(track.points, rendered, bestJ));
  }
  medErrs.sort((a, b) => a - b);
  const medTrackCents = medErrs.length ? median(medErrs) : Infinity;

  const ok =
    tracker.seedCount >= 5 &&
    f0ErrMax <= GATE_F0_CENTS &&
    gErrMax <= GATE_GLIDE_REL &&
    medTrackCents <= GATE_TRACK_MEDIAN_CENTS * 2;
  return { ok, messages, medTrackCents, f0ErrMax, gErrMax };
}

/* ------------------------------ 主流程 ------------------------------ */

function main(): number {
  const jsonArg = process.argv.indexOf('--json');
  const jsonPath = jsonArg >= 0 ? process.argv[jsonArg + 1] : undefined;

  console.log('='.repeat(78));
  console.log(' 锣声滑音分析 · 验收：合成语料真值比对');
  console.log(' 判据: f0≤5 cents | glide≤10% | 方向全对 | 轻重一致≤10% | 分析≤1s');
  console.log('='.repeat(78));

  // 预热（JIT/缓存），计时只统计正式用例
  {
    const warm = renderGong({ ...buildCorpus()[0].spec, duration: 0.5 });
    analyzeRecording(warm.samples, warm.sr);
  }

  const corpus = buildCorpus();
  const reports: CaseReport[] = [];
  const perFrameCsvRows: string[] = ['case_id,truth_index,track_id,t_s,f_track_hz,f_true_hz,cents_err,amplitude'];

  for (const c of corpus) {
    const rendered = renderGong(c.spec);
    // 计时：分析整管（追踪+拟合）墙钟；报告与 CSV 复用同一结果
    const t0 = performance.now();
    const res = analyzeRecording(rendered.samples, rendered.sr, { takeId: c.id });
    const wallMs = performance.now() - t0;

    const report = evaluateCase(c, rendered, wallMs, res);
    reports.push(report);

    // 标准虎音中滑强用例导出“逐时刻真值对照”CSV（含每帧振幅，可核对门控）
    if (c.id === 'huyin-glide-mid') {
      const truth = rendered.spec.partials;
      const cost: number[][] = [];
      for (let j = 0; j < truth.length; j++) {
        cost.push(res.fits.map((fit) => {
          const tr = res.tracks[fit.trackId];
          const errs = trajectoryCentsErrors(tr.points, rendered, j);
          return Math.abs(centsBetween(fit.f0, truth[j].f0)) + (errs.length ? median(errs) : 1000);
        }));
      }
      const assign = hungarian(cost);
      for (let j = 0; j < truth.length; j++) {
        const i = assign[j];
        if (i < 0) continue;
        const fit = res.fits[i];
        const tr = res.tracks[fit.trackId];
        for (const pt of tr.points) {
          const gt = truthAt(rendered, pt.t);
          const ft = gt.f[j];
          perFrameCsvRows.push(
            [c.id, j, fit.trackId, pt.t.toFixed(4), pt.f.toFixed(3), ft.toFixed(3),
              Math.abs(centsBetween(pt.f, ft)).toFixed(3), pt.a.toFixed(4)].join(','),
          );
        }
      }
    }

    const tag = report.pass ? 'PASS' : 'FAIL';
    console.log(`\n[${tag}] ${c.id} — ${c.description}`);
    console.log(
      `      时长 ${rendered.spec.duration.toFixed(1)}s  电平峰值 ${report.peak.toFixed(2)}  ` +
        `种子 ${report.nSeeds} 拟合 ${report.nFits}  耗时 ${wallMs.toFixed(0)}ms`,
    );
    for (const p of report.pairs) {
      const focusMark = c.focus?.includes(p.truthIndex) ? '★' : ' ';
      console.log(
        `   ${focusMark} #${p.truthIndex} f0=${p.f0True.toFixed(1)}→${p.f0Hat.toFixed(1)} ` +
          `Δ${p.f0ErrCents.toFixed(2)}¢ ${p.passF0 ? '✓' : '✗'}  ` +
          `g=${p.gTrue >= 0 ? '+' : ''}${p.gTrue.toFixed(4)}→${p.gHat >= 0 ? '+' : ''}${p.gHat.toFixed(4)} ` +
          `Δ${(p.gErrRel * 100).toFixed(1)}% ${p.passG ? '✓' : '✗'}  ` +
          `方向 ${p.dirTrue > 0 ? '下' : '上'}→${p.dirHat > 0 ? '下' : p.dirHat < 0 ? '上' : '?'} ${p.passDir ? '✓' : '✗'}  ` +
          `轨迹可信帧中位 ${p.trackMedianCents.toFixed(1)}¢ p95 ${p.trackP95Cents.toFixed(1)}¢`,
      );
    }
    for (const f of report.failures) console.log(`      ✗ ${f}`);
  }

  /* --------------------- 轻敲/重敲力度一致性 --------------------- */
  console.log('\n' + '='.repeat(78));
  console.log(' 力度互证：同一面锣轻敲(0.32) vs 重敲(1.70)');
  console.log('='.repeat(78));
  const pairBase = corpus.find((c) => c.id === 'velocity-pair-base')!;
  const pair = makeVelocityPair(pairBase);
  const tL0 = performance.now();
  const lightRes = analyzeRecording(pair.light.samples, pair.light.sr, { takeId: 'light', velocityLabel: '轻敲' });
  const lightMs = performance.now() - tL0;
  const tH0 = performance.now();
  const heavyRes = analyzeRecording(pair.heavy.samples, pair.heavy.sr, { takeId: 'heavy', velocityLabel: '重敲' });
  const heavyMs = performance.now() - tH0;

  const takeL: TakeFit = {
    takeId: 'light', velocityLabel: '轻敲', fits: lightRes.fits, tracks: lightRes.tracks, sr: pair.light.sr, elapsedMs: lightRes.totalMs,
  };
  const takeH: TakeFit = {
    takeId: 'heavy', velocityLabel: '重敲', fits: heavyRes.fits, tracks: heavyRes.tracks, sr: pair.heavy.sr, elapsedMs: heavyRes.totalMs,
  };
  const fused = fuseTakes([takeL, takeH]);

  let velocityOk = true;
  const velocityRows: unknown[] = [];

  /** 用与用例评估相同的代价（f0 音分 + 可信轨迹中位误差）做全局配对 */
  const matchToTruth = (res: typeof lightRes, rendered: RenderedGong): number[] => {
    const truth = rendered.spec.partials;
    const cost: number[][] = truth.map((tp, j) =>
      res.fits.map((fit) => {
        const tr = res.tracks[fit.trackId];
        const errs = trajectoryCentsErrors(tr.points, rendered, j);
        return Math.abs(centsBetween(fit.f0, tp.f0)) + (errs.length ? median(errs) : 1000);
      }),
    );
    return hungarian(cost);
  };
  const assignL = matchToTruth(lightRes, pair.light);
  const assignH = matchToTruth(heavyRes, pair.heavy);

  // 以真值分音为基准，取轻/重两次的全局最优匹配拟合
  pairBase.spec.partials.forEach((tp, j) => {
    const fl = assignL[j] >= 0 ? lightRes.fits[assignL[j]] : null;
    const fh = assignH[j] >= 0 ? heavyRes.fits[assignH[j]] : null;
    const sane = (f: typeof fl) => !!f && Math.abs(centsBetween(f.f0, tp.f0)) <= 10;
    if (!sane(fl) || !sane(fh)) {
      velocityOk = false;
      velocityRows.push({ truth: j, issue: 'missing/unstable match', light: !!fl, heavy: !!fh });
      console.log(`  ✗ 分音#${j} 轻/重匹配缺失或不稳 (light=${!!fl}, heavy=${!!fh})`);
      return;
    }
    const relSpread = Math.abs(fl.glide - fh.glide) / (0.5 * (Math.abs(fl.glide) + Math.abs(fh.glide)) || 1e-9);
    const errL = Math.abs(fl.glide - tp.glide) / Math.abs(tp.glide);
    const errH = Math.abs(fh.glide - tp.glide) / Math.abs(tp.glide);
    const f0SpreadCents = Math.abs(centsBetween(fl.f0, fh.f0));
    const ok = relSpread <= GATE_VELOCITY_SPREAD && errL <= GATE_GLIDE_REL && errH <= GATE_GLIDE_REL && f0SpreadCents <= 4;
    if (!ok) velocityOk = false;
    velocityRows.push({
      truth: j, f0True: tp.f0, gTrue: tp.glide,
      gLight: fl.glide, gHeavy: fh.glide, relSpread, errLight: errL, errHeavy: errH, f0SpreadCents, ok,
    });
    console.log(
      `  ${ok ? '✓' : '✗'} #${j} f0=${tp.f0.toFixed(1)}  g真=${tp.glide >= 0 ? '+' : ''}${tp.glide.toFixed(4)}  ` +
        `轻=${fl.glide >= 0 ? '+' : ''}${fl.glide.toFixed(4)}(${ (errL*100).toFixed(1)}%)  ` +
        `重=${fh.glide >= 0 ? '+' : ''}${fh.glide.toFixed(4)}(${(errH*100).toFixed(1)}%)  ` +
        `轻重相对差 ${(relSpread * 100).toFixed(1)}%  f0差 ${f0SpreadCents.toFixed(2)}¢`,
    );
  });
  console.log(`  耗时: 轻 ${lightMs.toFixed(0)}ms / 重 ${heavyMs.toFixed(0)}ms；融合主分音 spread=${fused[0]?.spread.toFixed(3) ?? 'NA'}`);

  /* --------------------- Worklet 流式路径校验 --------------------- */
  console.log('\n' + '='.repeat(78));
  console.log(' AudioWorklet 同算法流式路径（128 采样块喂入 StreamingTracker）');
  console.log('='.repeat(78));
  const streamCase = corpus.find((c) => c.id === 'huyin-glide-mid')!;
  const streamRendered = renderGong(streamCase.spec);
  const stream = evaluateStreaming(streamCase, streamRendered);
  console.log(`  ${stream.ok ? 'PASS' : 'FAIL'}  ${stream.messages.join('；')}`);
  console.log(
    `  逐时刻轨迹中位误差 ${stream.medTrackCents.toFixed(2)}¢；流式拟合 f0 最大误差 ${stream.f0ErrMax.toFixed(2)}¢；g 最大相对误差 ${(stream.gErrMax * 100).toFixed(1)}%`,
  );

  /* --------------------------- 汇总 --------------------------- */
  const passedCases = reports.filter((r) => r.pass).length;
  const totalPairs = reports.reduce((a, r) => a + r.pairs.length, 0);
  const focusPairs = reports.reduce(
    (a, r) => a + r.pairs.filter((p) => (corpus.find((c) => c.id === r.id)?.focus ?? []).includes(p.truthIndex)).length,
    0,
  );
  const allDirOk = reports.every((r) => r.pairs.every((p) => p.passDir));
  // 硬性 5 音分 / 10% 闸门只统计严格验收用例；应力件单独按其放宽契约报告
  const strictReports = reports.filter((r) => r.strict);
  const maxF0Err = Math.max(...strictReports.flatMap((r) => r.pairs.map((p) => p.f0ErrCents)));
  const maxGErr = Math.max(...strictReports.flatMap((r) => r.pairs.map((p) => p.gErrRel)));
  const maxMs = Math.max(...reports.map((r) => r.elapsedMs), lightMs, heavyMs);
  const timeOk = maxMs <= GATE_TIME_MS;
  const stressReport = reports.find((r) => r.id === 'huyin-ultra-weak-stress') ?? null;

  console.log('\n' + '='.repeat(78));
  console.log(' 验收汇总');
  console.log('='.repeat(78));
  const checklist = [
    ['① 本来音高误差 ≤ 5 音分（严格语料全部分音）', maxF0Err <= GATE_F0_CENTS, `最大 ${maxF0Err.toFixed(2)}¢`],
    ['② 滑音系数误差 ≤ 10%（严格语料全部分音）', maxGErr <= GATE_GLIDE_REL, `最大 ${(maxGErr * 100).toFixed(1)}%`],
    ['③ 上滑/下滑方向全部判对（含应力件）', allDirOk, `${reports.reduce((a, r) => a + r.pairs.filter((p) => !p.passDir).length, 0)} 个方向错误`],
    ['④ 轻/重两次系数一致（≤10%）且各自达标', velocityOk, `配对 ${velocityRows.length} 个分音`],
    ['⑤ 近拍分音分离追踪（3.5Hz 反向最难件）', reports.find((r) => r.id === 'close-beat-opposite-glide')?.pass ?? false, '差 3.5Hz 且方向相反'],
    ['⑥ 长弱尾巴不污染拟合（tail-stress）', reports.find((r) => r.id === 'tail-stress')?.pass ?? false, '7s + 高底噪'],
    ['⑦ 一声锣分析 ≤ 1 秒', timeOk, `最大墙钟 ${maxMs.toFixed(0)}ms`],
    ['⑧ AudioWorklet 流式同算法路径达标', stream.ok, `轨迹中位 ${stream.medTrackCents.toFixed(1)}¢`],
    ['⑨ 严格语料用例整体通过', strictReports.every((r) => r.pass), `${strictReports.filter((r) => r.pass).length}/${strictReports.length} 严格用例`],
    ['⑩ 极限弱滑音应力件（g≈0.004，放宽 30% 契约）', stressReport?.pass ?? false, stressReport
      ? `最大 g 误差 ${(Math.max(...stressReport.pairs.map((p) => p.gErrRel)) * 100).toFixed(0)}%，方向全对`
      : '未运行'],
  ] as const;
  let allOk = true;
  for (const [name, ok, detail] of checklist) {
    if (!ok) allOk = false;
    console.log(`  ${ok ? '✓' : '✗'} ${name}  [${detail}]`);
  }
  console.log('-'.repeat(78));
  console.log(`  匹配分音对 ${totalPairs}（重点 ${focusPairs}）；逐时刻真值对照 CSV 已写出`);
  console.log(`  总体结论：${allOk ? '全部指标通过 ✅' : '存在未达标项 ❌（见上方 FAIL 明细）'}`);

  // 写 CSV（逐时刻真值答案）
  const csvPath = resolve('test/reports/per-frame-truth.csv');
  mkdirSync(dirname(csvPath), { recursive: true });
  writeFileSync(csvPath, perFrameCsvRows.join('\n'), 'utf8');

  if (jsonPath) {
    const out = {
      generatedAt: new Date().toISOString(),
      gates: { f0Cents: GATE_F0_CENTS, glideRel: GATE_GLIDE_REL, velocitySpread: GATE_VELOCITY_SPREAD, timeMs: GATE_TIME_MS },
      summary: {
        passedCases, totalCases: reports.length, totalPairs, focusPairs,
        strictPassed: strictReports.filter((r) => r.pass).length,
        strictTotal: strictReports.length,
        maxF0ErrCents: maxF0Err, maxGlideRelErr: maxGErr, maxElapsedMs: maxMs,
        velocityOk, streamingOk: stream.ok, allOk,
        stressUltraWeak: stressReport
          ? {
              pass: stressReport.pass,
              maxF0ErrCents: Math.max(...stressReport.pairs.map((p) => p.f0ErrCents)),
              maxGlideRelErr: Math.max(...stressReport.pairs.map((p) => p.gErrRel)),
              directionAllOk: stressReport.pairs.every((p) => p.passDir),
            }
          : null,
      },
      cases: reports,
      velocity: velocityRows,
      streaming: stream,
    };
    const jp = resolve(jsonPath);
    mkdirSync(dirname(jp), { recursive: true });
    writeFileSync(jp, JSON.stringify(out, null, 2), 'utf8');
    console.log(`  JSON 报告：${jp}`);
  }
  console.log(`  逐时刻对照：${csvPath}`);
  return allOk ? 0 : 1;
}

process.exit(main());
