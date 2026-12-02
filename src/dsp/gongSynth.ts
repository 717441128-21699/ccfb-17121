/**
 * 合成锣声生成器 —— 同时产出“地面真值”。
 *
 * 物理模型（与题目描述一致）：
 *   锣面是薄金属板，分音 j 的瞬时频率随其振幅偏移：
 *     f_j(t) = f_j0 * (1 + k_j * a_j(t))
 *   其中 f_j0 是振幅趋近于 0 时的“本来音高”，k_j 是滑音系数（单位 1/振幅）。
 *   k_j > 0：敲下瞬间（振幅大）频率偏高，衰减时音高往下滑 —— 虎音锣（下滑）。
 *   k_j < 0：敲下瞬间频率偏低，衰减时音高往上翘 —— 奉锣（上滑）。
 *
 * 振幅包络为指数衰减（可带起音），因此：
 *   a_j(t) = A_j * attack(t) * exp(-t / tau_j)
 *   f_j(t) = f_j0 * (1 + k_j * A_j * attack(t) * exp(-t/tau_j))
 * 定义无量纲滑音强度 s_j = k_j * A_j_peak（峰值处的相对频率偏移），
 * 则 f_j(t) = f_j0 * (1 + s_j * env_j(t))，env_j(0)=1（起音后），衰减到 0。
 *
 * 每次渲染返回 samples 以及逐时刻的真值频率/振幅表，供验收脚本比对。
 */

export interface PartialSpec {
  /** 本来音高（振幅→0 的频率，Hz） */
  f0: number;
  /** 该分音峰值振幅（线性，相对混合信号） */
  amp: number;
  /** 衰减时间常数（秒），越大尾巴越长 */
  tau: number;
  /**
   * 滑音强度（峰值相对偏移，无量纲）：
   * 正 = 下滑（虎音锣式，越响音越高、衰减往下走）；
   * 负 = 上翘（奉锣式，越响音越低、衰减往上走）。
   * 典型量级 0.004 ~ 0.03（4~30 音分? 不——1% ≈ 172 音分，0.01 ≈ 172 cents）。
   */
  glide: number;
  /** 起音时长（秒），默认 0.004 */
  attack?: number;
  /** 初始相位（弧度） */
  phase?: number;
  /** 可选：该分音自己的衰减延迟（秒），用于让弱尾巴长短不一 */
  delay?: number;
}

export interface GongSpec {
  /** 锣型标签，如 huyin / feng / custom */
  type: string;
  sr: number;
  /** 总时长（秒） */
  duration: number;
  /** 敲击力度倍率（轻敲 < 1，重敲 > 1）；只缩放振幅，不改 glide 系数本身 */
  velocity: number;
  partials: PartialSpec[];
  /** 加性噪声（相对峰值的 RMS 比例），0 表示无噪声 */
  noise?: number;
  /** 随机种子（噪声用） */
  seed?: number;
  /** 主增益（避免削波） */
  gain?: number;
}

export interface GroundTruthFrame {
  t: number;
  /** 每个分音在该时刻的真实瞬时频率 Hz */
  f: number[];
  /** 每个分音在该时刻的真实振幅（线性） */
  a: number[];
}

export interface RenderedGong {
  samples: Float32Array;
  sr: number;
  spec: GongSpec;
  /** 逐采样/逐帧真值；frameStep 为真值表的时间步长（秒） */
  truth: GroundTruthFrame[];
  truthStep: number;
  /** 每个分音的真值参数（便于直接断言） */
  truthParams: Array<{ f0: number; glide: number; tau: number; ampPeak: number; direction: 1 | -1 }>;
  peak: number;
  rms: number;
}

/** 可复现的伪随机数（mulberry32） */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 起音包络：0→1 的平滑爬升（前 attack 秒），之后为 1 */
function attackEnv(t: number, atk: number): number {
  if (atk <= 0) return 1;
  if (t >= atk) return 1;
  const u = t / atk;
  return u * u * (3 - 2 * u); // smoothstep
}

/**
 * 渲染合成锣声。相位用“瞬时频率积分”方式生成，保证瞬时频率严格等于
 * f0*(1+glide*env(t))，这样真值表与波形完全一致。
 *
 * 渲染链保持线性：分音叠加 → 固定主增益 gain → 加性底噪。
 * 不做逐录音峰值归一化/软限幅，因此轻敲与重敲两次录音的绝对电平不同、
 * 但同一分音的 f-vs-归一化振幅 系数完全一致（验收据此检验力度互证）。
 */
export function renderGong(spec: GongSpec): RenderedGong {
  const { sr, duration, velocity } = spec;
  const n = Math.round(duration * sr);
  const mix = new Float64Array(n);
  const partials = spec.partials;

  const envAt = (p: PartialSpec, t: number): number => {
    const tt = t - (p.delay ?? 0);
    if (tt < 0) return 0;
    return attackEnv(tt, p.attack ?? 0.004) * Math.exp(-tt / p.tau);
  };

  // 逐分音用瞬时相位积分累加
  for (let j = 0; j < partials.length; j++) {
    const p = partials[j];
    let phase = p.phase ?? 0;
    const amp = p.amp * velocity;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const env = envAt(p, t);
      const fInst = p.f0 * (1 + p.glide * env);
      phase += (2 * Math.PI * fInst) / sr;
      mix[i] += amp * env * Math.sin(phase);
    }
  }

  const gain = spec.gain ?? 0.55;
  const out = new Float32Array(n);
  let peak = 0;
  let sumSq = 0;
  const noiseAmp = spec.noise && spec.noise > 0 ? spec.noise : 0; // 绝对均匀噪声半幅
  const rand = noiseAmp > 0 ? rng(spec.seed ?? 12345) : null;
  for (let i = 0; i < n; i++) {
    let v = mix[i] * gain;
    if (rand) v += (rand() * 2 - 1) * noiseAmp;
    out[i] = v;
    const av = Math.abs(v);
    if (av > peak) peak = av;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / n);

  // 真值表：每 5 ms 一帧（与追踪帧步长可比，验证时按追踪时刻插值比对）
  const truthStep = 0.005;
  const truth: GroundTruthFrame[] = [];
  const nFrames = Math.floor(duration / truthStep) + 1;
  for (let fi = 0; fi < nFrames; fi++) {
    const t = fi * truthStep;
    const f: number[] = [];
    const a: number[] = [];
    for (const p of partials) {
      const env = envAt(p, t);
      f.push(p.f0 * (1 + p.glide * env));
      a.push(p.amp * velocity * env * gain);
    }
    truth.push({ t, f, a });
  }

  const truthParams = partials.map((p) => ({
    f0: p.f0,
    glide: p.glide,
    tau: p.tau,
    ampPeak: p.amp * velocity * gain,
    direction: (p.glide >= 0 ? 1 : -1) as 1 | -1,
  }));

  return { samples: out, sr, spec, truth, truthStep, truthParams, peak, rms };
}

/** 在真值表中取某时刻最近帧（或线性插值）的频率/振幅。 */
export function truthAt(rendered: RenderedGong, t: number): GroundTruthFrame {
  const step = rendered.truthStep;
  const idx = t / step;
  const i0 = Math.max(0, Math.min(rendered.truth.length - 1, Math.floor(idx)));
  const i1 = Math.min(rendered.truth.length - 1, i0 + 1);
  const u = idx - Math.floor(idx);
  const a = rendered.truth[i0];
  const b = rendered.truth[i1];
  return {
    t,
    f: a.f.map((fv, j) => fv + (b.f[j] - fv) * u),
    a: a.a.map((av, j) => av + (b.a[j] - av) * u),
  };
}

/* ------------------------------------------------------------------ */
/* 测试语料：按题目要求变换方向 / 强弱 / 衰减快慢 / 力度，并包含近拍分音 */
/* ------------------------------------------------------------------ */

export interface CorpusCase {
  id: string;
  description: string;
  spec: GongSpec;
  /** 该用例中需要重点验收的分音索引（默认全部） */
  focus?: number[];
  /**
   * 是否为严格验收用例（默认 true，适用 5 音分 / 10% 闸门）。
   * false 表示“能力下限应力件”：参数极端到接近物理分辨极限，
   * 只要求方向/f0 达标、系数误差放宽，结果单独报告，不阻塞主验收。
   */
  strict?: boolean;
  /** 非严格用例的系数误差闸门（默认 0.30） */
  glideGate?: number;
}

/**
 * 构造一面“虎音锣”风格的标准锣：基频约 196 Hz（G3），
 * 分音为近似非谐和列（真实锣的分音比不是整数倍），
 * 其中第 3、4 分音频率接近（相差 ~7 Hz），制造拍打。
 */
export function makeHuyinGong(overrides: Partial<GongSpec> & { id?: string } = {}): CorpusCase {
  const glideScale = overrides.partials ? 1 : 1;
  void glideScale;
  const partials: PartialSpec[] = [
    { f0: 196.0, amp: 1.0, tau: 2.6, glide: 0.018 },            // 基音，主滑音
    { f0: 392.5, amp: 0.62, tau: 2.1, glide: 0.016 },           // ~2x
    { f0: 587.0, amp: 0.40, tau: 1.7, glide: 0.014 },          // ~3x
    { f0: 594.2, amp: 0.34, tau: 1.55, glide: 0.013 },          // 与上一个只差 7.2 Hz → 拍打
    { f0: 786.0, amp: 0.24, tau: 1.3, glide: 0.012 },           // ~4x
    { f0: 1046.0, amp: 0.15, tau: 1.0, glide: 0.010 },
    { f0: 1318.0, amp: 0.09, tau: 0.8, glide: 0.009 },
  ];
  const spec: GongSpec = {
    type: 'huyin',
    sr: 44100,
    duration: 4.0,
    velocity: 1.0,
    partials,
    noise: 0.006,
    seed: 7,
    gain: 0.55,
    ...overrides,
  };
  return {
    id: overrides.id ?? 'huyin-standard',
    description: '虎音锣标准件：下滑、中等滑强、近拍分音对',
    spec,
    focus: [0, 1, 2, 3, 4],
  };
}

/** 奉锣风格：上翘（glide 为负），基频更高（约 330 Hz），衰减更快。 */
export function makeFengGong(overrides: Partial<GongSpec> & { id?: string } = {}): CorpusCase {
  const partials: PartialSpec[] = [
    { f0: 329.6, amp: 1.0, tau: 1.5, glide: -0.022 },
    { f0: 661.0, amp: 0.55, tau: 1.2, glide: -0.020 },
    { f0: 988.0, amp: 0.34, tau: 0.95, glide: -0.017 },
    { f0: 997.5, amp: 0.30, tau: 0.85, glide: -0.016 },  // 近拍对，差 9.5 Hz
    { f0: 1320.0, amp: 0.20, tau: 0.7, glide: -0.014 },
    { f0: 1760.0, amp: 0.11, tau: 0.55, glide: -0.012 },
  ];
  const spec: GongSpec = {
    type: 'feng',
    sr: 44100,
    duration: 3.2,
    velocity: 1.0,
    partials,
    noise: 0.007,
    seed: 21,
    gain: 0.55,
    ...overrides,
  };
  return {
    id: overrides.id ?? 'feng-standard',
    description: '奉锣标准件：上翘、滑强较大、衰减较快、近拍对',
    spec,
    focus: [0, 1, 2, 3, 4],
  };
}

/** 生成完整验收语料：方向 × 强弱 × 衰减 × 力度 的组合，外加近拍/尾巴压力用例。 */
export function buildCorpus(): CorpusCase[] {
  const cases: CorpusCase[] = [];

  // 1) 虎音（下滑）× 三种滑强（弱档 g≈0.009，峰值滑幅约 15 音分，
  //    仍属很弱的滑音；中档 0.016≈27 音分；强档 0.030≈51 音分，
  //    覆盖真实虎音锣常见滑幅区间的下中段）。
  //    弱档把 587/594 近拍对拉开到 587/612（25Hz），使该档专注
  //    系数精度；近拍分离由中/强档（7.2Hz）与 close-beat 专件（3.5Hz）覆盖。
  for (const [label, g] of [['weak', 0.009], ['mid', 0.016], ['strong', 0.030]] as const) {
    const c = makeHuyinGong({ id: `huyin-glide-${label}`, seed: 100 + g * 1000 });
    c.description = `虎音锣下滑，滑强 ${label}（g=${g}）`;
    c.spec.partials = c.spec.partials.map((p, j) => ({ ...p, glide: g * (1 - 0.08 * j) }));
    if (label === 'weak') c.spec.partials[3] = { ...c.spec.partials[3], f0: 612.0 };
    cases.push(c);
  }

  // 2) 奉锣（上滑）× 三种滑强（弱档同样拉开 988/997.5 近拍对到 988/1012）
  for (const [label, g] of [['weak', -0.009], ['mid', -0.018], ['strong', -0.032]] as const) {
    const c = makeFengGong({ id: `feng-glide-${label}`, seed: 200 + Math.abs(g) * 1000 });
    c.description = `奉锣上翘，滑强 ${label}（g=${g}）`;
    c.spec.partials = c.spec.partials.map((p, j) => ({ ...p, glide: g * (1 - 0.08 * j) }));
    if (label === 'weak') c.spec.partials[3] = { ...c.spec.partials[3], f0: 1012.0 };
    cases.push(c);
  }

  // 2b) 极限弱滑音应力件：g=0.004（全程滑幅仅 ~7 音分）叠加 7Hz 近拍
  //     与长衰减尾，接近单帧频率估计的分辨极限；作为能力下限单独报告。
  {
    const ultra = makeHuyinGong({ id: 'huyin-ultra-weak-stress', seed: 909 });
    ultra.description = '极限弱滑音应力件（g≈0.004，滑幅<8音分 + 7Hz近拍 + 长尾）：能力下限探测';
    ultra.strict = false;
    ultra.glideGate = 0.30;
    ultra.spec.noise = 0.004;
    ultra.spec.partials = ultra.spec.partials.map((p, j) => ({
      ...p,
      glide: 0.004 * (1 - 0.08 * j),
    }));
    cases.push(ultra);
  }

  // 3) 衰减快慢
  const fast = makeHuyinGong({ id: 'huyin-fast-decay', seed: 301 });
  fast.description = '虎音锣，衰减快（tau 减半，尾巴短）';
  fast.spec.partials = fast.spec.partials.map((p) => ({ ...p, tau: p.tau * 0.45 }));
  cases.push(fast);

  const slow = makeFengGong({ id: 'feng-slow-decay', seed: 302 });
  slow.description = '奉锣，衰减慢（tau 加倍，长尾巴）';
  slow.spec.partials = slow.spec.partials.map((p) => ({ ...p, tau: p.tau * 2.2 }));
  slow.spec.duration = 6.0;
  cases.push(slow);

  // 4) 近拍分音极端对：只差 3.5 Hz、振幅接近、且两者滑音方向相反（最难）
  const beatHard: CorpusCase = {
    id: 'close-beat-opposite-glide',
    description: '近拍对（差 3.5Hz）+ 两音滑向相反，考验分离与方向判读',
    spec: {
      type: 'custom-beat',
      sr: 44100,
      duration: 4.5,
      velocity: 1,
      noise: 0.005,
      seed: 404,
      gain: 0.55,
      partials: [
        { f0: 220.0, amp: 1.0, tau: 2.8, glide: 0.015 },
        { f0: 440.0, amp: 0.5, tau: 2.2, glide: 0.012 },
        { f0: 880.0, amp: 0.42, tau: 2.0, glide: 0.020 },
        { f0: 883.5, amp: 0.40, tau: 1.9, glide: -0.018 }, // 与上一个差 3.5Hz，方向相反
        { f0: 1320.0, amp: 0.18, tau: 1.2, glide: 0.01 },
      ],
    },
    focus: [0, 1, 2, 3],
  };
  cases.push(beatHard);

  // 5) 尾巴压力：很长很弱的尾巴 + 稍高噪声，拟合必须不被带偏
  const tailStress = makeHuyinGong({ id: 'tail-stress', seed: 505 });
  tailStress.description = '长弱尾巴 + 噪声，尾部帧不得污染拟合';
  tailStress.spec.duration = 7.0;
  tailStress.spec.noise = 0.02;
  tailStress.spec.partials = tailStress.spec.partials.map((p) => ({
    ...p,
    tau: p.tau * 1.8,
    glide: 0.014,
  }));
  cases.push(tailStress);

  // 6) 极轻敲 + 极重敲（力度一致性配对用例的基础件）
  const lightBase = makeHuyinGong({ id: 'velocity-pair-base', seed: 606 });
  lightBase.description = '力度配对基准件（系数应与轻/重两次一致）';
  lightBase.spec.partials = lightBase.spec.partials.map((p) => ({ ...p, glide: 0.017 }));
  cases.push(lightBase);

  return cases;
}

/** 生成同一面锣的轻敲/重敲两次录音（系数真值完全相同，仅振幅电平不同）。 */
export function makeVelocityPair(base: CorpusCase): { light: RenderedGong; heavy: RenderedGong } {
  const lightSpec: GongSpec = { ...base.spec, velocity: 0.32, noise: 0.006, seed: (base.spec.seed ?? 1) + 1000 };
  const heavySpec: GongSpec = { ...base.spec, velocity: 1.7, noise: 0.006, seed: (base.spec.seed ?? 1) + 2000 };
  return { light: renderGong(lightSpec), heavy: renderGong(heavySpec) };
}
