export interface ChartSeries {
  name: string;
  color: string;
  values: ArrayLike<number>;
}

export interface ChartOptions {
  height?: number;
  yMax?: number;
  /** 背景纵向区段标注(如眠期) */
  bands?: Array<{ start: number; end: number; color: string; label?: string }>;
  onHover?: (index: number | null) => void;
}

/** 大数据量折线图:内部抽稀到画布像素密度,支持 hover 取帧 */
export function drawLineChart(
  canvas: HTMLCanvasElement,
  series: ChartSeries[],
  opts: ChartOptions = {},
): () => number | null {
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 900;
  const cssH = opts.height ?? 260;
  canvas.width = cssW * dpr;
  canvas.height = cssH * dpr;
  canvas.style.height = `${cssH}px`;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(dpr, dpr);
  const padL = 44;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const plotW = cssW - padL - padR;
  const plotH = cssH - padT - padB;

  const n = Math.max(...series.map((s) => s.values.length));
  const yMax = opts.yMax ?? 1;

  ctx.fillStyle = '#fffdf7';
  ctx.fillRect(0, 0, cssW, cssH);

  // 区段
  if (opts.bands) {
    for (const b of opts.bands) {
      const x0 = padL + (b.start / Math.max(1, n - 1)) * plotW;
      const x1 = padL + (b.end / Math.max(1, n - 1)) * plotW;
      ctx.fillStyle = b.color;
      ctx.fillRect(x0, padT, x1 - x0, plotH);
      if (b.label && x1 - x0 > 24) {
        ctx.save();
        ctx.fillStyle = '#8a826f';
        ctx.font = '11px sans-serif';
        ctx.translate(x0 + 4, padT + 12);
        ctx.rotate(-Math.PI / 12);
        ctx.fillText(b.label, 0, 0);
        ctx.restore();
      }
    }
  }
  // 网格
  ctx.strokeStyle = '#ece6d8';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#9a927e';
  ctx.font = '11px sans-serif';
  for (let gy = 0; gy <= 4; gy++) {
    const y = padT + (gy / 4) * plotH;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(cssW - padR, y);
    ctx.stroke();
    const val = yMax * (1 - gy / 4);
    ctx.fillText(val.toFixed(yMax <= 1 ? 1 : 0), 8, y + 4);
  }
  // X 轴:按天标注
  ctx.fillText('第1天', padL, cssH - 8);
  ctx.fillText('第20天', padL + plotW * 0.5 - 18, cssH - 8);
  ctx.fillText('第40天', cssW - padR - 42, cssH - 8);

  const xAt = (i: number) => padL + (i / Math.max(1, n - 1)) * plotW;
  const yAt = (v: number) => padT + (1 - Math.max(0, Math.min(yMax, v)) / yMax) * plotH;

  for (const s of series) {
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    const len = s.values.length;
    const step = Math.max(1, Math.floor(len / plotW));
    let started = false;
    for (let i = 0; i < len; i += step) {
      const x = xAt(i);
      const y = yAt(s.values[i]);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  }

  let hoverIndex: number | null = null;
  const move = (ev: MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    if (x < padL || x > cssW - padR) {
      hoverIndex = null;
    } else {
      hoverIndex = Math.round(((x - padL) / plotW) * (n - 1));
    }
    opts.onHover?.(hoverIndex);
  };
  const leave = () => opts.onHover?.(null);
  canvas.onmousemove = move;
  canvas.onmouseleave = leave;
  return () => hoverIndex;
}

/** 眠期区段(来自标注或生命周期表) */
export function sleepBands(
  totalFrames: number,
  phaseOf: (frame: number) => { sleep: boolean; label: string },
): Array<{ start: number; end: number; color: string; label: string }> {
  const bands: Array<{ start: number; end: number; color: string; label: string }> = [];
  let start = -1;
  let label = '';
  for (let i = 0; i < totalFrames; i++) {
    const p = phaseOf(i);
    if (p.sleep && start < 0) {
      start = i;
      label = p.label;
    } else if (!p.sleep && start >= 0) {
      bands.push({ start, end: i, color: 'rgba(180,150,110,0.18)', label });
      start = -1;
    }
  }
  if (start >= 0) bands.push({ start, end: totalFrames, color: 'rgba(180,150,110,0.18)', label });
  return bands;
}
