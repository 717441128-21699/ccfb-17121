import { store } from '../store';
import { drawLineChart, sleepBands } from './chart';
import { buildPhaseTable, phaseAt, phaseLabel, dayAt } from '../lib/lifecycle';
import { BREEDS } from '../lib/breeds';
import type { FrameMetrics } from '../types';

export function renderCurvePage(root: HTMLElement): void {
  const s = store.get();
  const metrics = s.metrics;
  const n = metrics.length;
  const table = s.breed ? buildPhaseTable(BREEDS[s.breed]) : null;
  const bands = table
    ? sleepBands(n, (f) => {
        const p = phaseAt(table, f);
        return { sleep: p.sleep, label: phaseLabel(p.phase) };
      })
    : [];

  const seriesOf = (pick: (m: FrameMetrics) => number) => {
    const arr = new Float32Array(n);
    for (let i = 0; i < n; i++) arr[i] = pick(metrics[i]);
    return arr;
  };

  const avg = (pick: (m: FrameMetrics) => number) => {
    let sum = 0;
    for (const m of metrics) sum += pick(m);
    return sum / Math.max(1, n);
  };
  const feedingEvents = metrics.filter((m) => m.feedingDelta > 0.25).length;

  root.innerHTML = `
    <div class="panel">
      <h2>② 活动量曲线</h2>
      <p class="hint">三条评分信号:蚕的活动量(帧间差异)、桑叶铺上去的瞬时变化(绿色覆盖差)、蚕身变大速度(蚕体覆盖增长)。灰色纵带为眠期。在图上移动鼠标可查看对应第几天、第几龄。</p>
      <div class="metric-grid">
        <div class="metric-card"><div class="v">${n.toLocaleString()}</div><div class="k">源帧总数</div></div>
        <div class="metric-card"><div class="v">${avg((m) => m.activity).toFixed(3)}</div><div class="k">平均活动量</div></div>
        <div class="metric-card"><div class="v">${feedingEvents}</div><div class="k">检测到的喂叶事件</div></div>
        <div class="metric-card"><div class="v">${avg((m) => m.meanLuma).toFixed(0)}</div><div class="k">平均亮度 0-255</div></div>
        <div class="metric-card"><div class="v">${(avg((m) => m.warmShift)).toFixed(1)}</div><div class="k">平均暖调偏移</div></div>
      </div>
      <div style="margin-top:18px">
        <canvas class="chart" id="chart-activity"></canvas>
        <div class="legend"><span><i style="background:#c0552e"></i>活动量</span><span><i style="background:#3f7d3f"></i>喂叶变化</span><span><i style="background:#3a5f8f"></i>生长速度(×4)</span><span id="hover-info"></span></div>
      </div>
      <div style="margin-top:18px">
        <canvas class="chart" id="chart-light" style="height:200px"></canvas>
        <div class="legend"><span><i style="background:#8a7a2e"></i>亮度曲线</span><span><i style="background:#b26a2c"></i>暖调偏移(×0.5+0.5)</span><span>昼夜与灯光的大幅波动将在导出时平滑归一</span></div>
      </div>
      <div class="row" style="margin-top:18px">
        <button class="primary" id="to-timeline">进入抽帧时间线</button>
      </div>
    </div>`;

  const hoverInfo = root.querySelector('#hover-info') as HTMLSpanElement;
  const hoverText = (idx: number | null) => {
    if (idx === null || !table) {
      hoverInfo.textContent = '';
      return;
    }
    const p = phaseAt(table, idx);
    hoverInfo.textContent = `帧 ${idx} · 第 ${dayAt(idx)} 天 · ${phaseLabel(p.phase)}`;
  };

  drawLineChart(
    root.querySelector('#chart-activity') as HTMLCanvasElement,
    [
      { name: '活动量', color: '#c0552e', values: seriesOf((m) => m.activity) },
      { name: '喂叶', color: '#3f7d3f', values: seriesOf((m) => m.feedingDelta) },
      {
        name: '生长',
        color: '#3a5f8f',
        values: (() => {
          const g = new Float32Array(n);
          for (let i = 1; i < n; i++) g[i] = Math.min(1, Math.max(0, metrics[i].bodyCoverage - metrics[i - 1].bodyCoverage) * 4);
          return g;
        })(),
      },
    ],
    { height: 280, bands, onHover: hoverText },
  );

  drawLineChart(
    root.querySelector('#chart-light') as HTMLCanvasElement,
    [
      { name: '亮度', color: '#8a7a2e', values: seriesOf((m) => m.meanLuma / 255) },
      { name: '暖调', color: '#b26a2c', values: seriesOf((m) => 0.5 + m.warmShift / 100) },
    ],
    { height: 210, bands, onHover: hoverText },
  );

  root.querySelector('#to-timeline')!.addEventListener('click', () => {
    store.set({ busy: true, busyStage: '规划抽帧' });
    void store
      .recomputeInWorker()
      .catch((e) => store.set({ error: (e as Error).message }))
      .finally(() => {
        store.set({ busy: false, page: 'timeline' });
      });
  });
}
