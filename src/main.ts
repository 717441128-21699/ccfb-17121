import { store, type PageId } from './store';
import { renderImportPage } from './ui/import-page';
import { renderCurvePage } from './ui/curve-page';
import { renderTimelinePage } from './ui/timeline-page';
import { renderExportPage } from './ui/export-page';

const STEPS: Array<{ id: PageId; label: string }> = [
  { id: 'import', label: '录像导入' },
  { id: 'curve', label: '活动量曲线' },
  { id: 'timeline', label: '抽帧时间线' },
  { id: 'export', label: '成片导出' },
];

const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <header class="app-header">
    <h1>春蚕延时工坊</h1>
    <nav class="steps" id="nav"></nav>
  </header>
  <main id="page"></main>`;

const navEl = document.querySelector<HTMLElement>('#nav')!;
const pageEl = document.querySelector<HTMLElement>('#page')!;

function canNavigate(target: PageId, state: ReturnType<typeof store.get>): boolean {
  if (target === 'import') return true;
  if (target === 'curve') return state.metrics.length > 0;
  if (target === 'timeline') return state.plan !== null;
  if (target === 'export') return state.plan !== null;
  return false;
}

/** 导航按钮:随任意状态更新,但只重建导航条,不动页面主体 */
function renderNav() {
  const state = store.get();
  navEl.innerHTML = STEPS.map((step, i) => {
    const enabled = canNavigate(step.id, state);
    const active = step.id === state.page;
    return `<button data-page="${step.id}" class="${active ? 'active' : ''}" ${enabled ? '' : 'disabled'}>${i + 1}. ${step.label}</button>`;
  }).join('');
  navEl.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const page = btn.getAttribute('data-page') as PageId;
      if (canNavigate(page, store.get())) store.set({ page });
    });
  });
}

/** 页面主体:仅在 page 变化时重建,避免异步任务期间 store.set 把正在写入的 DOM 节点整体替换掉 */
function renderPage() {
  const state = store.get();
  document.body.style.cursor = state.busy ? 'progress' : '';
  switch (state.page) {
    case 'import':
      renderImportPage(pageEl);
      break;
    case 'curve':
      renderCurvePage(pageEl);
      break;
    case 'timeline':
      renderTimelinePage(pageEl);
      break;
    case 'export':
      renderExportPage(pageEl);
      break;
  }
}

let currentPage: PageId | '' = '';
store.subscribe((state) => {
  renderNav();
  if (state.page !== currentPage) {
    currentPage = state.page;
    renderPage();
  } else {
    document.body.style.cursor = state.busy ? 'progress' : '';
  }
});
currentPage = store.get().page;
renderNav();
renderPage();
