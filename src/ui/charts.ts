/**
 * 纯 Canvas 图表工具：波形缩略图、逐时刻分音轨迹图（离线 + Worklet 实时）、
 * 滑音 f-x 散点拟合图、轨道时间序列。无第三方依赖。
 */
import type { GlideFit } from '../dsp/fit.js';
import type { PartialTrack } from '../dsp/tracker.js';

export const TRACK_COLORS = [
  '#e6c878', '#6fae86', '#7fa8c9', '#d97055', '#c792ea',
  '#e0a458', '#5ec4c4', '#e88fb0', '#a8d08d', '#8ab4f8',
];

export function trackColor(id: number): string {
  return TRACK_COLORS[id % TRACK_COLORS.length];
}

/** 处理高分屏 Canvas 尺寸，返回绘图上下文与 CSS 像素尺寸。 */
function prepareCanvas(canvas: HTMLCanvasElement, cssHeight: number): {
  ctx: CanvasRenderingContext2D; w: number; h: number;
} {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth || canvas.parentElement?.clientWidth || 600;
  const h = cssHeight;
  canvas.style.height = `${h}px`;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/** 迷你波形。 */
export function drawWaveform(canvas: HTMLCanvasElement, samples: Float32Array, color = '#c9a24b'): void {
  const { ctx, w, h } = prepareCanvas(canvas, 44);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = 'rgba(201,162,75,0.10)';
  ctx.fillRect(0, 0, w, h);
  const mid = h / 2;
  const bins = Math.max(64, Math.floor(w));
  const step = Math.floor(samples.length / bins) || 1;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let b = 0; b < bins; b++) {
    let peak = 0;
    const start = b * step;
    for (let i = start; i < Math.min(samples.length, start + step); i += 2) {
      const v = Math.abs(samples[i]);
      if (v > peak) peak = v;
    }
    const y = peak * (mid - 3) * 1.6;
    ctx.moveTo(b, mid - Math.min(y, mid - 2));
    ctx.lineTo(b, mid + Math.min(y, mid - 2));
  }
  ctx.stroke();
  ctx.strokeStyle = 'rgba(240,230,210,0.18)';
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(w, mid);
  ctx.stroke();
}

interface LivePoint { t: number; f: number; a: number }

/** 分音轨迹图：支持离线轨道叠加与 Worklet 实时帧。 */
export class TrackChart {
  private canvas: HTMLCanvasElement;
  private raf = 0;
  private live = new Map<number, LivePoint[]>();
  private liveLatestT = 0;
  private offline: PartialTrack[] | null = null;
  private duration = 1;
  private showOffline = true;
  private yMin = 55;
  private yMax = 4200;
  private hover: { x: number; y: number } | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ro = new ResizeObserver(() => this.scheduleDraw());
    ro.observe(canvas);
    canvas.addEventListener('mousemove', (e) => {
      const rect = canvas.getBoundingClientRect();
      this.hover = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      this.scheduleDraw();
    });
    canvas.addEventListener('mouseleave', () => { this.hover = null; this.scheduleDraw(); });
  }

  setDuration(d: number): void { this.duration = Math.max(0.5, d); }
  setOffline(tracks: PartialTrack[] | null): void {
    this.offline = tracks;
    if (tracks && tracks.length) {
      let mx = 0;
      for (const t of tracks) for (const p of t.points) if (p.f > mx) mx = p.f;
      const niceCeil = [1000, 2000, 3000, 5000, 8000];
      this.yMax = niceCeil.find((n) => n >= mx * 1.1) ?? 8000;
    }
    this.scheduleDraw();
  }
  setShowOffline(on: boolean): void { this.showOffline = on; this.scheduleDraw(); }
  resetLive(): void { this.live.clear(); this.liveLatestT = 0; this.scheduleDraw(); }
  appendLive(frame: { t: number; tracks: Array<{ id: number; f: number; a: number }> }): void {
    this.liveLatestT = Math.max(this.liveLatestT, frame.t);
    for (const tr of frame.tracks) {
      let arr = this.live.get(tr.id);
      if (!arr) { arr = []; this.live.set(tr.id, arr); }
      arr.push({ t: frame.t, f: tr.f, a: tr.a });
      if (arr.length > 4000) arr.shift();
    }
    this.scheduleDraw();
  }
  destroy(): void { cancelAnimationFrame(this.raf); }

  private scheduleDraw(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.draw(); });
  }

  private xOf(t: number, left: number, right: number): number {
    return left + (t / this.duration) * (right - left);
  }
  private yOf(f: number, top: number, bottom: number): number {
    const lo = Math.log(this.yMin);
    const hi = Math.log(this.yMax);
    const v = Math.log(Math.max(this.yMin, Math.min(this.yMax, f)));
    return bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  }

  private draw(): void {
    const cssH = 380;
    const { ctx, w, h } = prepareCanvas(this.canvas, cssH);
    const L = 58, R = 16, T = 16, B = 30;
    const left = L, right = w - R, top = T, bottom = h - B;
    ctx.clearRect(0, 0, w, h);
    // 背景
    ctx.fillStyle = '#100d09';
    ctx.fillRect(0, 0, w, h);

    // 网格 + y 轴对数刻度（只画不超过 yMax 的刻度，避免顶部重叠）
    const yTicks = [60, 100, 200, 300, 500, 1000, 2000, 4000].filter((f) => f <= this.yMax * 1.02);
    ctx.font = '11px var(--font-mono), Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const f of yTicks) {
      const y = this.yOf(f, top, bottom);
      ctx.strokeStyle = 'rgba(240,230,210,0.07)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.lineTo(left, y); ctx.lineTo(right, y); ctx.stroke();
      ctx.fillStyle = '#8a7a60';
      ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, L - 8, y);
    }
    // x 轴时间刻度
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const xTicks = 6;
    for (let i = 0; i <= xTicks; i++) {
      const t = (this.duration * i) / xTicks;
      const x = this.xOf(t, left, right);
      ctx.strokeStyle = 'rgba(240,230,210,0.06)';
      ctx.beginPath(); ctx.lineTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
      ctx.fillStyle = '#8a7a60';
      ctx.fillText(`${t.toFixed(1)}s`, x, h - B + 8);
    }
    // 轴标题（右上，避开左上刻度）
    ctx.fillStyle = '#b9a98c';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('频率 (Hz，对数)', right, 10);

    const drawPolyline = (pts: Array<{ t: number; f: number }>, color: string, width: number, alpha: number, dash: number[] = []) => {
      if (pts.length < 2) return;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dash);
      ctx.lineJoin = 'round';
      ctx.beginPath();
      pts.forEach((p, i) => {
        const x = this.xOf(p.t, left, right);
        const y = this.yOf(p.f, top, bottom);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    };

    // 离线高精度轨道（虚线、半透明）
    if (this.showOffline && this.offline) {
      for (const tr of this.offline) {
        drawPolyline(tr.points, trackColor(tr.id), 1.4, 0.5, [4, 3]);
      }
    }
    // Worklet 实时轨道（实线、亮色）
    for (const [id, pts] of this.live) {
      if (pts.length < 1) continue;
      const color = trackColor(id);
      drawPolyline(pts, color, 2.2, 0.95);
      const last = pts[pts.length - 1];
      const x = this.xOf(last.t, left, right);
      const y = this.yOf(last.f, top, bottom);
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(x, y, 3.2, 0, Math.PI * 2); ctx.fill();
    }
    // 播放头
    if (this.liveLatestT > 0) {
      const x = this.xOf(this.liveLatestT, left, right);
      ctx.strokeStyle = 'rgba(230,200,120,0.55)';
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
    }
    // 悬停读数
    if (this.hover && this.hover.x >= left && this.hover.x <= right) {
      const t = ((this.hover.x - left) / (right - left)) * this.duration;
      ctx.strokeStyle = 'rgba(240,230,210,0.25)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(this.hover.x, top); ctx.lineTo(this.hover.x, bottom); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#f0e6d2';
      ctx.font = '11px monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`t=${t.toFixed(2)}s`, left + 6, top + 4);
    }
  }
}

/** 滑音 f-x 散点 + 拟合直线。 */
export function drawFitScatter(canvas: HTMLCanvasElement, fit: GlideFit): void {
  const cssH = 340;
  const { ctx, w, h } = prepareCanvas(canvas, cssH);
  const L = 62, R = 18, T = 18, B = 44;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#100d09';
  ctx.fillRect(0, 0, w, h);

  const xs = fit.xUsed;
  const ys = fit.usedPoints.map((p) => p.f);
  let xMax = 1.15;
  let yMin = Math.min(fit.f0, ...ys, ...fit.fittedF);
  let yMax = Math.max(fit.f0, ...ys, ...fit.fittedF);
  const yPad = Math.max(2, (yMax - yMin) * 0.12);
  yMin -= yPad; yMax += yPad;
  const X = (x: number) => L + (Math.max(0, x) / xMax) * (w - L - R);
  const Y = (y: number) => T + (1 - (y - yMin) / (yMax - yMin)) * (h - T - B);

  // 网格
  ctx.font = '11px Consolas, monospace';
  ctx.fillStyle = '#8a7a60';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const yN = 5;
  for (let i = 0; i <= yN; i++) {
    const yv = yMin + ((yMax - yMin) * i) / yN;
    const y = Y(yv);
    ctx.strokeStyle = 'rgba(240,230,210,0.07)';
    ctx.beginPath(); ctx.lineTo(L, y); ctx.lineTo(w - R, y); ctx.stroke();
    ctx.fillText(yv.toFixed(0), L - 8, y);
  }
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let xv = 0; xv <= 1.0001; xv += 0.2) {
    const x = X(xv);
    ctx.strokeStyle = 'rgba(240,230,210,0.06)';
    ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, h - B); ctx.stroke();
    ctx.fillStyle = '#8a7a60';
    ctx.fillText(xv.toFixed(1), x, h - B + 8);
  }
  ctx.fillStyle = '#b9a98c';
  ctx.font = '12px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('归一化振幅 x（该分音峰值=1，衰减→0）', (L + w - R) / 2, h - 18);
  ctx.save();
  ctx.translate(16, (T + h - B) / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText('瞬时频率 f (Hz)', 0, 0);
  ctx.restore();

  // 被剔除点（灰）——用 rejectedPoints 的时间无法直接得 x，改画在 f-t 图；
  // 这里只画内点与拟合线。
  // 拟合直线（x=0 截距 f0 → 最大 x）
  const m = (fit.fittedF[fit.fittedF.length - 1] - fit.f0) / Math.max(1e-6, xs[xs.length - 1] ?? 1);
  void m;
  ctx.strokeStyle = fit.direction === 'up' ? '#7fa8c9' : fit.direction === 'down' ? '#d97055' : '#b9a98c';
  ctx.lineWidth = 2.4;
  ctx.setLineDash([7, 4]);
  ctx.beginPath();
  ctx.moveTo(X(0), Y(fit.f0));
  ctx.lineTo(X(xMax), Y(fit.f0 + (fit.glide * fit.f0) * xMax));
  ctx.stroke();
  ctx.setLineDash([]);

  // 内点
  for (let i = 0; i < xs.length; i++) {
    ctx.fillStyle = 'rgba(230,200,120,0.85)';
    ctx.beginPath();
    ctx.arc(X(xs[i]), Y(ys[i]), 3, 0, Math.PI * 2);
    ctx.fill();
  }
  // f0 截距标记
  ctx.fillStyle = '#6fae86';
  ctx.beginPath(); ctx.arc(X(0), Y(fit.f0), 5, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = '#0c0a07'; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.fillStyle = '#8fd0a6';
  ctx.font = '11px Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText(`f₀=${fit.f0.toFixed(2)}Hz`, X(0) + 8, Y(fit.f0) - 6);
}

/** 轨道频率-时间序列（内点彩色、剔除点灰色）。 */
export function drawTrackTimeline(
  canvas: HTMLCanvasElement,
  track: PartialTrack,
  fit: GlideFit | null,
): void {
  const cssH = 220;
  const { ctx, w, h } = prepareCanvas(canvas, cssH);
  const L = 58, R = 16, T = 14, B = 28;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#100d09';
  ctx.fillRect(0, 0, w, h);
  const tMax = track.points.length ? track.points[track.points.length - 1].t : 1;
  let fMin = Infinity, fMax = -Infinity;
  for (const p of track.points) { if (p.f < fMin) fMin = p.f; if (p.f > fMax) fMax = p.f; }
  const pad = Math.max(1, (fMax - fMin) * 0.15);
  fMin -= pad; fMax += pad;
  const X = (t: number) => L + (t / tMax) * (w - L - R);
  const Y = (f: number) => T + (1 - (f - fMin) / (fMax - fMin)) * (h - T - B);
  ctx.strokeStyle = 'rgba(240,230,210,0.07)';
  for (let i = 0; i <= 4; i++) {
    const fv = fMin + ((fMax - fMin) * i) / 4;
    const y = Y(fv);
    ctx.beginPath(); ctx.lineTo(L, y); ctx.lineTo(w - R, y); ctx.stroke();
    ctx.fillStyle = '#8a7a60'; ctx.font = '10px Consolas, monospace'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(fv.toFixed(0), L - 7, y);
  }
  const usedSet = new Set(fit?.usedPoints ?? []);
  // 剔除/坏帧灰点
  for (const p of track.points) {
    if (usedSet.has(p)) continue;
    ctx.fillStyle = 'rgba(138,122,96,0.5)';
    ctx.beginPath(); ctx.arc(X(p.t), Y(p.f), 2, 0, Math.PI * 2); ctx.fill();
  }
  // 内点折线
  if (fit) {
    ctx.strokeStyle = trackColor(track.id);
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    fit.usedPoints.forEach((p, i) => {
      const x = X(p.t), y = Y(p.f);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.stroke();
    for (const p of fit.usedPoints) {
      ctx.fillStyle = trackColor(track.id);
      ctx.beginPath(); ctx.arc(X(p.t), Y(p.f), 2.4, 0, Math.PI * 2); ctx.fill();
    }
  }
  ctx.fillStyle = '#8a7a60'; ctx.font = '11px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let i = 0; i <= 4; i++) ctx.fillText(`${((tMax * i) / 4).toFixed(1)}s`, L + ((w - L - R) * i) / 4, h - B + 7);
}

/** 频率 → 最近十二平均律音名 + 音分偏差。 */
export function noteInfo(f: number): { name: string; cents: number; midi: number } {
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const midiFloat = 69 + 12 * Math.log2(f / 440);
  const midi = Math.round(midiFloat);
  const cents = Math.round((midiFloat - midi) * 100);
  return { name: `${names[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`, cents, midi };
}
