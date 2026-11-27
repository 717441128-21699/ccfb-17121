import { store } from '../store';
import { drawLineChart, sleepBands } from './chart';
import { applyManualAdjustment, resetManualAdjustment } from '../lib/scoring';
import { maxAdjacentWindowSpeedRatio } from '../lib/planner';
import { buildPhaseTable, phaseAt, phaseLabel, dayAt } from '../lib/lifecycle';
import { BREEDS } from '../lib/breeds';

export function renderTimelinePage(root: HTMLElement): void {
  const s = store.get();
  if (!s.plan || s.scored.length === 0) {
    root.innerHTML = `<div class="panel"><h2>抽帧时间线</h2><p class="hint">请先在导入页分析录像。</p></div>`;
    return;
  }
  const table = s.breed ? buildPhaseTable(BREEDS[s.breed]) : null;
  const n = s.scored.length;
  const bands = table
    ? sleepBands(n, (f) => {
        const p = phaseAt(table, f);
        return { sleep: p.sleep, label: phaseLabel(p.phase) };
      })
    : [];

  root.innerHTML = `
    <div class="panel">
      <h2>③ 抽帧时间线与手动调分</h2>
      <p class="hint">曲线为每一段的「值得看」分数。在分数图上按住鼠标拖选一个区间,再点加减按钮即可拉高/压低该段;调整后抽帧密度、速度曲线与色彩校正立即重算。眠期与夜间低分段自动大间隔跳过,喂叶/蜕皮/上蔟高分段放慢多留帧。</p>
      <div class="row">
        <div class="field"><label>目标成片时长(秒)</label><input type="number" id="duration" value="${s.targetDurationSec}" min="30" max="900" step="5" /></div>
        <div class="field"><label>输出帧率</label><input type="number" id="fps" value="${s.outputFps}" min="15" max="60" step="5" /></div>
        <button class="ghost" id="apply-duration">应用参数</button>
      </div>
      <div class="metric-grid" style="margin-top:14px">
        <div class="metric-card"><div class="v" id="m-outframes">${s.plan.sourceFrames.length}</div><div class="k">成片帧数</div></div>
        <div class="metric-card"><div class="v" id="m-duration">${s.plan.achievedDurationSec.toFixed(1)}s</div><div class="k">成片时长</div></div>
        <div class="metric-card"><div class="v" id="m-ratio">${maxAdjacentWindowSpeedRatio(s.plan.sourceFrames, s.plan.outputFps).toFixed(2)}</div><div class="k">相邻两秒最大倍速比(≤2)</div></div>
        <div class="metric-card"><div class="v" id="m-selection">未选择</div><div class="k">当前选中区间</div></div>
      </div>
      <div style="margin-top:16px">
        <canvas class="chart" id="chart-score" style="height:260px;cursor:crosshair"></canvas>
        <div class="legend"><span><i style="background:#4d7a3a"></i>生效分数(含手动)</span><span><i style="background:#9a927e"></i>原始分数</span><span id="sel-info"></span></div>
      </div>
      <div class="timeline-controls">
        <button class="primary" id="up-strong">区间 +0.30</button>
        <button class="ghost" id="up">+0.15</button>
        <button class="ghost" id="down">−0.15</button>
        <button class="ghost" id="down-strong">−0.30</button>
        <button class="ghost" id="reset">清除全部手动调整</button>
      </div>
      <div style="margin-top:18px">
        <canvas class="chart" id="chart-speed" style="height:200px"></canvas>
        <div class="legend"><span><i style="background:#3a5f8f"></i>延时倍速(源帧/成片帧,越高越快)</span><span>速度曲线经平滑约束,相邻两秒倍速差不超过一倍</span></div>
      </div>
      <div class="row" style="margin-top:18px">
        <button class="primary" id="to-export">进入成片导出</button>
      </div>
    </div>`;

  const scoreCanvas = root.querySelector('#chart-score') as HTMLCanvasElement;
  let selStart: number | null = null;
  let selEnd: number | null = null;
  const selInfo = root.querySelector('#sel-info') as HTMLSpanElement;

  const drawScore = () => {
    const st = store.get();
    drawLineChart(
      scoreCanvas,
      [
        { name: '原始', color: '#9a927e', values: new Float32Array(st.scored.map((x) => x.score)) },
        { name: '生效', color: '#4d7a3a', values: new Float32Array(st.scored.map((x) => x.effectiveScore)) },
      ],
      {
        height: 260,
        bands,
        onHover: (idx) => {
          if (idx === null || !table) {
            selInfo.textContent = selStart !== null ? selInfo.textContent : '';
            return;
          }
          const p = phaseAt(table, idx);
          selInfo.textContent = `帧 ${idx} · 第 ${dayAt(idx)} 天 · ${phaseLabel(p.phase)} · 分数 ${st.scored[idx].effectiveScore.toFixed(2)}`;
        },
      },
    );
    drawSelectionOverlay();
  };

  const drawSelectionOverlay = () => {
    if (selStart === null || selEnd === null) return;
    const dpr = window.devicePixelRatio || 1;
    const ctx = scoreCanvas.getContext('2d')!;
    const cssW = scoreCanvas.clientWidth;
    const padL = 44;
    const padR = 14;
    const plotW = cssW - padL - padR;
    const x0 = padL + (Math.min(selStart, selEnd) / Math.max(1, n - 1)) * plotW;
    const x1 = padL + (Math.max(selStart, selEnd) / Math.max(1, n - 1)) * plotW;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = 'rgba(77,122,58,0.18)';
    ctx.fillRect(x0 * dpr, 14 * dpr, (x1 - x0) * dpr, (260 - 40) * dpr);
    ctx.restore();
  };

  const frameFromEvent = (ev: MouseEvent): number => {
    const rect = scoreCanvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    const padL = 44;
    const padR = 14;
    const plotW = rect.width - padL - padR;
    return Math.max(0, Math.min(n - 1, Math.round(((x - padL) / plotW) * (n - 1))));
  };

  scoreCanvas.addEventListener('mousedown', (ev) => {
    selStart = frameFromEvent(ev);
    selEnd = selStart;
  });
  scoreCanvas.addEventListener('mousemove', (ev) => {
    if (selStart === null) return;
    selEnd = frameFromEvent(ev);
    drawScore();
  });
  scoreCanvas.addEventListener('mouseup', () => {
    if (selStart !== null && selEnd !== null) {
      const a = Math.min(selStart, selEnd);
      const b = Math.max(selStart, selEnd);
      const label = table ? `第 ${dayAt(a)}-${dayAt(b)} 天 · 帧 ${a}-${b}` : `帧 ${a}-${b}`;
      (root.querySelector('#m-selection') as HTMLElement).textContent = label;
    }
  });

  const adjust = (offset: number) => {
    if (selStart === null || selEnd === null) return;
    const a = Math.min(selStart, selEnd);
    const b = Math.max(selStart, selEnd);
    const updated = applyManualAdjustment(store.get().scored, a, b, offset);
    store.set({ scored: updated, busy: true, busyStage: '重新计算抽帧' });
    void store
      .recomputeInWorker()
      .catch((e) => store.set({ error: (e as Error).message }))
      .finally(() => {
        store.set({ busy: false });
        renderTimelinePage(root);
      });
  };
  root.querySelector('#up-strong')!.addEventListener('click', () => adjust(0.3));
  root.querySelector('#up')!.addEventListener('click', () => adjust(0.15));
  root.querySelector('#down')!.addEventListener('click', () => adjust(-0.15));
  root.querySelector('#down-strong')!.addEventListener('click', () => adjust(-0.3));
  root.querySelector('#reset')!.addEventListener('click', () => {
    store.set({ scored: resetManualAdjustment(store.get().scored), busy: true });
    void store
      .recomputeInWorker()
      .catch((e) => store.set({ error: (e as Error).message }))
      .finally(() => {
        store.set({ busy: false });
        selStart = selEnd = null;
        renderTimelinePage(root);
      });
  });

  root.querySelector('#apply-duration')!.addEventListener('click', () => {
    const duration = Number((root.querySelector('#duration') as HTMLInputElement).value);
    const fps = Number((root.querySelector('#fps') as HTMLInputElement).value);
    store.set({ targetDurationSec: duration, outputFps: fps, busy: true });
    void store
      .recomputeInWorker()
      .catch((e) => store.set({ error: (e as Error).message }))
      .finally(() => {
        store.set({ busy: false });
        renderTimelinePage(root);
      });
  });

  const drawSpeed = () => {
    const st = store.get();
    if (!st.plan) return;
    const speed = st.plan.speedCurve;
    drawLineChart(root.querySelector('#chart-speed') as HTMLCanvasElement, [
      { name: '倍速', color: '#3a5f8f', values: new Float32Array(speed) },
    ], {
      height: 200,
      yMax: Math.max(4, Math.ceil(Math.max(...speed))),
    });
  };

  drawScore();
  drawSpeed();
  root.querySelector('#to-export')!.addEventListener('click', () => store.set({ page: 'export' }));
}
