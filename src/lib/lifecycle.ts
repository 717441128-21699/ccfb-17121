import type { BreedSpec, LightingScheme, PhaseId } from '../types';

export const TOTAL_DAYS = 40;
export const MINUTES_PER_DAY = 1440;
export const TOTAL_MINUTES = TOTAL_DAYS * MINUTES_PER_DAY; // 57600

/** 上蔟开始时刻固定锚定在第 25 天,前段各龄/眠整体伸缩后仍精确对齐 40 天 */
const MOUNT_START_DAY = 25;

interface PhaseDef {
  phase: PhaseId;
  instar: number;
  /** 基准持续天数(ant..instar5 段合计 25 天) */
  baseDays: number;
  /** 是否为眠期 */
  sleep: boolean;
}

const PHASE_DEFS: PhaseDef[] = [
  { phase: 'ant', instar: 1, baseDays: 0.75, sleep: false },
  { phase: 'instar1', instar: 1, baseDays: 2.25, sleep: false },
  { phase: 'molt1', instar: 1, baseDays: 1.0, sleep: true },
  { phase: 'instar2', instar: 2, baseDays: 2.5, sleep: false },
  { phase: 'molt2', instar: 2, baseDays: 1.0, sleep: true },
  { phase: 'instar3', instar: 3, baseDays: 3.0, sleep: false },
  { phase: 'molt3', instar: 3, baseDays: 1.25, sleep: true },
  { phase: 'instar4', instar: 4, baseDays: 3.75, sleep: false },
  { phase: 'molt4', instar: 4, baseDays: 1.5, sleep: true },
  { phase: 'instar5', instar: 5, baseDays: 8.0, sleep: false },
  { phase: 'mounting', instar: 5, baseDays: 2.0, sleep: false },
  { phase: 'cocoon', instar: 5, baseDays: 4.0, sleep: true },
  { phase: 'pupa', instar: 5, baseDays: 9.0, sleep: true },
];

export interface PhaseInterval {
  phase: PhaseId;
  instar: number;
  startMinute: number;
  endMinute: number;
  sleep: boolean;
}

/** 计算某品种的实际龄期表;前段按 instarScale 伸缩后归一到 25 天,保证总长恰为 40 天 */
export function buildPhaseTable(breed: BreedSpec): PhaseInterval[] {
  const elastic = PHASE_DEFS.filter((d) => d.phase !== 'mounting' && d.phase !== 'cocoon' && d.phase !== 'pupa');
  const fixed = PHASE_DEFS.filter((d) => d.phase === 'mounting' || d.phase === 'cocoon' || d.phase === 'pupa');
  const scaled = elastic.map((d) => ({ ...d, baseDays: d.baseDays * breed.instarScale }));
  const scaleSum = scaled.reduce((s, d) => s + d.baseDays, 0);
  const norm = MOUNT_START_DAY / scaleSum;

  const rows = [...scaled.map((d) => ({ ...d, baseDays: d.baseDays * norm })), ...fixed];
  const intervals: PhaseInterval[] = [];
  let cursor = 0;
  for (const row of rows) {
    const startMinute = Math.round(cursor * MINUTES_PER_DAY);
    cursor += row.baseDays;
    const endMinute = Math.round(cursor * MINUTES_PER_DAY);
    intervals.push({
      phase: row.phase,
      instar: row.instar,
      startMinute,
      endMinute,
      sleep: row.sleep,
    });
  }
  // 数值兜底:最后一段强制收尾于 57600
  intervals[intervals.length - 1].endMinute = TOTAL_MINUTES;
  return intervals;
}

export function phaseAt(table: PhaseInterval[], simMinute: number): PhaseInterval {
  const m = Math.max(0, Math.min(TOTAL_MINUTES - 1, simMinute));
  const hit = table.find((p) => m >= p.startMinute && m < p.endMinute);
  if (hit) return hit;
  return table[table.length - 1];
}

export function dayAt(simMinute: number): number {
  return Math.floor(simMinute / MINUTES_PER_DAY) + 1;
}

/** 每天四次给桑时刻(分钟,相对当天零点) */
export const FEEDING_TIMES = [7 * 60, 11 * 60, 13 * 60 + 30, 17 * 60 + 30];
export const FEEDING_WINDOW_MIN = 20;

/** 眠起蜕皮窗口:每个眠期最后 40 分钟 */
export const ECDYSIS_WINDOW_MIN = 40;

export function isFeedingMinute(table: PhaseInterval[], simMinute: number): boolean {
  const p = phaseAt(table, simMinute);
  if (p.sleep || p.phase === 'pupa' || p.phase === 'cocoon') return false;
  const tod = simMinute % MINUTES_PER_DAY;
  return FEEDING_TIMES.some((t) => tod >= t && tod < t + FEEDING_WINDOW_MIN);
}

export function isEcdysisMinute(table: PhaseInterval[], simMinute: number): boolean {
  const p = phaseAt(table, simMinute);
  if (!p.sleep || !p.phase.startsWith('molt')) return false;
  return p.endMinute - simMinute <= ECDYSIS_WINDOW_MIN && p.endMinute - simMinute > 0;
}

/** 光照安排:返回某分钟的光源类型 */
export function lightAt(lighting: LightingScheme, simMinute: number): 'day' | 'lamp' | 'dark' {
  if (lighting === 'all-day-lamp') return 'lamp';
  const tod = simMinute % MINUTES_PER_DAY;
  const dayStart = 6 * 60 + 30;
  const dayEnd = 18 * 60 + 30;
  if (tod >= dayStart && tod < dayEnd) return 'day';
  if (lighting === 'day-window-night-dark') return 'dark';
  // day-window-night-lamp:入夜补光到 22:00
  return tod >= dayEnd && tod < 22 * 60 ? 'lamp' : 'dark';
}

/** 开灯/关灯跳变分钟边界(用于色彩模块淡化开关灯瞬间) */
export function lightSwitchMinutes(lighting: LightingScheme): number[] {
  if (lighting === 'all-day-lamp') return [];
  const switches: number[] = [];
  for (let day = 0; day < TOTAL_DAYS; day++) {
    const base = day * MINUTES_PER_DAY;
    switches.push(base + 6 * 60 + 30, base + 18 * 60 + 30);
    if (lighting === 'day-window-night-lamp') switches.push(base + 22 * 60);
  }
  return switches;
}

/**
 * 蚕体平均体长(1080p 像素)。按龄期指数增长,龄内线性插值,
 * 上蔟后缩在蔟中、结茧后画面只剩茧,体长观测值归零。
 */
export function bodySizeAt(table: PhaseInterval[], breed: BreedSpec, simMinute: number): number {
  const p = phaseAt(table, simMinute);
  if (p.phase === 'mounting' || p.phase === 'cocoon' || p.phase === 'pupa') return 0;
  const local = (simMinute - p.startMinute) / Math.max(1, p.endMinute - p.startMinute);
  const sizes = [12, 12, 26, 26, 40, 40, 58, 58, 78, 78];
  const idx = table.findIndex((x) => x.phase === p.phase);
  const start = sizes[idx] ?? 12;
  const end = sizes[Math.min(idx + 1, sizes.length - 1)] ?? start;
  const ratio = (start + (end - start) * local) / 78;
  return Math.round(breed.bodyLength * Math.max(0.12, ratio));
}

/** 标注侧活动量真值 0-1:喂叶、蜕皮、上蔟最活跃;黑暗与深眠几乎静止 */
export function groundTruthActivity(table: PhaseInterval[], simMinute: number): number {
  const p = phaseAt(table, simMinute);
  if (isFeedingMinute(table, simMinute)) return 0.95;
  if (isEcdysisMinute(table, simMinute)) return 0.85;
  if (p.phase === 'mounting') return 0.8;
  if (p.phase === 'ant') return 0.55;
  if (p.sleep) return 0.05;
  if (p.phase === 'cocoon') return 0.08;
  if (p.phase === 'pupa') return 0.02;
  const tod = simMinute % MINUTES_PER_DAY;
  const daylight = tod >= 6 * 60 + 30 && tod < 18 * 60 + 30;
  return daylight ? 0.4 : 0.15;
}

const PHASE_LABELS: Record<PhaseId, string> = {
  ant: '蚁蚕',
  instar1: '一龄食桑',
  molt1: '一眠',
  instar2: '二龄食桑',
  molt2: '二眠',
  instar3: '三龄食桑',
  molt3: '三眠',
  instar4: '四龄食桑',
  molt4: '四眠',
  instar5: '五龄盛食',
  mounting: '上蔟',
  cocoon: '结茧',
  pupa: '化蛹',
};

export function phaseLabel(phase: PhaseId): string {
  return PHASE_LABELS[phase];
}

/** 角标字幕文案,例如「第 12 天 · 三龄食桑」 */
export function subtitleText(day: number, phase: PhaseId): string {
  return `第 ${day} 天 · ${PHASE_LABELS[phase]}`;
}
