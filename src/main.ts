/**
 * 锣音工坊 · 应用入口：顶栏 + 四页导航（录音导入 / 分音追踪 / 滑音拟合 / 锤锣建议）。
 * 页面按需挂载，各自订阅 Store；切页时销毁图表/播放/Worklet 会话。
 */
import './styles.css';
import { store } from './app/store.js';
import { el, clear } from './ui/dom.js';
import { mountImportPage } from './ui/importPage.js';
import { mountTrackPage } from './ui/trackPage.js';
import { mountFitPage } from './ui/fitPage.js';
import { mountAdvicePage } from './ui/advicePage.js';
import type { AppState } from './app/store.js';

type PageId = AppState['page'];

const TABS: Array<{ id: PageId; no: string; name: string; desc: string }> = [
  { id: 'import', no: '1', name: '录音导入', desc: '文件 / 麦克风 / 合成锣声' },
  { id: 'track', no: '2', name: '分音追踪', desc: 'AudioWorklet 逐时刻' },
  { id: 'fit', no: '3', name: '滑音拟合', desc: 'Worker  f–振幅关系' },
  { id: 'advice', no: '4', name: '锤锣建议', desc: '锣心 / 锣边工艺判断' },
];

const mountFns: Record<PageId, (root: HTMLElement) => () => void> = {
  import: mountImportPage,
  track: mountTrackPage,
  fit: mountFitPage,
  advice: mountAdvicePage,
};

function gongMark(): SVGSVGElement {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('class', 'brand-gong');
  svg.setAttribute('viewBox', '0 0 48 48');
  svg.innerHTML = `
    <circle cx="24" cy="24" r="21" fill="#c9a24b"/>
    <circle cx="24" cy="24" r="21" fill="none" stroke="#8a6a2c" stroke-width="1.5"/>
    <circle cx="24" cy="24" r="13" fill="none" stroke="#241a0c" stroke-width="1.6" opacity="0.55"/>
    <circle cx="24" cy="24" r="4.5" fill="#241a0c"/>
    <path d="M24 3v6M24 39v6M3 24h6M39 24h6" stroke="#8a6a2c" stroke-width="2" stroke-linecap="round"/>`;
  return svg;
}

function renderToasts(host: HTMLElement, s: AppState): void {
  clear(host);
  for (const t of s.toasts) {
    host.append(el('div', { class: `toast ${t.kind}` }, t.text));
  }
}

function boot(): void {
  const app = document.getElementById('app');
  if (!app) return;

  const brand = el('div', { class: 'brand' }, [
    gongMark(),
    el('div', {}, [
      el('h1', {}, '锣音工坊'),
      el('p', {}, '京剧锣鼓 · 大锣/小锣滑音规律分析与锤锣指导'),
    ]),
  ]);
  const badges = el('div', { class: 'engine-badges' }, [
    el('span', { class: 'badge worklet' }, [el('span', { class: 'dot' }), 'AudioWorklet 实时分音追踪']),
    el('span', { class: 'badge worker' }, [el('span', { class: 'dot' }), 'Web Worker 滑音拟合']),
    el('span', { class: 'badge' }, 'TypeScript · 全本地计算'),
  ]);
  const topbar = el('header', { class: 'topbar' }, [brand, el('span', { class: 'topbar-spacer' }), badges]);

  const nav = el('nav', { class: 'tabs', role: 'tablist' });
  const tabBtns = new Map<PageId, HTMLButtonElement>();
  for (const t of TABS) {
    const btn = el('button', {
      class: 'tab', type: 'button', role: 'tab',
      onclick: () => store.setPage(t.id),
    }, [
      el('span', { class: 'tab-no' }, t.no),
      el('span', {}, [t.name, el('span', { class: 'tab-desc', style: 'margin-left:8px' }, `· ${t.desc}`)]),
    ]) as HTMLButtonElement;
    nav.append(btn);
    tabBtns.set(t.id, btn);
  }

  const pageHost = el('main', { id: 'page-host' });
  const toastHost = el('div', { class: 'toast-stack', 'aria-live': 'polite' });
  const footer = el('footer', { class: 'footer-note' }, [
    el('div', {}, '滑音模型：fⱼ(t) = f₀ⱼ · (1 + gⱼ · xⱼ(t))，x 为归一化振幅；g>0 衰减下滑（虎音锣），g<0 衰减上翘（奉锣）。'),
    el('div', {}, '验收：`npm run verify` 用自造合成锣声（方向/强弱/衰减/力度/近拍/尾巴全覆盖）核对逐时刻真值——f₀ 误差 ≤5 音分、g 误差 ≤10%、方向全对、轻重系数一致、单声分析 <1s。'),
  ]);

  app.append(topbar, nav, pageHost, footer, toastHost);

  let currentPage: PageId | null = null;
  let cleanupPage: (() => void) | null = null;

  const showPage = (page: PageId): void => {
    if (page === currentPage) return;
    // 先置位 currentPage：旧页 cleanup 过程中若触发 store emit（例如
    // Track 页 stopLive → setLiveTracking），主订阅者重入 showPage 时
    // 会因 page === currentPage 直接返回，避免 cleanup 重入递归。
    currentPage = page;
    const cleanup = cleanupPage;
    cleanupPage = null;
    cleanup?.();
    clear(pageHost);
    for (const [id, btn] of tabBtns) {
      btn.classList.toggle('active', id === page);
      btn.setAttribute('aria-selected', id === page ? 'true' : 'false');
    }
    cleanupPage = mountFns[page](pageHost);
    window.scrollTo({ top: 0 });
  };

  store.subscribe((s) => {
    renderToasts(toastHost, s);
    if (s.page !== currentPage) showPage(s.page);
  });

  showPage(store.get().page);
}

boot();
