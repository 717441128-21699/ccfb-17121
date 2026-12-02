// 浏览器端到端冒烟：系统 Chrome + 预览服务器。
// 运行：node test/browser-smoke.mjs
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.BASE || 'http://localhost:4199/';
const SHOT = 'test/shots';
mkdirSync(SHOT, { recursive: true });

const errors = [];
const browser = await chromium.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.stack || e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`CONSOLE.ERROR: ${m.text()}`);
});

const log = (...a) => console.log('[smoke]', ...a);

try {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('.tabs .tab', { timeout: 10000 });
  log('tabs:', await page.locator('.tab').allInnerTexts());
  await page.screenshot({ path: `${SHOT}/01-import-empty.png`, fullPage: true });

  // 1) 生成内置虎音中滑强测试锣声
  await page.getByText('虎音锣 · 下滑', { exact: true }).click();
  await page.waitForSelector('.take-card', { timeout: 5000 });
  log('take card added:', (await page.locator('.take-name').first().innerText()).trim());
  await page.screenshot({ path: `${SHOT}/02-import-demo.png`, fullPage: true });

  // 2) Worker 分析
  await page.locator('.take-actions .btn-primary').first().click();
  await page.waitForFunction(() => {
    const el = document.querySelector('.take-status.done');
    return !!el && el.textContent.includes('分音');
  }, { timeout: 20000 });
  const statusText = await page.locator('.take-status.done').first().innerText();
  log('analysis status:', statusText);

  // 3) 拟合页
  await page.locator('.tab', { hasText: '滑音拟合' }).click();
  await page.waitForSelector('.stat .v.gold', { timeout: 10000 });
  const f0text = await page.locator('.stat .v.gold').first().innerText();
  log('fit f0 card:', f0text.replace(/\n/g, ' '));
  const gText = await page.locator('.stat').nth(1).innerText();
  log('g card:', gText.replace(/\n/g, ' '));
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${SHOT}/03-fit.png`, fullPage: true });

  // 4) 建议页（单条录音自动勾选互证）
  await page.locator('.tab', { hasText: '锤锣建议' }).click();
  await page.waitForSelector('.verdict h3', { timeout: 10000 });
  const verdict = await page.locator('.verdict h3').innerText();
  log('verdict:', verdict);
  const chips = await page.locator('.hammer-chip').allInnerTexts();
  log('chips:', chips.map((s) => s.replace(/\s+/g, ' ').trim()));
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOT}/04-advice.png`, fullPage: true });

  // 5) 追踪页 + Worklet 实时
  await page.locator('.tab', { hasText: '分音追踪' }).click();
  await page.waitForSelector('table.data tbody tr', { timeout: 10000 });
  const rowCount = await page.locator('table.data tbody tr').count();
  log('track table rows:', rowCount);
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOT}/05-track-offline.png`, fullPage: true });

  // 启动 AudioWorklet 实时追踪（4s 录音，在播放早期读取状态）
  const liveBtn = page.locator('button', { hasText: '播放并启动' });
  await liveBtn.click();
  await page.waitForTimeout(1800);
  const liveStatusEarly = await page.locator('[data-testid=live-status]').innerText().catch(() => 'n/a');
  log('live status @1.8s:', liveStatusEarly);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${SHOT}/06-track-live.png`, fullPage: true });
  const liveStatus = await page.locator('[data-testid=live-status]').innerText().catch(() => 'n/a');
  log('live status @4.3s:', liveStatus);
  await page.locator('button', { hasText: '停止播放' }).click({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(500);

  // 6) 轻/重配对 + 建议融合
  await page.locator('.tab', { hasText: '录音导入' }).click();
  await page.getByText('⚖ 轻/重力度配对', { exact: true }).click();
  await page.waitForTimeout(800);
  const takeCount = await page.locator('.take-card').count();
  log('take count after pair:', takeCount);
  // 分析全部（包含已分析的第一条会跳过逻辑？analyzeAll 只取未分析）
  await page.locator('button', { hasText: '分析全部' }).click();
  await page.waitForFunction(() => {
    return document.querySelectorAll('.take-status.done').length >= 3;
  }, { timeout: 40000 });
  log('all takes analyzed');
  await page.locator('.tab', { hasText: '锤锣建议' }).click();
  await page.waitForTimeout(1200);
  // 勾选所有互证 checkbox（配对两条默认 fuse=true 已勾选；第一条 demo 未勾选，手动勾上）
  const checks = page.locator('.checkline input[type=checkbox]');
  const nChecks = await checks.count();
  for (let i = 0; i < nChecks; i++) {
    if (!(await checks.nth(i).isChecked())) await checks.nth(i).check();
  }
  await page.waitForTimeout(800);
  const verdict2 = await page.locator('.verdict h3').innerText().catch(() => 'n/a');
  log('fusion verdict:', verdict2);
  const spreadText = await page.locator('table.data td.tag-ok, table.data td.tag-warn').first().innerText().catch(() => 'n/a');
  log('consistency cell:', spreadText);
  await page.screenshot({ path: `${SHOT}/07-advice-fusion.png`, fullPage: true });

  log('SMOKE OK');
} catch (e) {
  log('SMOKE FAIL:', e.message);
  await page.screenshot({ path: `${SHOT}/error.png`, fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  log('page errors:', errors.length ? errors : 'none');
  await browser.close();
}
