/**
 * 全局领域类型定义。
 *
 * 时间模型约定:
 * - 源录像时间单位为「模拟分钟」(simMinutes),整段 40 天 = 57600 simMinutes。
 * - 源录像帧率固定为 1 fps(1 帧 = 1 simMinute),真实长时监控通常也是分钟级抽帧,
 *   这样 40 天仅 57601 帧,浏览器端可处理。
 * - 成片时间单位为秒,30 fps。
 */

export type LightingScheme = 'day-window-night-lamp' | 'day-window-night-dark' | 'all-day-lamp';
export type BreedId = 'haoyue' | 'jingsong' | 'baiyu';

export interface BreedSpec {
  id: BreedId;
  name: string;
  /** 各龄期时长(天)相对系数,>1 表示该品种发育略慢 */
  instarScale: number;
  /** 成熟蚕身体像素长度基准(1080p 下) */
  bodyLength: number;
  /** 环纹数量,决定码率压力测试目标 */
  ringCount: number;
  /** 体色底色 (r,g,b) */
  bodyTint: [number, number, number];
}

export type PhaseId =
  | 'ant'          // 蚁蚕
  | 'instar1'
  | 'molt1'
  | 'instar2'
  | 'molt2'
  | 'instar3'
  | 'molt3'
  | 'instar4'
  | 'molt4'
  | 'instar5'
  | 'mounting'     // 上蔟
  | 'cocoon'       // 结茧
  | 'pupa';        // 蛹(茧内,画面基本静止)

export interface FrameAnnotation {
  /** 帧序号,从 0 开始,等于 simMinute */
  frame: number;
  simMinute: number;
  /** 第几天,1-based */
  day: number;
  /** 龄期编号 1-5,眠中沿用上一龄;蚁蚕=1 */
  instar: number;
  phase: PhaseId;
  /** 当时照明:自然光 / 灯光 / 黑暗 */
  light: 'day' | 'lamp' | 'dark';
  /** 该分钟是否发生喂叶 */
  feeding: boolean;
  /** 该分钟是否处于蜕皮窗口(约 40 分钟) */
  ecdysis: boolean;
  /** 蚕平均体长像素,用于生长速度评分 */
  bodySize: number;
  /** 标注侧的活动量真值(0-1),仅用于测试与展示对照,不参与流水线评分 */
  groundTruthActivity: number;
}

export interface AnnotationFile {
  version: 1;
  breed: BreedId;
  lighting: LightingScheme;
  width: number;
  height: number;
  fps: number;
  simMinutesPerFrame: number;
  totalFrames: number;
  startSimMinute: number;
  generatedAt: string;
  frames: FrameAnnotation[];
}

/** Worker 分析得到的单帧视觉指标 */
export interface FrameMetrics {
  frame: number;
  /** 帧间差异活动量 0-1 */
  activity: number;
  /** 绿色桑叶覆盖比例的帧间变化绝对值 0-1(喂叶瞬间最大) */
  feedingDelta: number;
  /** 绿色桑叶覆盖比例 0-1 */
  leafCoverage: number;
  /** 蚕体面积占比 0-1,用于生长速度 */
  bodyCoverage: number;
  /** 平均亮度 0-255 */
  meanLuma: number;
  /** 平均色调温度估计:暖(灯)偏 >0,自然光约 0 */
  warmShift: number;
  /** R/G/B 通道均值 */
  channelMean: [number, number, number];
}

export interface ScoredFrame {
  frame: number;
  metrics: FrameMetrics;
  /** 综合「值得看」分数 0-1 */
  score: number;
  /** 剪辑师手动修正量,-0.5..0.5;0 表示未改动 */
  manualOffset: number;
  /** 最终生效分数(含手动修正) */
  effectiveScore: number;
}

/** 抽帧规划输出:成片每帧对应源录像的哪一帧 */
export interface RenderPlan {
  /** 成片帧 -> 源帧索引(单调不减) */
  sourceFrames: number[];
  /** 每个成片帧对应的局部倍速(源秒/成片秒),用于校验平滑度 */
  speedCurve: number[];
  /** 每个成片帧的输出时长权重(恒等 1/fps,预留) */
  outputFps: number;
  targetDurationSec: number;
  achievedDurationSec: number;
  /** 每源帧被采样次数,用于眠期占比统计 */
  sampleCounts: number[];
}

export interface ColorCorrection {
  /** 每成片帧的亮度增益 */
  brightness: number[];
  /** 每成片帧的暖色调偏移 -1..1 */
  warm: number[];
  /** 开灯/关灯跳变淡化用的相邻帧混合权重 0..1,1=完全使用当前帧 */
  crossfade: number[];
}

export interface SubtitleInfo {
  day: number;
  instar: number;
  phase: PhaseId;
  text: string;
}

export interface ExportReport {
  targetDurationSec: number;
  achievedDurationSec: number;
  durationErrorSec: number;
  outputFps: number;
  width: number;
  height: number;
  /** 实际平均码率 bps */
  bitrateBps: number;
  bitrateLimitBps: number;
  maxAdjacentSpeedRatio: number;
  sleepNightSourceRatio: number;
  sleepNightOutputRatio: number;
  subtitleMismatches: number;
  outputBytes: number;
  renderWallTimeMs: number;
}

export interface ProjectState {
  videoName: string;
  videoBytes: number;
  width: number;
  height: number;
  sourceFps: number;
  totalSourceFrames: number;
  durationSourceSec: number;
  annotation: AnnotationFile | null;
  metrics: FrameMetrics[];
  scored: ScoredFrame[];
  plan: RenderPlan | null;
  correction: ColorCorrection | null;
  report: ExportReport | null;
}
