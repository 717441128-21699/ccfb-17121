/**
 * 页面一：录音导入。
 * 支持音频文件选择/拖拽、麦克风录制、内置合成测试锣声（带真值语料）、
 * 同一面锣的轻/重力度配对；录音进入全局 Store，分析由 Web Worker 调度。
 */
import { el, clear } from './dom.js';
import { store, makeTakeId, measureLevels, type Take } from '../app/store.js';
import { analyzerClient } from '../app/analyzerClient.js';
import { decodeAudioFile, startMicRecording, playSamples, type MicRecorder, type PlaybackHandle } from '../audio/audioUtils.js';
import { drawWaveform } from './charts.js';
import { buildCorpus, makeVelocityPair, renderGong, type CorpusCase } from '../dsp/gongSynth.js';

const playHandles = new Map<string, PlaybackHandle>();
let micRecorder: MicRecorder | null = null;
let micTimer = 0;
let micStartedAt = 0;

const DEMO_IDS: Array<{ id: string; label: string; hint: string }> = [
  { id: 'huyin-glide-mid', label: '虎音锣 · 下滑', hint: 'g=+0.016 标准件' },
  { id: 'huyin-glide-strong', label: '虎音锣 · 强滑', hint: 'g=+0.030 大滑幅' },
  { id: 'feng-glide-mid', label: '奉锣 · 上翘', hint: 'g=-0.018' },
  { id: 'feng-glide-weak', label: '奉锣 · 弱翘', hint: 'g=-0.009 快衰减' },
  { id: 'close-beat-opposite-glide', label: '近拍难例', hint: '3.5Hz 反向拍打' },
  { id: 'tail-stress', label: '长尾噪声', hint: '7s 弱尾压力' },
];

function corpusById(id: string): CorpusCase | undefined {
  return buildCorpus().find((c) => c.id === id);
}

function takeFromRendered(c: CorpusCase, overrides: Partial<Take> = {}): Take {
  const rendered = renderGong(c.spec);
  const levels = measureLevels(rendered.samples);
  return {
    id: makeTakeId(),
    name: c.description.split('，')[0] || c.id,
    source: 'synth',
    samples: rendered.samples,
    sr: rendered.sr,
    duration: rendered.samples.length / rendered.sr,
    peak: levels.peak,
    rms: levels.rms,
    velocity: '中敲',
    fuse: false,
    createdAt: Date.now(),
    kind: c.id,
    ...overrides,
  };
}

async function ingestFile(file: File): Promise<void> {
  try {
    const buf = await file.arrayBuffer();
    const { samples, sr } = await decodeAudioFile(buf);
    const levels = measureLevels(samples);
    const take: Take = {
      id: makeTakeId(),
      name: file.name.replace(/\.[^.]+$/, ''),
      source: 'file',
      samples,
      sr,
      duration: samples.length / sr,
      peak: levels.peak,
      rms: levels.rms,
      velocity: '未知',
      fuse: false,
      createdAt: Date.now(),
    };
    store.addTake(take);
    store.toast('success', `已导入「${take.name}」（${take.duration.toFixed(1)}s，${sr}Hz）`);
  } catch (err) {
    store.toast('error', `音频解码失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

export function mountImportPage(root: HTMLElement): () => void {
  const page = el('div', { class: 'page' });
  root.append(page);

  /* ---------------- 顶部两卡片 ---------------- */
  const dropzone = el('div', { class: 'dropzone' }, [
    el('div', { class: 'dz-icon', html: '🎵' }),
    el('h3', {}, '把锣声录音拖到这里，或点击选择文件'),
    el('p', {}, '支持 WAV / MP3 / M4A / OGG 等浏览器可解码格式；建议单声、敲击瞬间完整入录'),
  ]);
  const fileInput = el('input', { type: 'file', accept: 'audio/*', multiple: true, style: 'display:none' }) as HTMLInputElement;
  dropzone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const files = Array.from(fileInput.files ?? []);
    for (const f of files) void ingestFile(f);
    fileInput.value = '';
  });
  for (const ev of ['dragover', 'dragenter']) {
    dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add('drag'); });
  }
  for (const ev of ['dragleave', 'drop']) {
    dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove('drag'); });
  }
  dropzone.addEventListener('drop', (e: DragEvent) => {
    const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith('audio') || /\.(wav|mp3|m4a|ogg|flac|aac)$/i.test(f.name));
    for (const f of files) void ingestFile(f);
  });

  const micBtn = el('button', { class: 'btn btn-red', type: 'button' }, '● 开始麦克风录制') as HTMLButtonElement;
  const micState = el('span', { class: 'muted', style: 'font-size:12.5px' }, '未录音');
  micBtn.addEventListener('click', async () => {
    if (!micRecorder) {
      try {
        micRecorder = await startMicRecording((lvl) => {
          micState.textContent = `录音中… 电平 ${(lvl * 100).toFixed(0)}%`;
        });
        micStartedAt = Date.now();
        micBtn.textContent = '■ 停止并导入';
        micBtn.classList.add('recording');
        micTimer = window.setInterval(() => {
          const s = ((Date.now() - micStartedAt) / 1000).toFixed(0);
          micState.textContent = `录音中 ${s}s`;
        }, 500);
        store.toast('info', '麦克风已开始录制：敲一声锣，录完点停止');
      } catch (err) {
        micRecorder = null;
        store.toast('error', `无法访问麦克风：${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      const rec = micRecorder;
      micRecorder = null;
      window.clearInterval(micTimer);
      micBtn.textContent = '● 开始麦克风录制';
      micBtn.classList.remove('recording');
      micState.textContent = '解码中…';
      try {
        const recorded = await rec.stop();
        const levels = measureLevels(recorded.samples);
        const take: Take = {
          id: makeTakeId(),
          name: `麦克风录音 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
          source: 'mic',
          samples: recorded.samples,
          sr: recorded.sr,
          duration: recorded.samples.length / recorded.sr,
          peak: levels.peak,
          rms: levels.rms,
          velocity: '未知',
          fuse: false,
          createdAt: Date.now(),
        };
        store.addTake(take);
        micState.textContent = `已导入 ${take.duration.toFixed(1)}s`;
        store.toast('success', '麦克风录音已导入');
      } catch (err) {
        micState.textContent = '录音解码失败';
        store.toast('error', `录音处理失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });

  const importCard = el('section', { class: 'card' }, [
    el('h2', {}, '① 录音导入'),
    el('p', { class: 'sub' }, '导入剧团实录、手机录音，或直接用内置合成锣声体验全流程。所有分析在本机完成，音频不上传。'),
    dropzone,
    fileInput,
    el('div', { class: 'flex', style: 'margin-top:14px' }, [micBtn, micState]),
  ]);

  const demoButtons = DEMO_IDS.map((d) =>
    el('button', {
      class: 'demo-btn', type: 'button',
      onclick: () => {
        const c = corpusById(d.id);
        if (!c) return;
        const take = takeFromRendered(c, { name: d.label, fuse: d.id.includes('velocity') });
        store.addTake(take);
        store.toast('success', `已生成测试锣声：${d.label}（含逐时刻真值，可在验收报告中核对）`);
      },
    }, [el('b', {}, d.label), el('span', {}, d.hint)]),
  );
  const pairBtn = el('button', {
    class: 'demo-btn', type: 'button',
    onclick: () => {
      const base = corpusById('velocity-pair-base');
      if (!base) return;
      const pair = makeVelocityPair(base);
      const lightLevels = measureLevels(pair.light.samples);
      const heavyLevels = measureLevels(pair.heavy.samples);
      const mk = (rendered: typeof pair.light, label: string, velocity: Take['velocity'], levels: { peak: number; rms: number }) => ({
        id: makeTakeId(),
        name: `虎音配对·${label}`,
        source: 'synth' as const,
        samples: rendered.samples,
        sr: rendered.sr,
        duration: rendered.samples.length / rendered.sr,
        peak: levels.peak,
        rms: levels.rms,
        velocity,
        fuse: true,
        createdAt: Date.now(),
        kind: 'velocity-pair',
      });
      store.addTake(mk(pair.light, '轻敲 0.32', '轻敲', lightLevels));
      store.addTake(mk(pair.heavy, '重敲 1.70', '重敲', heavyLevels));
      store.toast('success', '已生成同一面锣的轻/重两次录音：系数真值相同、电平不同，可在建议页做力度互证');
    },
  }, [el('b', {}, '⚖ 轻/重力度配对'), el('span', {}, '同一面锣两次敲击，验证系数一致性')]);

  const demoCard = el('section', { class: 'card' }, [
    el('h2', {}, '内置合成测试锣声'),
    el('p', { class: 'sub' }, '按题目要求自造：滑音方向、强弱、衰减快慢、敲击力度、近拍拍打、长尾噪声均可换；每一声都带逐时刻真值频率（见 npm run verify 报告）。'),
    el('div', { class: 'demo-grid' }, [...demoButtons, pairBtn]),
  ]);

  const topGrid = el('div', { class: 'grid grid-main-side' }, [importCard, demoCard]);

  /* ---------------- 录音列表 ---------------- */
  const listCard = el('section', { class: 'card', style: 'margin-top:16px' });
  const listHead = el('div', { class: 'card-head' }, [
    el('h2', {}, '录音素材'),
    el('span', { class: 'muted', id: 'take-count', style: 'font-size:13px' }, ''),
    el('span', { class: 'spacer' }),
  ]);
  const analyzeAllBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '⚙ 分析全部（Worker）') as HTMLButtonElement;
  const listBody = el('div', { class: 'take-list' });
  listCard.append(listHead, el('div', { class: 'flex', style: 'margin-bottom:6px' }, [analyzeAllBtn]), listBody);

  page.append(topGrid, listCard);
  root.append(page);

  /* ---------------- 列表渲染与事件 ---------------- */
  const statusText = (take: Take): { text: string; cls: string } => {
    const s = store.get();
    if (s.analyzingIds[take.id]) return { text: '分析中…', cls: 'running' };
    const a = s.analyses[take.id];
    if (a) return { text: `✓ ${a.fits.length} 分音 · ${a.totalMs.toFixed(0)}ms`, cls: 'done' };
    return { text: '未分析', cls: '' };
  };

  async function analyzeTake(take: Take): Promise<void> {
    const s = store.get();
    if (s.analyses[take.id]) {
      store.selectTake(take.id);
      store.setPage('fit');
      return;
    }
    store.setAnalyzing(take.id, true);
    try {
      const result = await analyzerClient.analyze(take.samples, take.sr, {
        takeId: take.id,
        velocityLabel: take.velocity,
      });
      store.setAnalysis(take.id, result);
      store.toast('success', `「${take.name}」分析完成：${result.fits.length} 个分音，耗时 ${result.totalMs.toFixed(0)}ms`);
    } catch (err) {
      store.setAnalyzing(take.id, false);
      store.toast('error', `分析失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function renderList(): void {
    const s = store.get();
    (listHead.querySelector('#take-count') as HTMLElement).textContent = `共 ${s.takes.length} 条`;
    clear(listBody);
    analyzeAllBtn.disabled = s.takes.length === 0 || Object.values(s.analyzingIds).some(Boolean);

    if (s.takes.length === 0) {
      listBody.append(el('div', { class: 'empty-state' }, [
        el('div', { class: 'big', html: '🥁' }),
        el('h3', {}, '还没有录音'),
        el('p', {}, '导入一个锣声音频，或点击右侧内置测试锣声快速开始'),
      ]));
      return;
    }

    for (const take of s.takes) {
      const st = statusText(take);
      const waveCanvas = el('canvas', { class: 'take-wave' }) as HTMLCanvasElement;
      const srcTag = el('span', { class: `src-tag ${take.source}` },
        take.source === 'file' ? '文件' : take.source === 'mic' ? '麦克风' : '合成');
      const velSelect = el('select', {}, [
        ['轻敲', '轻敲'], ['中敲', '中敲'], ['重敲', '重敲'], ['未知', '力度未知'],
      ].map(([v, label]) => el('option', { value: v, ...(take.velocity === v ? { selected: true } : {}) }, label))) as HTMLSelectElement;
      velSelect.addEventListener('change', () => store.updateTake(take.id, { velocity: velSelect.value as Take['velocity'] }));

      const fuseCheck = el('input', { type: 'checkbox' }) as HTMLInputElement;
      fuseCheck.checked = take.fuse;
      fuseCheck.addEventListener('change', () => store.updateTake(take.id, { fuse: fuseCheck.checked }));

      const playBtn = el('button', { class: 'btn btn-sm', type: 'button', title: '试听' }, '▶ 试听') as HTMLButtonElement;
      playBtn.addEventListener('click', () => {
        const existing = playHandles.get(take.id);
        if (existing) { existing.stop(); playHandles.delete(take.id); playBtn.textContent = '▶ 试听'; return; }
        const h = playSamples(take.samples, take.sr, {
          onEnded: () => { playHandles.delete(take.id); playBtn.textContent = '▶ 试听'; },
        });
        playHandles.set(take.id, h);
        playBtn.textContent = '■ 停止';
      });

      const analyzeBtn = el('button', {
        class: 'btn btn-primary btn-sm', type: 'button',
        disabled: !!s.analyzingIds[take.id],
        onclick: () => void analyzeTake(take),
      }, s.analyses[take.id] ? '查看拟合 →' : '分析') as HTMLButtonElement;

      const delBtn = el('button', {
        class: 'btn btn-sm btn-ghost', type: 'button', title: '删除',
        onclick: () => {
          playHandles.get(take.id)?.stop();
          playHandles.delete(take.id);
          store.removeTake(take.id);
        },
      }, '删除');

      const status = el('span', { class: `take-status ${st.cls}` }, st.text);

      const card = el('div', { class: 'take-card' }, [
        waveCanvas,
        el('div', { class: 'take-meta' }, [
          el('div', { class: 'take-name' }, [take.name, srcTag]),
          el('div', { class: 'take-sub' }, [
            el('span', {}, `时长 ${take.duration.toFixed(2)}s`),
            el('span', {}, `${take.sr}Hz`),
            el('span', {}, `峰值 ${take.peak.toFixed(2)}`),
            el('span', {}, `RMS ${take.rms.toFixed(3)}`),
          ]),
        ]),
        el('div', { class: 'take-actions' }, [
          el('label', { class: 'checkline', title: '参与锤锣建议页的多力度互证' }, [fuseCheck, '互证']),
          velSelect,
          playBtn,
          analyzeBtn,
          status,
          delBtn,
        ]),
      ]);
      listBody.append(card);
      drawWaveform(waveCanvas, take.samples);
    }
  }

  analyzeAllBtn.addEventListener('click', async () => {
    const takes = store.get().takes.filter((t) => !store.get().analyses[t.id]);
    for (const take of takes) {
      // 串行分析，避免多个 Worker 并发抢占；单个 <1s
      // eslint-disable-next-line no-await-in-loop
      await analyzeTake(take);
    }
    store.toast('success', '全部录音分析完成，可前往「滑音拟合」或「锤锣建议」页');
  });

  const unsub = store.subscribe(() => renderList());
  renderList();

  return () => {
    unsub();
    window.clearInterval(micTimer);
    micRecorder?.stop().catch(() => undefined);
    for (const h of playHandles.values()) h.stop();
    playHandles.clear();
    page.remove();
  };
}
