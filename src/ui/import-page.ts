import { store } from '../store';
import { runAnalysis, runSynthesis } from '../worker-client';
import { BREED_LIST } from '../lib/breeds';
import type { AnnotationFile, BreedId, LightingScheme } from '../types';

const LIGHTING_LABELS: Record<LightingScheme, string> = {
  'day-window-night-lamp': '白天开窗 · 夜里开灯(22:00 关灯)',
  'day-window-night-dark': '白天开窗 · 夜里全黑',
  'all-day-lamp': '全天灯光(无自然光变化)',
};

export function renderImportPage(root: HTMLElement): void {
  root.innerHTML = `
    <div class="panel">
      <h2>① 导入蚕房长时录像</h2>
      <p class="hint">支持 H.264/AVC 编码的 MP4。导入后由 Web Worker 解码并逐帧分析活动量、桑叶覆盖与亮度色调,全程在本机浏览器完成,不上传任何数据。</p>
      <div class="drop-zone" id="drop">
        <div style="font-size:16px;color:var(--ink);margin-bottom:6px">把录像拖到这里,或点击选择文件</div>
        <div>建议 1080p、分钟级抽帧的长时 MP4</div>
        <input type="file" id="file" accept="video/mp4" style="display:none" />
      </div>
      <div id="file-meta" style="margin-top:12px;color:var(--muted)"></div>
      <div class="row" style="margin-top:14px">
        <button class="primary" id="analyze" disabled>开始逐帧分析</button>
        <span id="analyze-hint" class="hint" style="margin:0"></span>
      </div>
      <div id="progress" style="margin-top:14px;display:none">
        <div class="progress-track"><div style="width:0%"></div></div>
        <div id="progress-text" class="hint" style="margin-top:6px"></div>
      </div>
      <div id="error" class="error-box" style="display:none;margin-top:14px"></div>
    </div>

    <div class="panel">
      <h2>没有现成录像?合成带标注的蚕房数据集</h2>
      <p class="hint">按 3 个蚕品种 × 3 种光照安排,由场景绘制器 + WebCodecs 合成 40 天 1080p 录像,同时下载逐帧标注 JSON(含天数、龄期、喂叶、蜕皮、光照真值)。快速预览版每分钟抽稀,用于验证整条流水线。</p>
      <div class="row">
        <div class="field"><label>蚕品种</label>
          <select id="breed">${BREED_LIST.map((b) => `<option value="${b.id}">${b.name}</option>`).join('')}</select>
        </div>
        <div class="field"><label>光照安排</label>
          <select id="lighting">
            ${Object.entries(LIGHTING_LABELS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
          </select>
        </div>
        <div class="field"><label>规模</label>
          <select id="scale">
            <option value="demo">快速预览(5761 帧,约 1 分钟生成)</option>
            <option value="full">完整 40 天(57601 帧,分钟级)</option>
          </select>
        </div>
      </div>
      <div class="row" style="margin-top:14px">
        <button class="primary" id="synth">合成录像与标注</button>
        <span id="synth-hint" class="hint" style="margin:0"></span>
      </div>
      <div class="synth-grid" style="margin-top:16px">
        ${BREED_LIST.map(
          (b) => `
        <div class="synth-card">
          <h3>${b.name}</h3>
          <p>发育系数 ${b.instarScale} · 成熟体长 ${b.bodyLength}px · 环纹 ${b.ringCount} 道</p>
        </div>`,
        ).join('')}
      </div>
    </div>`;

  const drop = root.querySelector('#drop') as HTMLDivElement;
  const fileInput = root.querySelector('#file') as HTMLInputElement;
  const analyzeBtn = root.querySelector('#analyze') as HTMLButtonElement;
  const meta = root.querySelector('#file-meta') as HTMLDivElement;
  const progress = root.querySelector('#progress') as HTMLDivElement;
  const progressBar = progress.querySelector('div') as HTMLDivElement;
  const progressText = root.querySelector('#progress-text') as HTMLDivElement;
  const errorBox = root.querySelector('#error') as HTMLDivElement;
  const hint = root.querySelector('#analyze-hint') as HTMLSpanElement;

  const showError = (msg: string) => {
    errorBox.style.display = 'block';
    errorBox.textContent = msg;
  };

  drop.addEventListener('click', () => fileInput.click());
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('drag');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('drag');
    const f = e.dataTransfer?.files[0];
    if (f) handleFile(f);
  });
  fileInput.addEventListener('change', () => {
    const f = fileInput.files?.[0];
    if (f) handleFile(f);
  });

  const handleFile = (f: File) => {
    errorBox.style.display = 'none';
    store.setVideo(f, null);
    meta.textContent = `已选择:${f.name} · ${(f.size / 1024 / 1024).toFixed(1)} MB`;
    analyzeBtn.disabled = false;
    hint.textContent = '点击分析,Worker 将解码全部帧并计算活动量曲线';
  };

  analyzeBtn.addEventListener('click', async () => {
    const f = store.get().videoFile;
    if (!f) return;
    analyzeBtn.disabled = true;
    progress.style.display = 'block';
    store.set({ busy: true, busyStage: '分析中' });
    try {
      const result = await runAnalysis({ type: 'analyze', file: f }, (p) => {
        const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
        progressBar.style.width = `${pct}%`;
        progressText.textContent = `${p.stage}:${p.done}/${p.total} 帧(${pct}%)`;
      });
      store.setAnalysis(
        {
          activity: result.activity,
          feedingDelta: result.feedingDelta,
          leafCoverage: result.leafCoverage,
          bodyCoverage: result.bodyCoverage,
          meanLuma: result.meanLuma,
          warmShift: result.warmShift,
          meanR: result.meanR,
          meanG: result.meanG,
          meanB: result.meanB,
        },
        {
          width: result.width,
          height: result.height,
          frameCount: result.frameCount,
          fps: result.fps,
          durationSec: result.durationSec,
        },
      );
      store.set({ page: 'curve', busy: false });
    } catch (e) {
      showError((e as Error).message);
      analyzeBtn.disabled = false;
      store.set({ busy: false });
    }
  });

  // ---- 合成 ----
  const synthBtn = root.querySelector('#synth') as HTMLButtonElement;
  const synthHint = root.querySelector('#synth-hint') as HTMLSpanElement;
  synthBtn.addEventListener('click', async () => {
    const breed = (root.querySelector('#breed') as HTMLSelectElement).value as BreedId;
    const lighting = (root.querySelector('#lighting') as HTMLSelectElement).value as LightingScheme;
    const scale = (root.querySelector('#scale') as HTMLSelectElement).value;
    const full = scale === 'full';
    synthBtn.disabled = true;
    progress.style.display = 'block';
    store.set({ busy: true });
    try {
      const res = await runSynthesis(
        {
          type: 'synthesize',
          breed,
          lighting,
          width: 1920,
          height: 1080,
          fps: 1,
          // demo 每 10 模拟分钟抽一帧:既控制规模(5761 帧),又保留帧间活动差异供指标检测
          frameStride: full ? 1 : 10,
          bitrateBps: full ? 8_000_000 : 6_000_000,
          seedBase: breed.length * 1009 + lighting.length * 917 + (full ? 1 : 2),
        },
        (p) => {
          const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
          progressBar.style.width = `${pct}%`;
          progressText.textContent = `${p.stage}:${p.done}/${p.total}(${pct}%)`;
        },
      );
      const annotation = JSON.parse(res.annotationJson) as AnnotationFile;
      const videoFile = new File([res.video], `silkworm-${breed}-${lighting}-${scale}.mp4`, {
        type: 'video/mp4',
      });
      store.setVideo(videoFile, annotation);
      // 标注 JSON 同时下载,便于离线核对
      const jsonBlob = new Blob([res.annotationJson], { type: 'application/json' });
      const url = URL.createObjectURL(jsonBlob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `annotation-${breed}-${lighting}.json`;
      a.click();
      URL.revokeObjectURL(url);

      meta.textContent = `合成完成:${videoFile.name} · ${(videoFile.size / 1024 / 1024).toFixed(1)} MB · ${res.frameCount} 帧,标注 JSON 已下载`;
      analyzeBtn.disabled = false;
      synthHint.textContent = '可直接点击「开始逐帧分析」走完整流水线';
      hint.textContent = '';
      store.set({ busy: false });
    } catch (e) {
      showError((e as Error).message);
      synthBtn.disabled = false;
      store.set({ busy: false });
    }
  });
}
