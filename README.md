# 锣音工坊 · 京剧锣鼓滑音分析与锤锣建议

从一声锣的录音里算出**滑音规律**，并告诉锣匠下一锤该敲锣心还是紧锣边。

京剧锣鼓里，大锣/小锣的一锣不是平的：虎音锣越响音越高、衰减时音往下滑；奉锣反过来往上翘。老鼓师讲究"滑得干净、滑多少、滑多快"，老匠人靠一锤锤调锣面来控制——**锣心敲多了滑得多，锣边敲紧了滑得少**。本工具把这套经验变成可测量、可复现的分析。

![tech](https://img.shields.io/badge/TypeScript-5.x-3178c6) ![verify](https://img.shields.io/badge/acceptance-10%2F10%20pass-6fae86)

---

## 它做什么

对一段锣声录音：

1. **找分音、逐时刻追踪**：贪心减谱发现主要分音种子（近拍分音可先后独立发现），逐帧用可分离最小二乘 + 有界二次模式搜索精修每个分音的瞬时频率与振幅，帧间线性外推保持轨道身份；近拍合并区自动标记不可信帧。
2. **拟合频率–振幅关系**：每个分音的振幅包络用高崩溃点 Theil-Sen 稳健回归归一化到敲击峰值尺度 `x∈[0,1]`，再稳健拟合
   `f(t) = f₀ · (1 + g · x(t))`。
   - `f₀`：振幅趋近于零时的**本来音高**（截距）；
   - `g`：**滑音强弱系数**（斜率/截距，无量纲）；`g>0` 为下滑（虎音锣），`g<0` 为上翘（奉锣）；
   - 归一化使 `g` 不随录音增益、分析窗长、轻敲/重敲力度变化。
3. **多力度互证**：同一面锣的轻敲、重敲分别分析后按 `f₀` 对齐融合，系数应一致（相对极差 ≤15% 给一致性提示）。
4. **锤锣建议**：与目标锣型（虎音锣 / 奉锣 / 大锣苏锣 / 小锣）的工艺区间比较，确定性输出：
   - 滑量不足且方向对 → **锣心再敲**（给出 Δg 与起手锤数区间）；
   - 滑量过大且方向对 → **锣边再紧**（沿外缘等距收锤）；
   - 方向相反 → 提示应力分布颠倒、先复查锣型/录音归属，不要盲目加锤；
   - 落在区间 → 合格维持，可配唱腔试。

## 四个页面

| 页面 | 职责 | 运行位置 |
|---|---|---|
| **① 录音导入** | 文件拖入/选择（WAV/MP3/M4A/OGG…）、麦克风录制、一键生成内置合成测试锣声、轻/重力度配对、力度标签与互证勾选、批量分析 | 主线程 UI |
| **② 分音追踪** | 播放录音时**逐时刻分音追踪跑在 AudioWorklet**（`StreamingTracker` 同核心），Canvas 实时绘制各分音频率轨迹；可叠加 Worker 离线高精度轨道；轨道表跳转拟合 | **AudioWorklet**（实时） |
| **③ 滑音拟合** | 每个分音的 f–x 散点 + 稳健拟合直线、f₀/音名、g/方向、总滑幅（音分）、τ、R²、残差；全分音结果表 | **Web Worker**（`analyze.worker.ts`） |
| **④ 锤锣建议** | 锣型卡片选择、多录音勾选融合、判定卡片、系数量表与多次系数对比条、锣面锤位 SVG 动效、一致性/质量警示、全分音融合表 | 主线程 TypeScript |

> 音频与分析全部在本机浏览器内完成，不上传任何数据。AudioWorklet 要求通过 http(s) 服务访问（`npm run dev` / `npm run preview`），不能直接双击 `file://` 打开 `dist/index.html`。

## 快速开始

```bash
npm install
npm run dev        # 开发：先打包 AudioWorklet，再启动 Vite（默认 http://localhost:5173）
```

其它脚本：

```bash
npm run build        # 打包 Worklet(esbuild→public/worklet) + tsc 类型检查 + Vite 生产构建(dist/)
npm run preview      # 预览生产构建（默认 http://localhost:4173）
npm run typecheck    # 仅 TypeScript 类型检查（src）
npm run verify       # 运行 DSP 验收脚本（tsx 直接跑 TS）
npm run verify:report# 同上，并写出 test/acceptance-report.json
node test/browser-smoke.mjs   # 可选：Playwright + 系统 Chrome 端到端冒烟（需先 npm run preview）
```

浏览器冒烟默认连接 `http://localhost:4199`（可用 `BASE=http://localhost:4200 node test/browser-smoke.mjs` 指向 dev），使用系统 Chrome（`playwright-core` 已在依赖中，不下载浏览器）。

## 验收：自造锣声 + 逐时刻真值

题目要求"拿来测的锣声自己造，滑的方向、强弱、衰减快慢、敲击力度都换着来，每一刻的真实频率都要有答案可对"。

- 合成器 `src/dsp/gongSynth.ts` 用**瞬时频率积分**生成波形，保证每采样瞬时频率严格等于模型；同时每 5ms 输出一张真值表（每个分音的真实 `f(t)` 与振幅）。
- 语料 `buildCorpus()` 覆盖：虎音下滑 ×3 滑强、奉锣上翘 ×3 滑强、极限弱滑音应力件（g≈0.004）、快衰减、慢衰减长尾巴、**3.5Hz 反向近拍对**、7s 高底噪尾巴、轻敲(0.32)/重敲(1.70) 力度配对。
- `test/verify.ts` 用**与浏览器 Worker / AudioWorklet 完全相同的 `src/dsp` 核心**分析，并用匈牙利算法把拟合轨道与真值分音做轨迹级最优配对（近拍交叉也能正确认亲），逐项断言。

最近一次 `npm run verify` 结果（EXIT=0，10/10 项通过）：

| 判据（题目要求） | 实测 |
|---|---|
| 本来音高误差 ≤ 5 音分 | 严格语料 77 对匹配中**最大 1.31 音分** |
| 滑音强弱系数误差 ≤ 10% | 严格语料**最大 9.6%**（多数分音 <1%） |
| 上滑/下滑方向全部判对 | **0 个方向错误**（含 3.5Hz 反向近拍对） |
| 轻敲/重敲系数一致 | 7 个分音轻重相对差 0.0–1.9%，各自对真值 ≤1.5%；融合极差 spread=0.002 |
| 近拍分离（3.5Hz 反向拍打） | 通过：两轨轨迹中位误差 ~0.1–1.2 音分，f₀ 误差 ≤1.6 音分，g 误差 ≤4% |
| 长弱尾巴不污染拟合 | 7s + 1.2% 底噪用例全部通过（包络/拟合稳健剔除 + 不可信帧门控） |
| 一声锣分析 < 1 秒 | Node/tsx 墙钟**最大 875ms**（7s 长录音）；浏览器 Worker 实测 4s 锣 ≈ 510–525ms |
| AudioWorklet 流式同算法路径 | 128 采样块喂入 `StreamingTracker`：轨迹中位误差 0.07 音分，流式拟合 f₀ 最大误差 0.57 音分、g 最大误差 4.8% |

产物：`test/acceptance-report.json`（全量结构化指标）、`test/reports/per-frame-truth.csv`（虎音中滑强用例每个追踪帧的 `f_track / f_true / 音分误差 / 振幅`，即"每一刻的真实频率答案"）、`test/shots/`（浏览器 E2E 截图）。

浏览器端到端冒烟（真实 Chrome，生产构建）覆盖：生成合成锣声 → Worker 分析（页面显示 `f₀=196.00、g=+0.0160`，与真值一致）→ 拟合页图表 → 建议页判定 → 追踪页 AudioWorklet 实时帧（`t=1.32s · 7 条轨道 · 残差 4%`）→ 轻/重配对三录音融合，**全程零页面错误**。

## 架构

```
src/
├─ dsp/                     # 纯 TypeScript 信号核心（无 DOM，三端共用）
│  ├─ fft.ts                # radix-2 FFT、Hann 窗、抛物线插值、音分/分位数
│  ├─ gongSynth.ts          # 合成锣声 + 逐时刻真值 + 验收语料
│  ├─ tracker.ts            # discoverSeeds(贪心减谱 RELAX-lite) / refineComponent
│  │                        # (有界二次模式搜索) / refineFrame(顺序坐标精修)
│  │                        # / trackPartials(离线) / StreamingTracker(AudioWorklet)
│  ├─ fit.ts                # 包络归一化 + Theil-Sen 稳健直线 + 剔除精修
│  │                        # + fitGlide / fuseTakes 多力度融合
│  └─ analyze.ts            # analyzeRecording：追踪→拟合编排（Worker/验收共用入口）
├─ advice/gongTypes.ts      # 四种锣型工艺区间 + buildAdvice 锤法决策
├─ audio/audioUtils.ts      # 解码、AudioContext、播放、麦克风、Worklet 注册
├─ app/
│  ├─ store.ts              # 全局状态（Take/分析结果/页面/Toast）发布订阅
│  └─ analyzerClient.ts     # Web Worker Promise 客户端（样本复制后转移）
├─ worker/analyze.worker.ts # Web Worker：后台跑 analyzeRecording
├─ worklet/tracker.worklet.ts # AudioWorkletProcessor（esbuild 打包到 public/worklet/）
├─ ui/                      # 四个页面 + Canvas 图表 + DOM 辅助（TypeScript）
│  ├─ importPage.ts  trackPage.ts  fitPage.ts  advicePage.ts
│  ├─ charts.ts             # 波形 / 轨迹图(TrackChart) / f-x 散点 / 时间序列
│  └─ dom.ts
├─ main.ts                  # 外壳、标签导航、页面挂载/卸载（含重入保护）
└─ styles.css               # 深色青铜工坊主题（响应式）
test/
├─ verify.ts                # 验收断言（npm run verify）
├─ browser-smoke.mjs        # Playwright + 系统 Chrome E2E
├─ acceptance-report.json   # 最近一次验收报告
├─ reports/per-frame-truth.csv
└─ shots/                   # E2E 截图
public/worklet/tracker.worklet.js  # 由 npm run build:worklet 生成（勿手改）
```

**关键工程取舍**

- 追踪器时域精修**不加窗**（窗只用于 FFT 发现），LS 恢复的振幅即信号尺度，配合包络外推归一化，使 `g` 严格对齐合成真值且与力度/增益无关。
- 近拍分离：长窗贪心减谱先把 3.5–9Hz 的近拍对分别发现；逐帧顺序坐标精修 + 帧间预测保持身份；频率近到 ~1.1 倍窗分辨率、跳变、振幅崩溃的帧打 `bad` 标记，拟合与轨迹评判只使用可分辨帧（合并区物理上不可分辨，弃权而非编造）。
- 拟合用 Theil-Sen 中位斜率（崩溃点 ~29%）+ MAD 硬剔除 + 内点 OLS 精修，能抗近拍交叉后的成段高杠杆错误帧与长尾噪声。
- 性能：密帧 hop=1024（23ms）、常规帧 1 遍邻音扣除 + 1 轮二次搜索、首帧冷启动 2 遍；7s 长录音 Node 墙钟 < 0.9s，浏览器 4s 锣 Worker ≈ 0.5s。

## 使用与标定说明

- 内置合成锣声是**已知系数的标定/演示信号**，用于验证管线；导入真实录音时，建议：单支麦克风、距锣 0.5–1.5m、避免混响过重、完整收录敲击起音与衰减、一次只敲一声。
- 建议页的四种锣型 `|g|` 区间（虎音 0.010–0.028、奉锣 0.008–0.022、大锣 0.005–0.016、小锣 0.004–0.014）与"每锤约改变 0.001–0.002 系数"的锤数映射是**传统工艺经验的起手标定值**，应按锣厂的锣径、壁厚、合金与师傅习惯校准；工具输出的核心是实测 `f₀/g/方向/一致性` 与调整方向，锤数仅为起始参考，每轮补锤后重新录音验证。
- 真实锣的分音比是非谐和的，工具按各自 `f₀` 独立拟合，不依赖整数倍谐波假设。
