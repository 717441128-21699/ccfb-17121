/**
 * 页面二：分音追踪。
 *  - 实时逐时刻追踪跑在 AudioWorklet（GongTrackerProcessor + StreamingTracker），
 *    播放录音时帧结果经 port 回主线程，Canvas 实时绘制各分音频率轨迹；
 *  - 离线 Worker 分析得到的高精度轨道（与拟合同源）可虚线叠加对照；
 *  - 下方轨道表列出每条分音的种子频率与拟合系数，点击跳转拟合页。
 */
import { el, clear, directionLabel } from './dom.js';
import { store, currentTake, type Take } from '../app/store.js';
import { analyzerClient } from '../app/analyzerClient.js';
import { ensureTrackerWorklet, toAudioBuffer, getAudioContext } from '../audio/audioUtils.js';
import { TrackChart, trackColor } from './charts.js';
import type { AnalysisResult } from '../dsp/analyze.js';

interface LiveSession {
  source: AudioBufferSourceNode;
  worklet: AudioWorkletNode;
  muteGain: GainNode;
  monitorGain: GainNode;
}

export function mountTrackPage(root: HTMLElement): () => void {
  const page = el('div', { class: 'page' });
  root.append(page);

  /* ---------- 控制条 ---------- */
  const takeSelect = el('select', { style: 'min-width:220px' }) as HTMLSelectElement;
  const offlineToggle = el('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
  const liveBtn = el('button', { class: 'btn btn-primary', type: 'button' }, '▶ 播放并启动 Worklet 实时追踪') as HTMLButtonElement;
  const analyzeBtn = el('button', { class: 'btn', type: 'button' }, '⚙ Worker 高精度分析') as HTMLButtonElement;
  const liveStatus = el('span', { class: 'muted mono', 'data-testid': 'live-status', style: 'font-size:12.5px' }, 'Worklet 未启动') as HTMLSpanElement;

  const controls = el('div', { class: 'card' }, [
    el('div', { class: 'card-head' }, [
      el('h2', {}, '② 分音追踪'),
      el('span', { class: 'badge worklet' }, [el('span', { class: 'dot' }), 'AudioWorklet 实时']),
      el('span', { class: 'badge worker' }, [el('span', { class: 'dot' }), 'Web Worker 离线']),
    ]),
    el('p', { class: 'sub' }, '播放录音时，逐帧分音追踪在 AudioWorklet 音频线程内运行；离线高精度轨道来自 Worker 分析，两者共用同一套追踪核心。'),
    el('div', { class: 'flex' }, [
      el('label', { class: 'field' }, ['选择录音', takeSelect]),
      el('label', { class: 'checkline', style: 'margin-top:22px' }, [offlineToggle, '叠加 Worker 离线轨道']),
      analyzeBtn,
      liveBtn,
      liveStatus,
    ]),
  ]);

  /* ---------- 图表 ---------- */
  const canvas = el('canvas', { style: 'width:100%; display:block' }) as HTMLCanvasElement;
  const chartHint = el('div', { class: 'chart-hint' }, '请先在「录音导入」页导入或生成一声锣');
  const chartWrap = el('div', { class: 'chart-wrap' }, [canvas, chartHint]);
  const legend = el('div', { class: 'legend' });
  const chartCard = el('section', { class: 'card', style: 'margin-top:16px' }, [
    el('div', { class: 'card-head' }, [el('h3', { style: 'margin:0' }, '逐时刻分音频率轨迹（对数频率轴）')]),
    chartWrap,
    legend,
  ]);

  /* ---------- 轨道表 ---------- */
  const tableWrap = el('div', { class: 'table-wrap', style: 'margin-top:6px' });
  const tableCard = el('section', { class: 'card', style: 'margin-top:16px' }, [
    el('div', { class: 'card-head' }, [el('h3', { style: 'margin:0' }, '分音轨道与滑音系数（Worker 拟合）')]),
    el('p', { class: 'sub', style: 'margin:0' }, '点击任意行可跳到「滑音拟合」页查看该分音的 f–振幅 关系。'),
  ]);
  tableCard.append(tableWrap);

  page.append(controls, chartCard, tableCard);

  const chart = new TrackChart(canvas);
  let session: LiveSession | null = null;
  let currentTakeId: string | null = null;
  let lastResult: AnalysisResult | null = null;

  /* ---------- Take 下拉同步 ---------- */
  function syncTakeOptions(): Take | null {
    const s = store.get();
    const prev = takeSelect.value;
    clear(takeSelect);
    if (s.takes.length === 0) {
      takeSelect.append(el('option', { value: '' }, '（暂无录音）'));
      currentTakeId = null;
      return null;
    }
    for (const t of s.takes) {
      takeSelect.append(el('option', { value: t.id }, `${t.name}（${t.duration.toFixed(1)}s）`));
    }
    const want = s.selectedTakeId && s.takes.some((t) => t.id === s.selectedTakeId) ? s.selectedTakeId : s.takes[0].id;
    takeSelect.value = s.takes.some((t) => t.id === prev) ? prev : want;
    const take = s.takes.find((t) => t.id === takeSelect.value) ?? null;
    if (take && take.id !== currentTakeId) {
      currentTakeId = take.id;
      chart.setDuration(take.duration);
      chart.resetLive();
      const res = s.analyses[take.id] ?? null;
      lastResult = res;
      chart.setOffline(res?.tracks ?? null);
      chartHint.style.display = 'none';
      renderLegend(res);
      renderTable(res);
    }
    return take;
  }

  function renderLegend(res: AnalysisResult | null): void {
    clear(legend);
    const tracks = res?.tracks ?? [];
    if (tracks.length === 0) {
      legend.append(el('span', { class: 'muted' }, '实时轨道颜色按分音编号分配；完成 Worker 分析后显示图例。'));
      return;
    }
    for (const t of tracks) {
      const fit = res?.fits.find((f) => f.trackId === t.id);
      legend.append(el('span', { class: 'legend-item' }, [
        el('span', { class: 'legend-swatch', style: `background:${trackColor(t.id)}` }),
        `#${t.id} ${t.seedF.toFixed(0)}Hz${fit ? ` · g=${fit.glide >= 0 ? '+' : ''}${fit.glide.toFixed(4)}` : ''}`,
      ]));
    }
  }

  function renderTable(res: AnalysisResult | null): void {
    clear(tableWrap);
    if (!res) {
      tableWrap.append(el('div', { class: 'empty-state' }, [
        el('p', {}, '尚未运行 Worker 高精度分析。点击上方「Worker 高精度分析」，或在导入页点「分析」。'),
      ]));
      return;
    }
    const rows = res.tracks.map((t) => {
      const fit = res.fits.find((f) => f.trackId === t.id) ?? null;
      const dir = fit ? directionLabel(fit.direction) : null;
      const tr = el('tr', {
        onclick: () => {
          store.selectPartial(t.id);
          store.setPage('fit');
        },
      }, [
        el('td', { style: `color:${trackColor(t.id)};font-weight:700` }, `#${t.id}`),
        el('td', { class: 'num' }, t.seedF.toFixed(2)),
        el('td', { class: 'num' }, String(t.points.length)),
        el('td', { class: 'num' }, fit ? fit.f0.toFixed(2) : '—'),
        el('td', { class: 'num' }, fit ? `${fit.glide >= 0 ? '+' : ''}${fit.glide.toFixed(4)}` : '—'),
        el('td', {}, dir ? el('span', { class: `dir-pill ${dir.cls}`, style: 'font-size:11.5px;padding:2px 9px' }, `${dir.arrow} ${dir.text}`) : '—'),
        el('td', { class: 'num' }, fit ? `${fit.residualCentsRms.toFixed(1)}¢` : '—'),
        el('td', { class: 'num' }, fit ? fit.nUsed : '—'),
      ]);
      if (store.get().selectedPartialTrackId === t.id) tr.classList.add('selected');
      return tr;
    });
    const table = el('table', { class: 'data' }, [
      el('thead', {}, el('tr', {}, [
        el('th', {}, '轨道'), el('th', { class: 'num' }, '种子频率 Hz'), el('th', { class: 'num' }, '帧数'),
        el('th', { class: 'num' }, '本来音高 f₀'), el('th', { class: 'num' }, '滑音系数 g'),
        el('th', {}, '方向'), el('th', { class: 'num' }, '残差'), el('th', { class: 'num' }, '拟合点'),
      ])),
      el('tbody', {}, rows),
    ]);
    tableWrap.append(table);
  }

  /* ---------- Worker 分析按钮 ---------- */
  analyzeBtn.addEventListener('click', async () => {
    const take = syncTakeOptions();
    if (!take) { store.toast('error', '请先导入或生成录音'); return; }
    analyzeBtn.disabled = true;
    analyzeBtn.textContent = '分析中…';
    store.setAnalyzing(take.id, true);
    try {
      const result = await analyzerClient.analyze(take.samples, take.sr, {
        takeId: take.id, velocityLabel: take.velocity,
      });
      store.setAnalysis(take.id, result);
      store.toast('success', `Worker 分析完成：${result.fits.length} 个分音，${result.totalMs.toFixed(0)}ms`);
    } catch (err) {
      store.setAnalyzing(take.id, false);
      store.toast('error', `分析失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      analyzeBtn.disabled = false;
      analyzeBtn.textContent = '⚙ Worker 高精度分析';
    }
  });

  offlineToggle.addEventListener('change', () => chart.setShowOffline(offlineToggle.checked));
  takeSelect.addEventListener('change', () => {
    currentTakeId = null;
    syncTakeOptions();
  });

  /* ---------- Worklet 实时播放 ---------- */
  function stopLive(): void {
    if (session) {
      try { session.source.onended = null; session.source.stop(); } catch { /* noop */ }
      try { session.source.disconnect(); } catch { /* noop */ }
      try { session.worklet.disconnect(); } catch { /* noop */ }
      try { session.muteGain.disconnect(); } catch { /* noop */ }
      try { session.monitorGain.disconnect(); } catch { /* noop */ }
      session = null;
    }
    liveBtn.textContent = '▶ 播放并启动 Worklet 实时追踪';
    liveBtn.classList.remove('btn-red');
    store.setLiveTracking(false);
    liveStatus.textContent = 'Worklet 已停止';
  }

  liveBtn.addEventListener('click', async () => {
    if (session) { stopLive(); return; }
    const take = currentTake();
    if (!take) { store.toast('error', '请先导入或生成录音'); return; }
    try {
      liveBtn.disabled = true;
      liveStatus.textContent = '正在加载 AudioWorklet…';
      const ctx = await ensureTrackerWorklet();
      const buffer = toAudioBuffer(take.samples, take.sr);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const monitorGain = ctx.createGain();
      monitorGain.gain.value = 0.9;
      source.connect(monitorGain).connect(ctx.destination);

      const worklet = new AudioWorkletNode(ctx, 'gong-tracker', { numberOfInputs: 1, numberOfOutputs: 1 });
      const muteGain = ctx.createGain();
      muteGain.gain.value = 0; // Worklet 通路静音，避免重复/延迟声音
      source.connect(worklet);
      worklet.connect(muteGain).connect(ctx.destination);

      let frameCount = 0;
      worklet.port.onmessage = (e: MessageEvent) => {
        const msg = e.data as { type?: string; t?: number; tracks?: Array<{ id: number; f: number; a: number }>; residualRatio?: number };
        if (msg.type === 'frame' && msg.tracks) {
          chart.appendLive({ t: msg.t ?? 0, tracks: msg.tracks });
          frameCount++;
          if (frameCount % 10 === 0) {
            liveStatus.textContent = `实时追踪中 t=${(msg.t ?? 0).toFixed(2)}s · ${msg.tracks.length} 条轨道 · 残差 ${((msg.residualRatio ?? 0) * 100).toFixed(0)}%`;
          }
        }
      };
      source.onended = () => { if (session) stopLive(); };
      session = { source, worklet, muteGain, monitorGain };
      chart.resetLive();
      source.start();
      liveBtn.textContent = '■ 停止播放';
      liveBtn.classList.add('btn-red');
      store.setLiveTracking(true);
      liveStatus.textContent = 'Worklet 实时追踪运行中…';
    } catch (err) {
      liveBtn.disabled = false;
      store.toast('error', `AudioWorklet 启动失败（需通过 http 服务访问，不能直接 file:// 打开）：${err instanceof Error ? err.message : String(err)}`);
      liveStatus.textContent = 'Worklet 启动失败';
    } finally {
      liveBtn.disabled = false;
    }
  });

  /* ---------- Store 订阅（素材/分析更新） ---------- */
  const unsub = store.subscribe(() => {
    const s = store.get();
    // 录音列表变化时重建下拉；分析结果到达时刷新叠加层与表格
    if (s.takes.length !== takeSelect.options.length || (currentTakeId && !s.takes.some((t) => t.id === currentTakeId))) {
      syncTakeOptions();
      return;
    }
    const take = s.takes.find((t) => t.id === takeSelect.value);
    if (take && s.analyses[take.id] !== lastResult) {
      lastResult = s.analyses[take.id] ?? null;
      chart.setOffline(lastResult?.tracks ?? null);
      renderLegend(lastResult);
      renderTable(lastResult);
    }
  });

  syncTakeOptions();

  return () => {
    unsub();
    stopLive();
    chart.destroy();
    page.remove();
  };
}

// 供其它模块需要时引用 AudioContext（保持模块被打包）
void getAudioContext;
