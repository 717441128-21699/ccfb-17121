/**
 * 页面四：锤锣建议（纯 TypeScript 界面与决策逻辑）。
 *  - 选择目标锣型（虎音锣/奉锣/大锣/小锣）及其工艺区间；
 *  - 勾选一次或多次（轻/重）录音，用 fuseTakes 跨力度对齐融合系数；
 *  - buildAdvice 确定性地比较实测系数与目标区间，给出
 *    「锣心再敲 / 锣边再紧 / 合格维持 / 方向错误需复查」的锤法建议、
 *    调整量与起手锤数、一致性与质量警示、锤位示意图。
 */
import { el, clear } from './dom.js';
import { store } from '../app/store.js';
import { GONG_TYPES, getGongType, buildAdvice, type HammerAdvice } from '../advice/gongTypes.js';
import { fuseTakes, principalPartial, type TakeFit, type FusedPartial } from '../dsp/fit.js';

const GAUGE_MAX_G = 0.04; // 量表上限（|g|）

function svgHammer(action: HammerAdvice['action']): string {
  const pulseCenter = action === 'center' ? 'pulse-center' : '';
  const pulseEdge = action === 'edge' ? 'pulse-edge' : '';
  const marks = action === 'center'
    ? [
      [150, 150, 0], [132, 138, -20], [168, 138, 20], [138, 166, 160], [162, 166, -160],
    ]
    : action === 'edge'
      ? Array.from({ length: 12 }, (_, i) => {
        const a = (i / 12) * Math.PI * 2;
        const cx = 150 + Math.cos(a) * 118;
        const cy = 150 + Math.sin(a) * 118;
        return [cx.toFixed(1), cy.toFixed(1), (a * 180) / Math.PI + 90];
      })
      : [];
  const marksHtml = marks
    .map(([x, y, r], i) => `<g class="hammer-mark" style="animation-delay:${i * 0.12}s" transform="translate(${x} ${y}) rotate(${r})">
      <rect x="-4" y="-16" width="8" height="20" rx="2" fill="#8a6a2c"/>
      <rect x="-9" y="-22" width="18" height="9" rx="3" fill="#c9a24b"/>
    </g>`)
    .join('');
  return `
  <svg class="hammer-svg ${pulseCenter} ${pulseEdge}" viewBox="0 0 300 300" role="img" aria-label="锣面锤位示意图">
    <circle class="gong-body" cx="150" cy="150" r="132"/>
    <circle class="zone-edge" cx="150" cy="150" r="120"/>
    <circle class="zone-center" cx="150" cy="150" r="62"/>
    <circle cx="150" cy="150" r="16" fill="#c9a24b" stroke="#8a6a2c" stroke-width="2"/>
    <text x="150" y="154" text-anchor="middle" font-size="12" fill="#241a0c" font-weight="700">锣脐</text>
    <text x="150" y="96" text-anchor="middle" font-size="12" fill="#e6c878" opacity="0.9">锣心（敲多 → 滑得多）</text>
    <text x="150" y="282" text-anchor="middle" font-size="12" fill="#d97055" opacity="0.95">锣边外圈（敲紧 → 滑得少、音稳）</text>
    ${marksHtml}
  </svg>`;
}

export function mountAdvicePage(root: HTMLElement): () => void {
  const page = el('div', { class: 'page' });
  root.append(page);

  /* ---------- 锣型选择 ---------- */
  const typeCards = el('div', { class: 'type-cards' });
  const typeCardEls = new Map<string, HTMLElement>();
  for (const t of GONG_TYPES) {
    const card = el('button', {
      class: 'type-card', type: 'button',
      onclick: () => { store.setGongType(t.id); },
    }, [
      el('div', { class: 't-name' }, t.name),
      el('div', { class: 't-dir' }, el('span', {
        class: `dir-pill ${t.direction > 0 ? 'dir-down' : 'dir-up'}`,
        style: 'font-size:11.5px;padding:2px 10px',
      }, t.direction > 0 ? '↘ 目标下滑' : '↗ 目标上翘')),
      el('div', { class: 't-range' }, `|g| 目标 ${t.glideRange[0].toFixed(3)}–${t.glideRange[1].toFixed(3)} · f₀ ${t.pitchRange[0]}–${t.pitchRange[1]}Hz`),
      el('div', { class: 't-craft' }, t.craft),
    ]);
    typeCards.append(card);
    typeCardEls.set(t.id, card);
  }
  const typeCard = el('section', { class: 'card' }, [
    el('h2', {}, '④ 锤锣建议'),
    el('p', { class: 'sub' }, '选择这面锣要做成的锣型；系统按实测滑音系数与该锣型工艺区间比较，告诉锣匠下一锤敲锣心还是紧锣边。'),
    typeCards,
  ]);

  /* ---------- 录音/力度选择 ---------- */
  const takeChecks = el('div', { class: 'flex', style: 'gap:14px' });
  const takeCard = el('section', { class: 'card', style: 'margin-top:16px' }, [
    el('div', { class: 'card-head' }, [
      el('h3', { style: 'margin:0' }, '用于互证的录音（建议同一面锣的轻敲 + 重敲各一条）'),
    ]),
    takeChecks,
  ]);

  /* ---------- 结果区 ---------- */
  const resultHost = el('div', { style: 'margin-top:16px' });

  page.append(typeCard, takeCard, resultHost);
  root.append(page);

  const selectedTakeIds = new Set<string>();
  let lastTakeSignature = '';

  function syncTakeChecks(): void {
    const s = store.get();
    const sig = s.takes.map((t) => `${t.id}:${!!s.analyses[t.id]}`).join('|');
    if (sig === lastTakeSignature) return;
    lastTakeSignature = sig;
    clear(takeChecks);
    selectedTakeIds.clear();
    if (s.takes.length === 0) {
      takeChecks.append(el('span', { class: 'muted' }, '还没有录音，请先到「录音导入」页导入或生成测试锣声。'));
      return;
    }
    for (const t of s.takes) {
      const hasAnalysis = !!s.analyses[t.id];
      const checked = t.fuse || (s.takes.length === 1 && hasAnalysis);
      if (checked && hasAnalysis) selectedTakeIds.add(t.id);
      const cb = el('input', { type: 'checkbox' }) as HTMLInputElement;
      cb.checked = checked && hasAnalysis;
      cb.disabled = !hasAnalysis;
      cb.addEventListener('change', () => {
        if (cb.checked) selectedTakeIds.add(t.id); else selectedTakeIds.delete(t.id);
        renderResult();
      });
      const label = el('label', { class: 'checkline', style: 'font-size:13.5px' }, [
        cb,
        `${t.name}（${t.velocity}${hasAnalysis ? ` · ${s.analyses[t.id]?.fits.length} 分音` : ' · 未分析'}）`,
      ]);
      takeChecks.append(label);
    }
  }

  function gaugeHtml(adv: HammerAdvice, profile: ReturnType<typeof getGongType>): string {
    const scale = GAUGE_MAX_G;
    const pos = Math.min(100, (adv.measured.absGlide / scale) * 100);
    const bandL = (profile.glideRange[0] / scale) * 100;
    const bandW = ((profile.glideRange[1] - profile.glideRange[0]) / scale) * 100;
    const perTake = adv.glidePerTake.length
      ? `<div class="compare-bars">${adv.glidePerTake.map((g, i) => {
        const p = Math.min(100, (Math.abs(g) / scale) * 100);
        return `<div class="compare-row">
          <span>${adv.glidePerTake.length > 1 ? `第${i + 1}次` : '实测'}</span>
          <div class="compare-track"><div class="compare-fill" style="width:${p}%"></div></div>
          <span class="compare-val">${g >= 0 ? '+' : ''}${g.toFixed(4)}</span>
        </div>`;
      }).join('')}</div>`
      : '';
    return `
    <div class="gauge-block">
      <div class="gauge-track">
        <div class="gauge-band" style="left:${bandL}%;width:${bandW}%"></div>
        <div class="gauge-needle" style="left:calc(${pos}% - 2px)"></div>
      </div>
      <div class="gauge-labels"><span>0</span><span style="color:var(--jade-bright)">目标区间 ${profile.glideRange[0].toFixed(3)}–${profile.glideRange[1].toFixed(3)}</span><span>${scale.toFixed(2)} |g|</span></div>
      ${perTake}
    </div>`;
  }

  function renderResult(): void {
    const s = store.get();
    for (const [id, card] of typeCardEls) card.classList.toggle('selected', id === s.gongTypeId);
    clear(resultHost);

    const chosen = s.takes.filter((t) => selectedTakeIds.has(t.id) && s.analyses[t.id]);
    if (chosen.length === 0) {
      resultHost.append(el('div', { class: 'card empty-state' }, [
        el('div', { class: 'big', html: '🔨' }),
        el('h3', {}, '选择至少一条已分析的录音'),
        el('p', {}, '请先在「录音导入」页分析录音（内置测试锣声可一键生成并分析），再回到本页生成锤锣建议。'),
        el('div', { style: 'margin-top:14px' }, el('button', {
          class: 'btn btn-primary', type: 'button',
          onclick: () => store.setPage('import'),
        }, '前往录音导入')),
      ]));
      return;
    }

    const takeFits: TakeFit[] = chosen.map((t) => {
      const r = s.analyses[t.id]!;
      return {
        takeId: t.id,
        velocityLabel: t.velocity,
        fits: r.fits,
        tracks: r.tracks,
        sr: r.sr,
        elapsedMs: r.totalMs,
      };
    });
    const fused: FusedPartial[] = fuseTakes(takeFits);
    const principal = principalPartial(fused);
    const profile = getGongType(s.gongTypeId);

    if (!principal) {
      resultHost.append(el('div', { class: 'card empty-state' }, [
        el('h3', {}, '没有可融合的可靠分音'),
        el('p', {}, '各录音的拟合可信度不足，请在安静环境重录或检查分析结果。'),
      ]));
      return;
    }

    const adv = buildAdvice({
      typeId: s.gongTypeId,
      glide: principal.glide,
      f0: principal.f0,
      direction: principal.direction === 'down' ? 1 : principal.direction === 'up' ? -1 : 0,
      spread: principal.spread,
      directionConsistent: principal.directionConsistent,
      takeCount: principal.takeCount,
      glidePerTake: principal.glidePerTake,
      residualCents: principal.representative?.residualCentsRms,
      r2: principal.representative?.r2,
    });

    const verdictIcon = adv.verdict === 'good' ? '✅'
      : adv.action === 'center' ? '🎯'
        : adv.action === 'edge' ? '🛡️'
          : adv.verdict === 'direction' ? '⚠️' : '🔍';
    const verdictCard = el('div', { class: `verdict ${adv.verdict}` }, [
      el('div', { class: 'verdict-icon', html: verdictIcon }),
      el('div', { style: 'min-width:0;flex:1' }, [
        el('h3', {}, adv.title),
        el('p', {}, adv.body),
        el('div', { class: 'hammer-meta' }, [
          el('span', { class: 'hammer-chip' }, ['实测 |g| = ', el('b', {}, adv.measured.absGlide.toFixed(4))]),
          el('span', { class: 'hammer-chip' }, ['目标方向 = ', el('b', {}, profile.direction > 0 ? '下滑' : '上翘')]),
          adv.hammerRange ? el('span', { class: 'hammer-chip' }, ['建议起手锤数 ', el('b', {}, `${adv.hammerRange[0]}–${adv.hammerRange[1]} 锤`)]) : null,
          adv.deltaGlide !== 0 ? el('span', { class: 'hammer-chip' }, ['系数调整量 Δg ≈ ', el('b', {}, `${adv.deltaGlide >= 0 ? '+' : ''}${adv.deltaGlide.toFixed(4)}`)]) : null,
        ]),
        adv.warnings.length ? el('ul', { class: 'warning-list' }, adv.warnings.map((w) => el('li', {}, '⚠ ' + w))) : null,
      ]),
    ]);

    const gaugeCard = el('section', { class: 'card', style: 'margin-top:16px' }, [
      el('h3', { style: 'margin-top:0' }, '滑音系数与目标工艺区间'),
      (() => { const d = el('div', {}); d.innerHTML = gaugeHtml(adv, profile); return d; })(),
    ]);

    const hammerCard = el('section', { class: 'card' }, [
      el('h3', { style: 'margin-top:0' }, '锤位示意'),
      (() => { const d = el('div', { class: 'hammer-svg-wrap' }); d.innerHTML = svgHammer(adv.action); return d; })(),
      el('p', { class: 'sub', style: 'text-align:center;margin-bottom:0' },
        adv.action === 'center' ? '动效高亮：锣心区域补锤（每次少敲、敲后试听）'
          : adv.action === 'edge' ? '动效高亮：沿锣边外圈等距收锤'
            : adv.action === 'none' ? '当前锤法与目标锣型匹配，保持即可'
              : '方向/一致性存疑，先复查录音与锣型归属'),
    ]);

    const fuseTable = el('div', { class: 'table-wrap' }, [
      el('table', { class: 'data' }, [
        el('thead', {}, el('tr', {}, [
          el('th', {}, '融合分音'), el('th', { class: 'num' }, '融合 f₀ Hz'),
          el('th', { class: 'num' }, '融合 g'), el('th', {}, '方向'),
          el('th', { class: 'num' }, '各次 g'), el('th', { class: 'num' }, '一致性极差'),
          el('th', { class: 'num' }, '录音数'),
        ])),
        el('tbody', {}, fused.map((p) => el('tr', {}, [
          el('td', {}, `分音 @${p.f0.toFixed(0)}Hz`),
          el('td', { class: 'num' }, p.f0.toFixed(2)),
          el('td', { class: 'num' }, `${p.glide >= 0 ? '+' : ''}${p.glide.toFixed(4)}`),
          el('td', {}, p.direction === 'down' ? '下滑' : p.direction === 'up' ? '上翘' : '平'),
          el('td', { class: 'num', style: 'font-size:12px' }, p.glidePerTake.map((g) => `${g >= 0 ? '+' : ''}${g.toFixed(4)}`).join(' / ')),
          el('td', { class: `num ${p.spread > 0.15 ? 'tag-warn' : 'tag-ok'}` }, `${(p.spread * 100).toFixed(1)}%`),
          el('td', { class: 'num' }, String(p.takeCount)),
        ]))),
      ]),
    ]);

    const fuseCard = el('section', { class: 'card', style: 'margin-top:16px' }, [
      el('h3', { style: 'margin-top:0' }, '多力度互证与全分音融合'),
      el('p', { class: 'sub' }, '同一面锣轻敲/重敲的绝对电平不同，但归一化后的滑音系数应一致；极差 >15% 会给出一致性警示。'),
      fuseTable,
      el('p', { class: 'muted', style: 'font-size:12px;margin-top:10px' },
        '说明：目标区间与每锤系数改变量是按传统制锣经验标定的起手参考值，实际锤数随锣径、壁厚与合金成分调整；建议每轮补锤后重新录音验证。'),
    ]);

    const grid = el('div', { class: 'grid grid-main-side', style: 'margin-top:16px' }, [gaugeCard, hammerCard]);
    resultHost.append(verdictCard, grid, fuseCard);
  }

  const unsub = store.subscribe(() => {
    syncTakeChecks();
    renderResult();
  });
  syncTakeChecks();
  renderResult();

  return () => { unsub(); page.remove(); };
}
