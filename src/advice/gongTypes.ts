/**
 * 锣型工艺知识库与锤锣建议。
 *
 * 工艺逻辑（来自题目中老鼓师/老匠人的经验描述）：
 *  - 虎音锣：下滑音（敲下瞬间音偏高，衰减往下走），滑得“干净”、滑量中等偏大；
 *    锣心锤得多 → 滑音量大；锣边敲紧 → 滑量收小、音更稳。
 *  - 奉锣：上翘音（衰减时音往上走），方向与虎音相反。
 *  - 大锣/苏锣类：以下滑为主，滑量适中，追求浑厚。
 *  - 小锣：音高更高、衰减更快，滑量通常较小而脆。
 *
 * 目标区间是工艺经验的起始标定值（可在界面上按厂标调整），
 * 建议方向由“实测系数 vs 目标锣型”的比较确定性地推出。
 */

export type GongTypeId = 'huyin' | 'feng' | 'daluo' | 'xiaoluo';

export interface GongTypeProfile {
  id: GongTypeId;
  name: string;
  aliases: string[];
  /** 目标滑音方向：1 = 下滑（虎音），-1 = 上翘（奉锣） */
  direction: 1 | -1;
  /** 目标 |glide| 区间（峰值相对偏移） */
  glideRange: [number, number];
  /** 主分音（基音）目标频率区间 Hz */
  pitchRange: [number, number];
  /** 工艺描述 */
  craft: string;
  /** 滑量不足时的默认建议锤法 */
  weakAdvice: string;
  /** 滑量过大时的默认建议锤法 */
  strongAdvice: string;
}

export const GONG_TYPES: GongTypeProfile[] = [
  {
    id: 'huyin',
    name: '虎音锣',
    aliases: ['虎音大锣', '虎锣'],
    direction: 1,
    glideRange: [0.010, 0.028],
    pitchRange: [140, 260],
    craft: '虎音锣讲究“虎音”下沉：一锣下去音头高、随后干净利落地往下滑，滑幅饱满但不拖泥带水。',
    weakAdvice: '滑量偏小、虎音出不来：锣心（脐周围）再补锤，沿锣心向心区均匀加密锤点，每次少敲、敲后试听。',
    strongAdvice: '滑量过大、尾音往下坠得太狠：锣心锤已偏多，改为把锣边（外缘一圈）敲紧收住，边部应力绷紧后滑幅会减小；锣心暂停加锤。',
  },
  {
    id: 'feng',
    name: '奉锣',
    aliases: ['奉锣', '奉天锣'],
    direction: -1,
    glideRange: [0.008, 0.022],
    pitchRange: [260, 520],
    craft: '奉锣音势上翘：敲下时音偏低，衰减中音头往上“挑”，滑得要利落、有精神。',
    weakAdvice: '上翘幅度不足：在锣心偏脐区域轻补锤以加大中心振动自由度，让上滑更明显；锤点要匀、力度要轻。',
    strongAdvice: '上翘过头、音发飘：把锣边外圈逐点敲紧，收紧边部约束、抑制过度滑移；减少锣心锤。',
  },
  {
    id: 'daluo',
    name: '大锣（苏锣/武锣）',
    aliases: ['苏锣', '武锣', '京大锣'],
    direction: 1,
    glideRange: [0.005, 0.016],
    pitchRange: [150, 320],
    craft: '京剧伴奏大锣以浑厚稳定为上，下滑含蓄，滑音干净而不夸张，配合唱腔不抢。',
    weakAdvice: '下滑偏浅、声音偏紧偏干：锣心区域适度补锤，放松中心、增加下滑厚度。',
    strongAdvice: '下滑偏深、音散：锣边均匀敲紧以收拢余韵，必要时锣心与锣边之间的过渡带补“收边锤”。',
  },
  {
    id: 'xiaoluo',
    name: '小锣',
    aliases: ['京小锣', '手锣'],
    direction: -1,
    glideRange: [0.004, 0.014],
    pitchRange: [500, 900],
    craft: '小锣音高而脆，上翘轻快，衰减快；滑幅小而准，忌大滑。',
    weakAdvice: '上翘不够、音偏平：锣心轻敲补几声即可，小锣壁厚，切忌重锤。',
    strongAdvice: '上翘过度、音尖飘：紧锣边、收外缘，锤频密而力度轻，把滑幅压回区间。',
  },
];

export function getGongType(id: string): GongTypeProfile {
  return GONG_TYPES.find((g) => g.id === id) ?? GONG_TYPES[0];
}

export type AdviceVerdict =
  | 'good'          // 方向对、滑量在区间
  | 'weak'          // 方向对但滑量不足 → 敲锣心
  | 'strong'        // 方向对但滑量过大 → 紧锣边
  | 'direction'     // 方向相反
  | 'inconsistent'  // 多次力度系数不一致
  | 'unreliable';    // 分析质量不足

export interface AdviceInput {
  typeId: string;
  /** 融合后的主分音系数 */
  glide: number;
  f0: number;
  direction: 1 | -1 | 0;
  /** 跨力度一致性相对极差 */
  spread: number;
  directionConsistent: boolean;
  takeCount: number;
  /** 各次力度的系数（用于建议页柱状对比） */
  glidePerTake?: number[];
  /** 拟合残差音分 RMS（主分音代表） */
  residualCents?: number;
  r2?: number;
}

export interface HammerAdvice {
  verdict: AdviceVerdict;
  title: string;
  /** 给锣匠的具体建议正文 */
  body: string;
  /** 建议动作：center=敲锣心，edge=紧锣边，none=维持，recheck=重录/重测 */
  action: 'center' | 'edge' | 'none' | 'recheck';
  /** 调整量估计：需要把 |g| 向目标中位移动多少（绝对系数） */
  deltaGlide: number;
  /** 建议的起始锤数区间（经验映射，仅供起手） */
  hammerRange: [number, number] | null;
  /** 量化指标对比 */
  measured: { glide: number; absGlide: number; direction: string; f0: number };
  target: { direction: 1 | -1; glideRange: [number, number]; pitchRange: [number, number] };
  /** 各次力度的系数 */
  glidePerTake: number[];
  /** 附加警示 */
  warnings: string[];
}

/**
 * 依据实测系数与目标锣型生成锤锣建议。
 * 锤数映射是经验性的线性起手估计（每锤约改变 0.0012~0.002 系数，
 * 随锣径/壁厚变化），界面明确标注为“起手参考”。
 */
export function buildAdvice(input: AdviceInput): HammerAdvice {
  const profile = getGongType(input.typeId);
  const absG = Math.abs(input.glide);
  const warnings: string[] = [];

  if (input.residualCents !== undefined && input.residualCents > 18) {
    warnings.push(`主分音拟合残差 ${input.residualCents.toFixed(1)} 音分偏大，追踪可能受近拍/噪声影响，建议在安静环境重录。`);
  }
  if (input.r2 !== undefined && input.r2 < 0.7) {
    warnings.push(`频率-振幅关系拟合度 R²=${input.r2.toFixed(2)} 偏低，滑音规律不够线性，建议检查录音是否包含多次敲击或磕碰。`);
  }
  if (input.takeCount >= 2 && input.spread > 0.15) {
    warnings.push(`轻/重两次录音的滑音系数相对差异 ${(input.spread * 100).toFixed(0)}%，超过 15% 一致性阈值：请确认两次是同一面锣、同一麦克风距离与敲击位置。`);
  }
  if (input.f0 < profile.pitchRange[0] || input.f0 > profile.pitchRange[1]) {
    warnings.push(`主音高 ${input.f0.toFixed(1)} Hz 超出${profile.name}常用区间 ${profile.pitchRange[0]}–${profile.pitchRange[1]} Hz，可能选错锣型或该锣调音偏了。`);
  }

  const base = {
    measured: {
      glide: input.glide,
      absGlide: absG,
      direction: input.direction > 0 ? '下滑（虎音式）' : input.direction < 0 ? '上翘（奉锣式）' : '不明显',
      f0: input.f0,
    },
    target: {
      direction: profile.direction,
      glideRange: profile.glideRange,
      pitchRange: profile.pitchRange,
    },
    glidePerTake: input.glidePerTake ?? [],
    warnings,
  };

  // 方向相反优先判定
  if (input.direction !== 0 && input.direction !== profile.direction) {
    return {
      ...base,
      verdict: 'direction',
      action: 'recheck',
      title: `滑向与${profile.name}相反`,
      body:
        `实测主分音为${input.direction > 0 ? '下滑' : '上翘'}，而${profile.name}要求${profile.direction > 0 ? '下滑（虎音下沉）' : '上翘（奉锣上挑）'}。` +
        `这通常不是一两锤能纠正的：先核对锣型选择与录音归属；若确为这面锣的实测，则说明锣心/锣边应力分布与目标锣型颠倒，` +
        `应先均匀紧锣边重建边部张力梯度，再由老师傅判断是否需要回炉重新锤整，不要盲目加锤。`,
      deltaGlide: profile.direction * profile.glideRange[0] - input.glide,
      hammerRange: null,
    };
  }

  // 多次力度不一致（且超过阈值）→ 仍给方向建议，但 verdict 标 inconsistent
  const inconsistent = input.takeCount >= 2 && input.spread > 0.15;

  const [gLo, gHi] = profile.glideRange;
  const gMid = (gLo + gHi) / 2;

  if (absG < gLo) {
    const delta = gLo - absG;
    const hammers: [number, number] = [
      Math.max(1, Math.round(delta / 0.0022)),
      Math.max(2, Math.round(delta / 0.0012)),
    ];
    return {
      ...base,
      verdict: inconsistent ? 'inconsistent' : 'weak',
      action: 'center',
      title: inconsistent ? '滑量不足且两次力度不一致' : '滑得偏少 → 锣心再敲',
      body:
        `${profile.weakAdvice} 实测 |g|=${absG.toFixed(4)}，目标区间 ${gLo.toFixed(3)}–${gHi.toFixed(3)}，` +
        `约需把滑量增加 ${delta.toFixed(4)}。按经验每锤约改变 0.0012–0.0022 的系数，可先在锣心区补 ${hammers[0]}–${hammers[1]} 锤（起手参考，宁少勿多），` +
        `每轮后重新录一声验证。`,
      deltaGlide: delta,
      hammerRange: hammers,
    };
  }

  if (absG > gHi) {
    const delta = absG - gHi;
    const hammers: [number, number] = [
      Math.max(1, Math.round(delta / 0.0020)),
      Math.max(2, Math.round(delta / 0.0010)),
    ];
    return {
      ...base,
      verdict: inconsistent ? 'inconsistent' : 'strong',
      action: 'edge',
      title: inconsistent ? '滑量过大且两次力度不一致' : '滑得过多 → 锣边再紧',
      body:
        `${profile.strongAdvice} 实测 |g|=${absG.toFixed(4)}，目标区间 ${gLo.toFixed(3)}–${gHi.toFixed(3)}，` +
        `约需把滑量减小 ${delta.toFixed(4)}。可沿锣边外圈均匀补 ${hammers[0]}–${hammers[1]} 锤“收边锤”（起手参考），` +
        `锤点沿圆周等距、力度轻而匀，敲完试听滑音是否收干净。`,
      deltaGlide: -delta,
      hammerRange: hammers,
    };
  }

  return {
    ...base,
    verdict: inconsistent ? 'inconsistent' : 'good',
    action: 'none',
    title: inconsistent ? '滑量合格但力度一致性待查' : `滑音符合${profile.name}工艺区间`,
    body:
      `实测 |g|=${absG.toFixed(4)} 落在目标 ${gLo.toFixed(3)}–${gHi.toFixed(3)} 内，方向为${input.direction > 0 ? '下滑' : '上翘'}，` +
      `与${profile.name}要求一致。${inconsistent ? '但轻/重两次系数离散偏大，建议固定敲击位置与录音距离再互验一次。' : '保持当前锤法，可进入唱腔配试。'}`,
    deltaGlide: gMid - absG,
    hammerRange: null,
  };
}
