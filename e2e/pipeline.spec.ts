import { test, expect, type ConsoleMessage } from '@playwright/test';

test('完整流水线:合成 → 分析 → 调分 → 导出 MP4 并满足验收', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m: ConsoleMessage) => {
    if (m.type() !== 'error') return;
    const text = m.text();
    // 忽略静态资源 404(如 favicon)与 HMR 噪音,只保留真正的脚本运行错误
    if (/404|favicon|Failed to load resource/i.test(text)) return;
    errors.push(text);
  });
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('/');
  await expect(page.locator('h1')).toHaveText('春蚕延时工坊');

  // ① 导入页:合成快速预览数据集(960 帧)
  await page.selectOption('#lighting', 'day-window-night-lamp');
  await page.selectOption('#scale', 'demo');
  await page.click('#synth');
  // 等合成结束:成功则分析按钮启用,失败则错误框出现
  await page.waitForFunction(
    () => {
      const btn = document.querySelector<HTMLButtonElement>('#analyze');
      const err = document.querySelector<HTMLElement>('#error');
      return (btn && !btn.disabled) || (err && err.style.display !== 'none');
    },
    { timeout: 180_000 },
  );
  const errVisible = await page.locator('#error').isVisible();
  if (errVisible) {
    throw new Error('合成失败:' + (await page.locator('#error').textContent()));
  }
  await expect(page.locator('#file-meta')).toContainText('合成完成');

  // 开始逐帧分析
  await page.click('#analyze');
  // 分析完成自动跳到曲线页
  await expect(page.locator('h2').first()).toContainText('活动量曲线', { timeout: 240_000 });
  await expect(page.locator('#chart-activity')).toBeVisible();
  const avgActivity = await page.locator('.metric-card .v').first().textContent();
  // 源帧总数经 toLocaleString 带千位逗号,去掉后再转数字
  expect(Number(avgActivity!.replace(/,/g, ''))).toBeGreaterThan(0);

  // ② 进入时间线页
  await page.click('#to-timeline');
  await expect(page.locator('h2').first()).toContainText('抽帧时间线');
  await expect(page.locator('#chart-score')).toBeVisible();
  // 关键指标:倍速比 ≤ 2
  const ratioText = await page.locator('#m-ratio').textContent();
  expect(Number(ratioText)).toBeLessThanOrEqual(2.05);
  const outFrames = Number(await page.locator('#m-outframes').textContent());
  expect(outFrames).toBe(5400); // 180s × 30fps

  // ③ 手动调分:在分数图上拖选一段并 +0.30
  const box = await page.locator('#chart-score').boundingBox();
  expect(box).not.toBeNull();
  const b = box!;
  await page.mouse.move(b.x + b.width * 0.3, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.45, b.y + b.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.click('#up-strong');
  // 调分触发 worker 异步重算并重建整个时间线页。
  // 先等忙碌态出现再消失,确保重渲染完成、导出按钮已重新绑定
  await page.waitForFunction(() => {
    // busy 结束后,时间线页的导出按钮存在且页面非忙碌;用 body cursor 回落作为完成信号
    return document.body.style.cursor !== 'progress';
  }, { timeout: 60_000 });
  await expect(page.locator('#m-outframes')).toHaveText('5400', { timeout: 60_000 });
  await expect(page.locator('#m-ratio')).not.toHaveText(/NaN/);
  // 重渲染后重新解析导出按钮(旧节点已失效),再点击
  await page.locator('#to-export').waitFor({ state: 'attached' });
  await page.locator('#to-export').click();
  await expect(page.locator('h2').first()).toContainText('成片导出', { timeout: 30_000 });
  await page.click('#render');
  await expect(page.locator('#result-panel')).toBeVisible({ timeout: 420_000 });

  // 验收表全部通过
  const failBadges = await page.locator('#checks-body .badge.fail').count();
  expect(failBadges).toBe(0);
  const passBadges = await page.locator('#checks-body .badge.pass').count();
  expect(passBadges).toBe(6);

  // 预览视频可播放且时长 ≈ 180s
  const duration = await page.locator('#preview').evaluate((v) => (v as HTMLVideoElement).duration);
  expect(Math.abs(duration - 180)).toBeLessThanOrEqual(2);

  // 下载链接是有效 mp4 blob
  const href = await page.locator('#download').getAttribute('href');
  expect(href).toMatch(/^blob:/);

  // 整个过程无控制台错误
  expect(errors).toEqual([]);
});
