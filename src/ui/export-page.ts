import { store } from '../store';
import { runRender } from '../worker-client';
import { subtitlesForPlan } from '../lib/subtitles';
import { buildExportReport, evaluateAcceptance, BITRATE_LIMIT_BPS } from '../lib/validation';
import { BREEDS } from '../lib/breeds';

export function renderExportPage(root: HTMLElement): void {
  const s = store.get();
  if (!s.plan || !s.correction || !s.videoFile) {
    root.innerHTML = `<div class="panel"><h2>成片导出</h2><p class="hint">请先完成录像分析与抽帧规划。</p></div>`;
    return;
  }

  root.innerHTML = `
    <div class="panel">
      <h2>④ 成片导出</h2>
      <p class="hint">渲染 Worker 按抽帧表解码源帧,做亮度色调归一与开关灯淡化,叠加「第几天 · 龄期」角标,再由 WebCodecs H.264 封装成可直接播放的 MP4。</p>
      <div class="row">
        <div class="field"><label>码率上限</label>
          <select id="bitrate">
            <option value="7500000" selected>7.5 Mbps(8 Mbps 红线内,留封装余量)</option>
            <option value="6000000">6 Mbps(更省空间)</option>
            <option value="8000000">8 Mbps 顶格</option>
          </select>
        </div>
        <label class="hint" style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="color" ${s.colorEnabled ? 'checked' : ''}/> 亮度色调平滑归一</label>
        <label class="hint" style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="subtitle" ${s.subtitleEnabled ? 'checked' : ''}/> 叠加天数龄期字幕</label>
        <button class="primary" id="render">开始渲染导出</button>
      </div>
      <div id="progress" style="margin-top:16px;display:none">
        <div class="progress-track"><div style="width:0%"></div></div>
        <div id="progress-text" class="hint" style="margin-top:6px"></div>
      </div>
      <div id="error" class="error-box" style="display:none;margin-top:14px"></div>
    </div>

    <div class="panel" id="result-panel" style="display:none">
      <h2>成片与验收指标</h2>
      <video class="preview" id="preview" controls></video>
      <div class="row" style="margin-top:12px">
        <a class="primary" id="download" style="text-decoration:none;padding:10px 22px;border-radius:8px">下载 MP4</a>
      </div>
      <div class="metric-grid" style="margin-top:16px" id="metrics"></div>
      <table class="checks" style="margin-top:16px">
        <thead><tr><th>验收项</th><th>结果</th><th>实测</th></tr></thead>
        <tbody id="checks-body"></tbody>
      </table>
    </div>`;

  const progress = root.querySelector('#progress') as HTMLDivElement;
  const bar = progress.querySelector('div') as HTMLDivElement;
  const progressText = root.querySelector('#progress-text') as HTMLDivElement;
  const errorBox = root.querySelector('#error') as HTMLDivElement;

  root.querySelector('#render')!.addEventListener('click', async () => {
    const st = store.get();
    if (!st.plan || !st.correction || !st.videoFile) return;
    const bitrateBps = Number((root.querySelector('#bitrate') as HTMLSelectElement).value);
    const colorEnabled = (root.querySelector('#color') as HTMLInputElement).checked;
    const subtitleEnabled = (root.querySelector('#subtitle') as HTMLInputElement).checked;
    store.set({ bitrateBps, colorEnabled, subtitleEnabled, busy: true });
    progress.style.display = 'block';
    errorBox.style.display = 'none';

    const breed = st.breed ? BREEDS[st.breed] : null;
    const subtitles = breed
      ? subtitlesForPlan(st.plan, breed, st.annotation).map((x) => x.text)
      : st.plan.sourceFrames.map((f) => `第 ${Math.floor(f / 1440) + 1} 天`);

    const started = performance.now();
    try {
      const result = await runRender(
        {
          type: 'render',
          file: st.videoFile,
          sourceFrames: Int32Array.from(st.plan.sourceFrames),
          brightness: Float32Array.from(st.correction.brightness),
          warm: Float32Array.from(st.correction.warm),
          crossfade: Float32Array.from(st.correction.crossfade),
          subtitles: subtitleEnabled ? subtitles : st.plan.sourceFrames.map(() => ''),
          width: st.width,
          height: st.height,
          outputFps: st.outputFps,
          bitrateBps,
          colorEnabled,
          subtitleEnabled,
        },
        (p) => {
          const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
          bar.style.width = `${pct}%`;
          progressText.textContent = `${p.stage}:${p.done}/${p.total} 输出帧(${pct}%)`;
        },
      );
      const wallMs = performance.now() - started;
      const url = URL.createObjectURL(result.video);
      if (st.outputUrl) URL.revokeObjectURL(st.outputUrl);
      store.set({ outputBlob: result.video, outputUrl: url, busy: false });

      const report = buildExportReport({
        plan: st.plan,
        scored: st.scored,
        subtitles: subtitlesForPlan(st.plan, breed ?? BREEDS.haoyue, st.annotation),
        annotation: st.annotation,
        width: st.width,
        height: st.height,
        outputBytes: result.outputBytes,
        renderWallTimeMs: wallMs,
        bitrateLimitBps: BITRATE_LIMIT_BPS,
      });
      const acceptance = evaluateAcceptance(report);
      const panel = root.querySelector('#result-panel') as HTMLDivElement;
      panel.style.display = 'block';
      const video = root.querySelector('#preview') as HTMLVideoElement;
      video.src = url;
      const dl = root.querySelector('#download') as HTMLAnchorElement;
      dl.href = url;
      dl.download = `春蚕延时成片-${Math.round(report.achievedDurationSec)}s.mp4`;

      (root.querySelector('#metrics') as HTMLDivElement).innerHTML = `
        <div class="metric-card"><div class="v">${report.achievedDurationSec.toFixed(1)}s</div><div class="k">成片时长(目标 ${report.targetDurationSec}s)</div></div>
        <div class="metric-card"><div class="v">${(report.bitrateBps / 1e6).toFixed(2)} M</div><div class="k">实际码率 / 上限 8M</div></div>
        <div class="metric-card"><div class="v">${report.maxAdjacentSpeedRatio.toFixed(2)}</div><div class="k">最大相邻倍速比</div></div>
        <div class="metric-card"><div class="v">${(report.sleepNightSourceRatio * 100).toFixed(1)}%→${(report.sleepNightOutputRatio * 100).toFixed(1)}%</div><div class="k">静止段占比 源→成片</div></div>
        <div class="metric-card"><div class="v">${report.subtitleMismatches}</div><div class="k">字幕错位帧数</div></div>
        <div class="metric-card"><div class="v">${(report.renderWallTimeMs / 1000).toFixed(1)}s</div><div class="k">渲染耗时(预算 1200s)</div></div>`;
      (root.querySelector('#checks-body') as HTMLTableSectionElement).innerHTML = acceptance.checks
        .map(
          (c) => `<tr><td>${c.name}</td><td><span class="badge ${c.pass ? 'pass' : 'fail'}">${c.pass ? '通过' : '未通过'}</span></td><td>${c.detail}</td></tr>`,
        )
        .join('');
    } catch (e) {
      errorBox.style.display = 'block';
      errorBox.textContent = (e as Error).message;
      store.set({ busy: false });
    }
  });
}
