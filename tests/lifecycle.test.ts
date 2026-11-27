import { describe, it, expect } from 'vitest';
import {
  TOTAL_DAYS,
  TOTAL_MINUTES,
  MINUTES_PER_DAY,
  buildPhaseTable,
  phaseAt,
  dayAt,
  isFeedingMinute,
  isEcdysisMinute,
  lightAt,
  lightSwitchMinutes,
  bodySizeAt,
} from '../src/lib/lifecycle';
import { BREEDS, BREED_LIST } from '../src/lib/breeds';

describe('40 天生命周期模型', () => {
  it('三个品种的龄期表都严格覆盖 40 天且上蔟锚定第 25 天', () => {
    for (const breed of BREED_LIST) {
      const table = buildPhaseTable(breed);
      expect(table[0].startMinute).toBe(0);
      expect(table[table.length - 1].endMinute).toBe(TOTAL_MINUTES);
      for (let i = 1; i < table.length; i++) expect(table[i].startMinute).toBe(table[i - 1].endMinute);
      const mounting = table.find((p) => p.phase === 'mounting')!;
      expect(mounting.startMinute).toBe(25 * MINUTES_PER_DAY);
      expect(new Set(table.map((p) => p.phase)).size).toBe(table.length);
    }
    expect(TOTAL_DAYS).toBe(40);
  });

  it('每天恰好四次给桑,眠期与蛹期不给桑', () => {
    const table = buildPhaseTable(BREEDS.haoyue);
    let feedCount = 0;
    for (let m = 0; m < TOTAL_MINUTES; m++) if (isFeedingMinute(table, m)) feedCount++;
    // 4 次/天 × 20 分钟窗口;食桑+蚁蚕+上蔟约 22 天 → 1760 分钟,眠期与蛹期为 0
    expect(feedCount).toBe(1760);
    expect(feedCount).toBeLessThan(4 * 20 * 40);
    const molt = table.find((p) => p.phase === 'molt2')!;
    expect(isFeedingMinute(table, molt.startMinute + 30)).toBe(false);
    const pupa = table.find((p) => p.phase === 'pupa')!;
    expect(isFeedingMinute(table, pupa.startMinute + 100)).toBe(false);
  });

  it('蜕皮窗口只出现在每个眠期最后 40 分钟', () => {
    const table = buildPhaseTable(BREEDS.haoyue);
    for (const p of table.filter((x) => x.sleep)) {
      expect(isEcdysisMinute(table, p.startMinute + 5)).toBe(false);
      expect(isEcdysisMinute(table, p.endMinute - 10)).toBe(p.phase.startsWith('molt'));
    }
  });

  it('光照安排符合设定且开关灯边界数量正确', () => {
    expect(lightAt('all-day-lamp', 100)).toBe('lamp');
    expect(lightAt('day-window-night-dark', 12 * 60)).toBe('day');
    expect(lightAt('day-window-night-dark', 23 * 60)).toBe('dark');
    expect(lightAt('day-window-night-lamp', 20 * 60)).toBe('lamp');
    expect(lightAt('day-window-night-lamp', 23 * 60)).toBe('dark');
    const switches = lightSwitchMinutes('day-window-night-lamp');
    expect(switches.length).toBe(40 * 3);
    expect(lightSwitchMinutes('all-day-lamp').length).toBe(0);
  });

  it('蚕体长度随龄期单调增长,上蔟后归零', () => {
    const table = buildPhaseTable(BREEDS.baiyu);
    const sizes = [0, 3000, 8000, 14000, 20000, 30000].map((m) => bodySizeAt(table, BREEDS.baiyu, m));
    for (let i = 1; i < sizes.length; i++) expect(sizes[i]).toBeGreaterThanOrEqual(sizes[i - 1]);
    expect(bodySizeAt(table, BREEDS.baiyu, 26 * MINUTES_PER_DAY)).toBe(0);
    expect(dayAt(TOTAL_MINUTES - 1)).toBe(40);
    expect(phaseAt(table, 0).phase).toBe('ant');
  });
});
