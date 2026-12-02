/**
 * 页面三：滑音拟合。
 * 展示 Worker 产出的每个分音 f–x（归一化振幅）稳健拟合：
 * 本来音高 f0（x→0 截距）、滑音系数 g（斜率/f0）、方向、总滑幅、
 * 包络时间常数、R² 与残差；并给出 f-x 散点拟合图与轨道时间序列。
 */
import { el, clear, directionLabel } from './dom.js';
import { store } from '../app/store.js';
import { analyzerClient } from '../app/analyzerClient.js';
import { drawFitScatter, drawTrackTimeline, noteInfo, trackColor } from './charts.js';
import type { AnalysisResult } from '../dsp/analyze.js';
import type { GlideFit } from '../dsp/fit.js';

export function mountFitPage(root: HTMLElement): () => void {
  const page = el('div', { class: 'page' });
  root.append(page);

  const takeSelect = el('select', { style: 'min-width:220px' }) as HTMLSelectElement;
  const trackSelect = el('select', { style: 'min-width:200px' }) as HTMLSelectElement;
  const analyzeBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '⚙ 运行 Worker 分析') as HTMLButtonElement;
  const workerBadge = el('span', { class: 'badge worker' }, [el('span', { class: 'dot' }), '拟合在 Web Worker 完成']);

  const headCard = el('section', { class: 'card' }, [
    el('div', { class: 'card-head' }, [
      el('h2', {}, '③ 滑音拟合'),
      workerBadge,
    ]),
    el('p', { class: 'sub' }, '对每条分音追踪 (频率 f, 振幅 a)：先用振幅衰减包络把振幅归一化到敲击峰值尺度 x，再稳健拟合 f = f₀ + m·x。截距 f₀ 即振幅趋零的本来音高，g = m/f₀ 为滑音强弱系数；g>0 衰减时音高下滑（虎音），g<0 上翘（奉锣）。'),
    el('div', { class: 'flex' }, [
      el('label', { class: 'field' }, ['录音', takeSelect]),
      el('label', { class: 'field' }, ['分音', trackSelect]),
      analyzeBtn,
    ]),
  ]);

  const statsGrid = el('div', { class: 'stat-grid', style: 'margin-top:16px' });
  const scatterCanvas = el('canvas', { style: 'width:100%;display:block' }) as HTMLCanvasElement;
  const scatterCard = el('section', { class: 'card', style: 'margin-top:16px' }, [
    el('h3', { style: 'margin-top:0' }, '频率–振幅关系与拟合直线'),
    el('div', { class: 'chart-wrap' }, [scatterCanvas]),
  ]);
  const timelineCanvas = el('canvas', { style: 'width:100%;display:block' }) as HTMLCanvasElement;
  const timelineCard = el('section', { class: 'card', style: 'margin-top:16px' }, [
    el('h3', { style: 'margin-top:0' }, '该分音频率时间序列（彩色=参与拟合，灰色=门控/稳健剔除/不可信帧）'),
    el('div', { class: 'chart-wrap' }, [timelineCanvas]),
  ]);

  const tableWrap = el('div', { class: 'table-wrap' });
  const tableCard = el('section', { class: 'card', style: 'margin-top:16px' }, [
    el('h3', { style: 'margin-top:0' }, '本录音全部分音拟合结果'),
    tableWrap,
  ]);

  page.append(headCard, statsGrid, scatterCard, timelineCard, tableCard);

  let result: AnalysisResult | null = null;
  let takeId: string | null = null;
  let selectedTrackId = 0;

  function findFit(trackId: number): GlideFit | null {
    return result?.fits.find((f) => f.trackId === trackId) ?? null;
  }

  function renderStats(fit: GlideFit): void {
    clear(statsGrid);
    const dir = directionLabel(fit.direction);
    const note = noteInfo(fit.f0);
    const dirEl = el('span', { class: `dir-pill ${dir.cls}` }, `${dir.arrow} ${dir.text}`);
    const stats: Array<{ k: string; v: string; cls?: string; note?: string }> = [
      { k: '本来音高 f₀（振幅→0）', v: fit.f0.toFixed(2), cls: 'gold', note: `最近音名 ${note.name}（${note.cents >= 0 ? '+' : ''}${note.cents} 音分）` },
      { k: '滑音系数 g（相对斜率）', v: `${fit.glide >= 0 ? '+' : ''}${fit.glide.toFixed(4)}`, cls: fit.glide > 0 ? 'red' : fit.glide < 0 ? '' : '', note: `方向：${dir.text}` },
      { k: '峰值总滑幅', v: `${fit.totalCents >= 0 ? '+' : ''}${fit.totalCents.toFixed(1)}`, cls: fit.totalCents > 0 ? 'red' : '', note: '音分（100 音分 = 半音）' },
      { k: '振幅衰减时间常数 τ', v: `${fit.tauEnv.toFixed(2)}`, note: '秒（包络 ln a–t 稳健拟合）' },
      { k: '拟合优度 R²', v: fit.r2.toFixed(3), cls: fit.r2 > 0.9 ? 'green' : '', note: `残差 RMS ${fit.residualCentsRms.toFixed(2)} 音分` },
      { k: '有效拟合帧 / 总帧', v: `${fit.nUsed} / ${fit.nPoints}`, note: `x 门限 ${fit.xGate.toFixed(2)}；可靠=${fit.reliable ? '是' : '否'}` },
    ];
    for (const s of stats) {
      statsGrid.append(el('div', { class: 'stat' }, [
        el('div', { class: 'k' }, s.k),
        el('div', { class: `v ${s.cls ?? ''}` }, [s.v]),
        s.note ? el('div', { class: 'note' }, s.note) : null,
      ]));
    }
    // 方向徽标作为独立卡
    statsGrid.append(el('div', { class: 'stat' }, [
      el('div', { class: 'k' }, '方向判读'),
      el('div', { style: 'margin-top:6px' }, [dirEl]),
      el('div', { class: 'note', style: 'margin-top:8px' },
        fit.direction === 'down' ? '敲下瞬间最响、频率最高，衰减中音高往下走 —— 虎音锣特征。'
        : fit.direction === 'up' ? '敲下瞬间频率偏低，衰减中音高往上翘 —— 奉锣特征。'
        : '滑音不显著或斜率不显著，建议检查录音质量或换力度重录。'),
    ]));
  }

  function renderCharts(fit: GlideFit, trackId: number): void {
    const track = result?.tracks.find((t) => t.id === trackId);
    if (fit) drawFitScatter(scatterCanvas, fit);
    if (track) drawTrackTimeline(timelineCanvas, track, fit);
  }

  function renderTable(): void {
    clear(tableWrap);
    if (!result) {
      tableWrap.append(el('div', { class: 'empty-state' }, [el('p', {}, '暂无分析结果，请先运行 Worker 分析。')]));
      return;
    }
    const rows = result.fits
      .slice()
      .sort((a, b) => a.f0 - b.f0)
      .map((f) => {
        const dir = directionLabel(f.direction);
        const tr = el('tr', {
          class: f.trackId === selectedTrackId ? 'selected' : '',
          onclick: () => { selectedTrackId = f.trackId; store.selectPartial(f.trackId); renderAll(); },
        }, [
          el('td', { style: `color:${trackColor(f.trackId)};font-weight:700` }, `#${f.trackId}`),
          el('td', { class: 'num' }, f.f0.toFixed(2)),
          el('td', { class: 'num' }, `${f.glide >= 0 ? '+' : ''}${f.glide.toFixed(4)}`),
          el('td', {}, el('span', { class: `dir-pill ${dir.cls}`, style: 'font-size:11px;padding:2px 8px' }, `${dir.arrow} ${dir.text}`)),
          el('td', { class: 'num' }, `${f.totalCents >= 0 ? '+' : ''}${f.totalCents.toFixed(1)}`),
          el('td', { class: 'num' }, f.r2.toFixed(3)),
          el('td', { class: 'num' }, f.residualCentsRms.toFixed(1)),
          el('td', { class: 'num' }, `${f.nUsed}/${f.nPoints}`),
        ]);
        return tr;
      });
    tableWrap.append(el('table', { class: 'data' }, [
      el('thead', {}, el('tr', {}, [
        el('th', {}, '轨道'), el('th', { class: 'num' }, 'f₀ Hz'), el('th', { class: 'num' }, 'g'),
        el('th', {}, '方向'), el('th', { class: 'num' }, '总滑幅 ¢'), el('th', { class: 'num' }, 'R²'),
        el('th', { class: 'num' }, '残差 ¢'), el('th', { class: 'num' }, '帧'),
      ])),
      el('tbody', {}, rows),
    ]));
  }

  function renderTrackSelect(): void {
    clear(trackSelect);
    if (!result || result.fits.length === 0) {
      trackSelect.append(el('option', { value: '' }, '（无拟合）'));
      return;
    }
    const sorted = result.fits.slice().sort((a, b) => a.f0 - b.f0);
    for (const f of sorted) {
      trackSelect.append(el('option', { value: String(f.trackId), ...(f.trackId === selectedTrackId ? { selected: true } : {}) },
        `#${f.trackId}  f₀=${f.f0.toFixed(1)}Hz  g=${f.glide >= 0 ? '+' : ''}${f.glide.toFixed(4)}`));
    }
  }

  function renderAll(): void {
    const s = store.get();
    const take = s.takes.find((t) => t.id === takeSelect.value) ?? null;
    takeId = take?.id ?? null;
    result = take && s.analyses[take.id] ? s.analyses[take.id] : null;

    // 同步录音下拉
    if (takeSelect.options.length !== s.takes.length) {
      clear(takeSelect);
      for (const t of s.takes) takeSelect.append(el('option', { value: t.id }, t.name));
    }
    if (take) takeSelect.value = take.id;

    if (!result) {
      clear(statsGrid);
      scatterCanvas.getContext('2d')?.clearRect(0, 0, scatterCanvas.width, scatterCanvas.height);
      timelineCanvas.getContext('2d')?.clearRect(0, 0, timelineCanvas.width, timelineCanvas.height);
      renderTrackSelect();
      renderTable();
      return;
    }

    // 选择轨道：外部指定（从追踪页跳来）优先，否则当前选择，否则第一个可靠/最低频
    const external = s.selectedPartialTrackId;
    if (external !== null && result.fits.some((f) => f.trackId === external)) selectedTrackId = external;
    else if (!result.fits.some((f) => f.trackId === selectedTrackId)) {
      const reliable = result.fits.filter((f) => f.reliable).sort((a, b) => a.f0 - b.f0);
      selectedTrackId = (reliable[0] ?? result.fits.slice().sort((a, b) => a.f0 - b.f0)[0]).trackId;
    }
    trackSelect.value = String(selectedTrackId);
    renderTrackSelect();
    const fit = findFit(selectedTrackId);
    if (fit) {
      renderStats(fit);
      renderCharts(fit, selectedTrackId);
    }
    renderTable();
  }

  takeSelect.addEventListener('change', () => { selectedTrackId = 0; store.selectPartial(null); renderAll(); });
  trackSelect.addEventListener('change', () => {
    selectedTrackId = Number(trackSelect.value);
    store.selectPartial(selectedTrackId);
    renderAll();
  });

  analyzeBtn.addEventListener('click', async () => {
    const s = store.get();
    const take = s.takes.find((t) => t.id === takeSelect.value) ?? currentTakeFallback();
    if (!take) { store.toast('error', '请先在导入页添加录音'); return; }
    analyzeBtn.disabled = true;
    analyzeBtn.textContent = '分析中…';
    store.setAnalyzing(take.id, true);
    try {
      const r = await analyzerClient.analyze(take.samples, take.sr, { takeId: take.id, velocityLabel: take.velocity });
      store.setAnalysis(take.id, r);
      store.toast('success', `拟合完成：${r.fits.length} 个分音，${r.totalMs.toFixed(0)}ms`);
    } catch (err) {
      store.setAnalyzing(take.id, false);
      store.toast('error', `分析失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      analyzeBtn.disabled = false;
      analyzeBtn.textContent = '⚙ 运行 Worker 分析';
      renderAll();
    }
  });

  function currentTakeFallback() {
    return store.get().takes[0] ?? null;
  }

  // 初次填充录音选项
  for (const t of store.get().takes) takeSelect.append(el('option', { value: t.id }, t.name));
  const unsub = store.subscribe(() => renderAll());
  renderAll();

  return () => { unsub(); page.remove(); };
}
