import type { BreedSpec, FrameAnnotation, LightingScheme } from '../types';
import type { Rng } from './rng';
import { mulberry32, hashSeed } from './rng';
import { FEEDING_TIMES, MINUTES_PER_DAY, lightAt } from '../lib/lifecycle';

/**
 * 蚕房场景绘制器。按标注逐分钟画出:
 *  - 竹匾、墙面与昼夜/灯光光照(全局 multiply 叠加,模拟开窗自然光与暖黄灯光)
 *  - 按龄期长大的蚕(分节身体 + 品种环纹),活动量驱动蠕动位移,蜕皮画出蜕壳
 *  - 四次给桑铺上去的桑叶(带老化/被吃掉的衰减)
 *  - 上蔟蔟架、游走蚕与逐步成形的蚕茧,化蛹后画面静止
 * 全部状态由分钟数与确定性 RNG 推导,不保留跨帧可变状态,可随机定位任意帧。
 */

interface WormObj {
  x: number;
  y: number;
  phase: number;
}

interface LeafObj {
  x: number;
  y: number;
  angle: number;
  size: number;
  born: number;
}

const TRAY_MARGIN = 110;

export class ScenePainter {
  readonly canvas: OffscreenCanvas;
  private readonly ctx: OffscreenCanvasRenderingContext2D;
  private readonly worms: WormObj[] = [];
  private readonly rng: Rng;

  constructor(
    private readonly breed: BreedSpec,
    private readonly lighting: LightingScheme,
    readonly width: number,
    readonly height: number,
    seedBase: number,
  ) {
    this.canvas = new OffscreenCanvas(width, height);
    const ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('无法创建 2D 绘图上下文');
    this.ctx = ctx;
    this.rng = mulberry32(hashSeed(seedBase, 7));
    const cols = 8;
    const rows = 6;
    const x0 = TRAY_MARGIN + 90;
    const y0 = TRAY_MARGIN + 80;
    const dx = (width - 2 * TRAY_MARGIN - 180) / (cols - 1);
    const dy = (height - 2 * TRAY_MARGIN - 160) / (rows - 1);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        this.worms.push({
          x: x0 + c * dx + (this.rng() - 0.5) * 60,
          y: y0 + r * dy + (this.rng() - 0.5) * 60,
          phase: this.rng() * Math.PI * 2,
        });
      }
    }
  }

  /** 找最近一次给桑起始分钟与上一次 */
  private recentFeedings(minute: number): number[] {
    const dayStart = Math.floor(minute / MINUTES_PER_DAY) * MINUTES_PER_DAY;
    const today = FEEDING_TIMES.map((t) => dayStart + t);
    const yesterday = FEEDING_TIMES.map((t) => dayStart - MINUTES_PER_DAY + t);
    return [...yesterday, ...today].filter((t) => t <= minute).sort((a, b) => b - a).slice(0, 2);
  }

  private leavesFor(minute: number): LeafObj[] {
    const feeds = this.recentFeedings(minute);
    const leaves: LeafObj[] = [];
    feeds.forEach((feedTime, batchIdx) => {
      const age = minute - feedTime;
      if (age > 240) return;
      const r = mulberry32(hashSeed(feedTime, this.breed.id.length * 13 + batchIdx));
      const count = 34;
      for (let i = 0; i < count; i++) {
        leaves.push({
          x: TRAY_MARGIN + 40 + r() * (this.width - 2 * TRAY_MARGIN - 80),
          y: TRAY_MARGIN + 40 + r() * (this.height - 2 * TRAY_MARGIN - 80),
          angle: r() * Math.PI * 2,
          size: 26 + r() * 26,
          born: feedTime,
        });
      }
    });
    return leaves;
  }

  /** 光照乘子:暗场/白天/暖灯三态,晨昏 20 分钟渐变,开关灯 2 分钟淡化 */
  private lightMultipliers(minute: number): [number, number, number] {
    const tod = minute % MINUTES_PER_DAY;
    const ramp = (edge: number, width: number) => {
      const d = tod - edge;
      if (d <= 0) return 0;
      if (d >= width) return 1;
      const t = d / width;
      return t * t * (3 - 2 * t);
    };
    let dayFactor = 0;
    if (this.lighting !== 'all-day-lamp') {
      const dawn = ramp(6 * 60 + 30, 20);
      const dusk = 1 - ramp(18 * 60 + 30, 20);
      dayFactor = Math.min(dawn, dusk);
      if (tod < 6 * 60 + 30 || tod >= 18 * 60 + 30 + 20) dayFactor = 0;
    }
    let lampFactor = 0;
    if (this.lighting === 'all-day-lamp') lampFactor = 1;
    if (this.lighting === 'day-window-night-lamp') {
      const on = ramp(18 * 60 + 30, 2);
      const off = 1 - ramp(22 * 60, 2);
      lampFactor = Math.min(on, off);
      if (tod < 18 * 60 + 30 || tod >= 22 * 60 + 2) lampFactor = 0;
    }
    const dark: [number, number, number] = [0.4, 0.43, 0.5];
    const day: [number, number, number] = [1.0, 0.985, 0.93];
    const lamp: [number, number, number] = [1.0, 0.78, 0.55];
    const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t);
    let m = mix(dark, day, dayFactor);
    m = mix(m, lamp, lampFactor);
    // 监控轻微闪烁
    const flicker = 1 + (this.rng() - 0.5) * 0.03;
    return [m[0] * flicker, m[1] * flicker, m[2] * flicker];
  }

  private drawBackground() {
    const { ctx, width, height } = this;
    ctx.fillStyle = '#9a8f7d';
    ctx.fillRect(0, 0, width, height);
    // 墙面分缝
    ctx.strokeStyle = 'rgba(80,70,55,0.35)';
    ctx.lineWidth = 2;
    for (let x = 0; x < width; x += 240) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    // 竹匾
    ctx.fillStyle = '#c4a46c';
    ctx.fillRect(TRAY_MARGIN, TRAY_MARGIN, width - 2 * TRAY_MARGIN, height - 2 * TRAY_MARGIN);
    ctx.strokeStyle = 'rgba(110,80,40,0.5)';
    ctx.lineWidth = 3;
    for (let y = TRAY_MARGIN + 18; y < height - TRAY_MARGIN; y += 26) {
      ctx.beginPath();
      ctx.moveTo(TRAY_MARGIN + 8, y);
      ctx.lineTo(width - TRAY_MARGIN - 8, y);
      ctx.stroke();
    }
    ctx.strokeStyle = '#7d5c2e';
    ctx.lineWidth = 10;
    ctx.strokeRect(TRAY_MARGIN, TRAY_MARGIN, width - 2 * TRAY_MARGIN, height - 2 * TRAY_MARGIN);
  }

  private drawLeaves(minute: number, phase: string) {
    if (phase === 'pupa' || phase === 'cocoon' || phase === 'mounting') return;
    const { ctx } = this;
    for (const leaf of this.leavesFor(minute)) {
      const age = minute - leaf.born;
      // 桑叶被吃掉:尺寸与不透明度随时间衰减
      const remain = Math.max(0, 1 - age / 240);
      const size = leaf.size * (0.55 + 0.45 * remain);
      const alpha = 0.55 + 0.4 * remain;
      const green = Math.round(128 - 45 * (1 - remain));
      ctx.save();
      ctx.translate(leaf.x, leaf.y);
      ctx.rotate(leaf.angle);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = `rgb(${50 + 30 * (1 - remain)},${green},${48})`;
      ctx.beginPath();
      ctx.ellipse(0, 0, size, size * 0.62, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(30,70,30,0.7)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(-size * 0.8, 0);
      ctx.lineTo(size * 0.8, 0);
      ctx.stroke();
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }

  private drawWorm(w: WormObj, minute: number, a: FrameAnnotation) {
    const { ctx } = this;
    const activity = a.groundTruthActivity;
    const crawl = activity * 14;
    const x = w.x + Math.sin(minute * 0.05 + w.phase) * crawl;
    const y = w.y + Math.cos(minute * 0.043 + w.phase * 1.7) * crawl;
    const angle = Math.sin(minute * 0.03 + w.phase) * 0.6 + w.phase * 0.15;
    const len = Math.max(8, a.bodySize);
    const radius = len * 0.13;
    const segments = 8;
    const [br, bg, bb] = a.phase === 'ant'
      ? ([110, 96, 78] as const)
      : ([this.breed.bodyTint[0], this.breed.bodyTint[1], this.breed.bodyTint[2]] as const);

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    // 蜕皮:先画一层稍大的暗色旧皮轮廓
    if (a.ecdysis) {
      ctx.strokeStyle = 'rgba(90,80,60,0.55)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(-len * 0.15, 0, len * 0.55, radius * 1.25, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    for (let i = 0; i < segments; i++) {
      const t = i / (segments - 1);
      const sx = (t - 0.5) * len * 0.82;
      const sy = Math.sin(minute * 0.18 + w.phase + i * 0.9) * radius * 0.28 * (0.3 + activity);
      const rr = radius * (1 - t * 0.35) * (i === 0 ? 1.12 : 1);
      ctx.fillStyle = `rgb(${Math.round(br)},${Math.round(bg)},${Math.round(bb)})`;
      ctx.beginPath();
      ctx.arc(sx, sy, rr, 0, Math.PI * 2);
      ctx.fill();
      // 品种环纹:深色细环,码率压力测试的关键细节
      if (i > 0 && i <= this.breed.ringCount) {
        ctx.strokeStyle = 'rgba(120,105,80,0.8)';
        ctx.lineWidth = Math.max(1, radius * 0.22);
        ctx.beginPath();
        ctx.arc(sx - rr * 0.4, sy, rr * 0.92, -1.1, 1.1);
        ctx.stroke();
      }
    }
    // 头部
    ctx.fillStyle = '#6e5c42';
    ctx.beginPath();
    ctx.arc(-len * 0.46, 0, radius * 0.85, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawMountage(minute: number, a: FrameAnnotation) {
    const { ctx, width, height } = this;
    const x0 = TRAY_MARGIN + 30;
    const y0 = TRAY_MARGIN + 30;
    const w = width - 2 * TRAY_MARGIN - 60;
    const h = height - 2 * TRAY_MARGIN - 60;
    ctx.strokeStyle = '#a9824a';
    ctx.lineWidth = 5;
    for (let i = 0; i <= 10; i++) {
      const x = x0 + (w / 10) * i;
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.lineTo(x + 40, y0 + h);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x, y0 + h);
      ctx.lineTo(x + 40, y0);
      ctx.stroke();
    }
    // 上蔟期蚕四处游走找位;结茧/化蛹期茧子逐渐成形并静止
    const cocoonProgress =
      a.phase === 'mounting' ? 0.15 : a.phase === 'cocoon' ? Math.min(1, (minute % MINUTES_PER_DAY) / 1440 + 0.4) : 1;
    this.worms.forEach((worm, idx) => {
      const homeX = TRAY_MARGIN + 60 + (idx % 8) * (w / 8) + 30;
      const homeY = TRAY_MARGIN + 60 + Math.floor(idx / 8) * (h / 6) + 20;
      if (a.phase === 'mounting') {
        const wander = a.groundTruthActivity * 60;
        const x = homeX + Math.sin(minute * 0.06 + worm.phase) * wander;
        const y = homeY + Math.cos(minute * 0.05 + worm.phase) * wander;
        this.drawWormAt(x, y, worm.phase, a);
      } else {
        const r = 22 * Math.min(1, cocoonProgress + (idx % 3) * 0.08);
        ctx.fillStyle = `rgb(${238 - idx},${232 - idx},214)`;
        ctx.beginPath();
        ctx.ellipse(homeX, homeY, r, r * 1.25, 0.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = 'rgba(180,170,150,0.6)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    });
  }

  private drawWormAt(x: number, y: number, angle: number, a: FrameAnnotation) {
    const { ctx } = this;
    const len = Math.max(8, a.bodySize) * 0.9;
    const radius = len * 0.13;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    for (let i = 0; i < 8; i++) {
      const t = i / 7;
      ctx.fillStyle = `rgb(${this.breed.bodyTint[0]},${this.breed.bodyTint[1]},${this.breed.bodyTint[2]})`;
      ctx.beginPath();
      ctx.arc((t - 0.5) * len * 0.82, 0, radius * (1 - t * 0.35), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /** 绘制指定分钟的一帧,返回 OffscreenCanvas(可直接构造 VideoFrame) */
  frame(minute: number, a: FrameAnnotation): OffscreenCanvas {
    const { ctx, width, height } = this;
    ctx.globalCompositeOperation = 'source-over';
    this.drawBackground();
    this.drawLeaves(minute, a.phase);

    if (a.phase === 'mounting' || a.phase === 'cocoon' || a.phase === 'pupa') {
      this.drawMountage(minute, a);
    } else {
      for (const w of this.worms) this.drawWorm(w, minute, a);
    }

    // 光照:暗场压暗、暖灯偏黄,全部以 multiply 叠加(只压不抬,色彩校正阶段再归一)
    const [mr, mg, mb] = this.lightMultipliers(minute);
    ctx.globalCompositeOperation = 'multiply';
    ctx.fillStyle = `rgb(${Math.round(mr * 255)},${Math.round(mg * 255)},${Math.round(mb * 255)})`;
    ctx.fillRect(0, 0, width, height);
    ctx.globalCompositeOperation = 'source-over';
    return this.canvas;
  }

  static expectedLight(lighting: LightingScheme, minute: number) {
    return lightAt(lighting, minute);
  }
}
