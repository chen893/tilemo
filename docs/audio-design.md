# Tilemo（今天提了么）全链路音频设计与架构重构方案

> 适用端：微信小程序（`apps/miniprogram`）、Web（`apps/web`）、React Native（`apps/mobile`）、HarmonyOS（`apps/harmony`）
> 生成引擎：Volcengine `seed-audio-1.0`（`audio1.0` API）+ `ffmpeg` 二段母带处理与声学 QA

---

## 1. 现状盘点与核心痛点

在本次重构前，全项目音频存在明显的产品体验断层与工程隐患：

| 端 | 重构前实现 | 核心痛点 |
| --- | --- | --- |
| **小程序 (`apps/miniprogram`)** | `lib/audio.js` + `beep_high.wav` / `beep_low.wav`（90ms 880Hz/660Hz 合成正弦波，共 15.6 KB） | 1. 电子表蜂鸣音色刺耳冰冷，公共场合外放尴尬；<br>2. 仅覆盖收/放两态，准备倒计时、多组切换、整轮完成全部静音，闭眼无法感知起止；<br>3. 暂停、提前结束、弹窗关闭、切后台（`onHide`）及系统来电中断（`onAudioInterruptionBegin`）均未立即止音；<br>4. 多轨未做互斥止音，连续触发可能重叠；单轨出错无熔断与事件解绑；`player.js` 快照旧偏好导致开关变动滞后。 |
| **Web (`apps/web`)** | `Metronome.tsx` 每次用 `OscillatorNode` 现拼 880Hz/660Hz 70ms 正弦波 | 纯振荡器电子味重、与移动端听感割裂；未对 `suspended` 的 `AudioContext` 主动 `resume()`；切后台（`visibilitychange`）与暂停未止音；缺少倒计时/组完成/整轮完成提示。 |
| **Mobile (`apps/mobile`)** | `Metronome.tsx` 直接用 `expo-av` 加载双 WAV | 同样仅有双蜂鸣、缺完整训练闭环点位；未在 `AppState` 切后台、暂停、提前结束时 `stopAsync()`。 |
| **Harmony (`apps/harmony`)** | `Index.ets` 用 `SoundPool` 加载双 WAV | 同上，缺全套温润自然音色与完整训练节点提示。 |

---

## 2. 产品听觉定位与声学世界观

「今天提了么」是一款面向办公间隙、通勤、睡前等私密/半公开场景的盆底肌节拍陪练应用。音频体验确立四项原则：

1. **温润有机，彻底去电子味**：全套音效统一采用**近场干声木质马林巴 / 暖玫瑰木敲击 / 柔和颂钵清铃**声学世界观，经 `55 Hz` 高通去低频直流与 `9.5 kHz` 柔和低通去毛刺，即使在安静办公区轻放也像一条温和优雅的系统提示，不刺耳、不尴尬。
2. **闭眼 1 秒辨动作（音高 + 音色双维度拉大区分）**：
   - **收紧 (`contract`)**：清亮微扬的中高音木质马林巴单音（主频 ~580 Hz，频谱质心 ~678 Hz），起音利落，听觉隐喻为「呼气 · 向上轻提」。
   - **放松 (`relax`)**：低沉圆润的低音木质马林巴单音（主频 ~160 Hz，频谱质心 ~214 Hz），起音更柔缓，听觉隐喻为「吸气 · 彻底沉降」。
   - 两者基频拉开近两个八度，闭眼训练零误判。
3. **节律完整但极度克制**：仅在状态跃迁的瞬间发声，呼吸保持期间留白给身体感知；绝不播每秒读秒嘀嗒、绝不播惩罚/失败音、绝不加常驻背景音乐（保持 `mixWithOther: true`，与用户正在收听的音乐/播客和平共存）。
4. **多端同源资产与严格主包预算**：全端统一使用同一套 6 轨 `24 kHz / 单声道 / 48 kbps CBR / 无 ID3v2` MP3 资产，**全套总计仅 24.05 KB（24,624 字节）**，相比原双 WAV（15.59 KB）仅净增 8.46 KB，占微信小程序 2 MB 主包上限约 1.2%。

---

## 3. 全项目音效点位与静音边界清单

### 3.1 发声点位（6 轨）

| Cue ID | 触发时机 | 声学与情绪设计 | 实测时长 | 文件体积 | 峰值 / 均值响度 | 运行时增益 |
| --- | --- | --- | --- | --- | --- | --- |
| `prep_tick` | 准备倒计时 `3 → 2 → 1` 每次跳动（自动去重 `open` + `runPrep(3)` 双发射） | 温润哑光玫瑰木轻敲，建立安静的起跑节拍 | `0.18s` | `1,632 B` (1.59 KB) | `-5.0 / -19.4 dB` | `0.58` |
| `contract` | 进入 `contract`（收紧/上提）阶段 | 暖亮中高音木质马林巴轻敲，微扬聚拢感 | `0.38s` | `2,784 B` (2.72 KB) | `-2.9 / -10.3 dB` | `0.80` |
| `relax` | 进入 `relax`（放松/放下）阶段 | 深暖低音木质马林巴轻叹，舒展沉降感 | `0.48s` | `3,360 B` (3.28 KB) | `-3.5 / -12.8 dB` | `0.74` |
| `set_complete` | 多组方案（`sets > 1`）完成一组并进入下一组首拍（替代当拍 `contract` 避免重叠） | 柔和温暖的双音上行木琴轻响，明确段落感 | `0.80s` | `5,376 B` (5.25 KB) | `-3.2 / -10.8 dB` | `0.78` |
| `session_complete` | 整轮训练完整达成进入 `done` 阶段 | 温润治愈的三音上升木琴 + 轻铃收尾，温柔肯定 | `1.56s` | `9,840 B` (9.61 KB) | `-2.6 / -13.9 dB` | `0.84` |
| `toggle_soft` | 训练暂停后点击继续、或在设置页将声音开关由关切开时的即时试听确认 | 极轻温润木键轻触，克制不打扰 | `0.18s` | `1,632 B` (1.59 KB) | `-5.9 / -14.8 dB` | `0.50` |
| **合计** | **全套 6 轨** | **统一木质马林巴 + 轻铃声学世界观** | **3.58s** | **24,624 B (24.05 KB)** | **-5.9 ~ -2.6 dB** | — |

### 3.2 刻意保持静音的场景

- **收紧/放松保持期间的每秒读秒（`remaining` 递减）**：静默留白，避免每秒滴答造成焦虑。
- **暂停动作本身**：点击暂停或切后台时**立即止音（`stopAll`）**，不额外发声。
- **提前结束 / 取消准备**：立即止音，不播失败或惩罚音效。
- **常规页面浏览与交互**：首页、方案列表、热力图翻月/选日、底部 Tab 切换、隐私/设置页常规开关（除开启声音时的轻柔试听外）全部保持绝对静音。
- **声音偏好关闭（`sound: false`）**：全程静音且不触发预加载，零音频上下文创建。

---

## 4. 音频引擎架构重构方案

### 4.1 统一状态机事件路由（Cue Tracker）

为避免页面/组件层散落重复的相变判断（并最小化与并行分支对 `player.js` 的改动冲突），在音频模块内聚状态机映射器（`createCueTracker()` / `resolveMetroCue()`）：

- **去重保护**：`Metro.open()` 会连续对 `prepN = 3` 发射两次快照；Tracker 记录 `lastPrepN`，确保 `3 / 2 / 1` 各仅触发 1 次 `prep_tick`。
- **动作语义分流**：
  - `prep`：`prepN` 变化 → `{ action: "play", cue: "prep_tick" }`
  - `breath + running`：
    - `paused -> running` 恢复瞬间 → `{ action: "play", cue: "toggle_soft" }`（保留 `lastPhase`，不重复播当前阶段的收/放音）
    - `setIdx > lastSetIdx`（多组方案跨组） → `{ action: "play", cue: "set_complete" }`（同时同步 `lastPhase = s.phase`，避免与 `contract` 叠音）
    - `phase !== lastPhase` → `{ action: "play", cue: s.phase }`（`contract` / `relax`）
  - `breath + paused` → `{ action: "stop" }`（立即止音）
  - `done`（首次进入且前一阶段为 `breath`）→ `{ action: "play", cue: "session_complete" }`
  - `idle` → `{ action: "stop" }` 并重置追踪状态

### 4.2 微信小程序音频引擎（`apps/miniprogram/lib/audio.js`）

- **懒加载 + 训练会话预加载**：应用冷启动不创建任何音频实例；`player.start()` 且 `devicePrefs.sound === true` 时调用 `audio.preload()` 预创建并挂载核心训练音轨，消除首拍延迟。
- **每 Cue 复用槽位 + 单声道互斥（Choke Group）**：全套最多复用 6 个 `InnerAudioContext`；播放新 Cue 前先 `stop()` 当前活跃槽位，同 Cue 复播执行 `stop()` + 安全 `seek(0)` + `play()`，杜绝多音轨重叠爆音与重复 `createInnerAudioContext` 导致的原生实例耗尽。
- **统一偏好联动**：通过 `appStore.getState().devicePrefs.sound` 实时判定声音开关（同时保留显式 `enabled` 参数覆盖）；关闭声音或收到 `sound: false` 时立即 `stopAll()`，彻底解决旧版快照滞后问题。
- **前后台与系统音频打断保护**：
  - 统一注册 `wx.onAudioInterruptionBegin` / `wx.onAudioInterruptionEnd` 与 `wx.onHide` / `wx.onShow`（具名回调，避免重复注册）。
  - 切后台或系统来电中断时立即 `stopAll()` 并置 `interrupted = true`；恢复前台后解除阻断但不补播过期提示音。
  - `app.js` 的 `onHide` 与页面/组件卸载均触发止音或清理。
- **单轨故障熔断与彻底销毁**：
  - 任一 `InnerAudioContext` 创建抛错或触发 `onError`，仅熔断并销毁该单轨槽位，绝不抛错阻断 `Metro` 节拍推进；宿主缺少 `wx.createInnerAudioContext` 时全局静默降级。
  - `dispose()` 逐一解绑 `offError` / `offEnded` / `offStop`、调用 `stop()` + `destroy()`，并注销全部 `wx.off*` 全局监听，确保零实例泄漏与零监听器泄漏。

### 4.3 Web 端音频引擎（`apps/web/src/audio/engine.ts`）

- 使用与小程序完全同源的 `/audio/*.mp3`（位于 `apps/web/public/audio/`），移除旧的 `OscillatorNode` 电子蜂鸣合成。
- 基于 `AudioContext` + `masterGain`（及可选 `DynamicsCompressorNode` 特性检测）解码缓存 `AudioBuffer`（`decodeAudioData` 兼容回调与 Promise 双签名，且先 `slice(0)` 拷贝缓冲）。
- 播放前停止并断开上一个 `AudioBufferSourceNode`（单音互斥 + `onended` 自动 `disconnect()`）。
- 首次用户手势时自动 `resume()` 挂起的上下文；监听 `document.visibilitychange` 切后台立即 `stopAll()`；组件卸载调用 `dispose()` 关闭 `AudioContext` 并清理监听；解码/网络失败静默降级。

### 4.4 Mobile 端与 Harmony 端统一接入

- **Mobile (`apps/mobile/src/audio/engine.ts`)**：基于 `expo-av` 封装独立音频管理器，预加载 6 轨 MP3、`playsInSilentModeIOS: true`、单音互斥、监听 `AppState` 切后台立即 `stopAll()`、组件卸载全量 `unloadAsync()`。
- **Harmony (`apps/harmony/entry/src/main/resources/rawfile/audio/` & `Index.ets`)**：同步替换为同源 6 轨 MP3，`SoundPool` 扩展装载全部训练提示音并在暂停/切后台时立即止音。

---

## 5. 资产离线生产与声学 QA 流程

1. 调用本地 `volc_audio.py --version 1.0`（模型 `seed-audio-1.0`）生成 44.1 kHz 无损 WAV 原始母带（原始母带与 `.api.json` 均仅落盘于会话临时目录，严禁提交进 Git 仓库）。
2. 使用 `ffmpeg` 执行二段母带处理：
   - **Pass 1**：按波形包络精确裁剪起音前静音与多余尾音、`55 Hz` 高通 + `9.5 kHz` 柔和低通滤波（`session_complete` 采用保调 `atempo=1.25` 收紧节奏至 `1.56s`）。
   - **Pass 2**：等功率正弦曲线（`qsin`）微淡入 + 柔和淡出、实测峰值归一化至目标余量区间（`-5.9 ~ -2.6 dB`）、安全限制器防削波，编码为 `24 kHz / mono / 48 kbps CBR / -map_metadata -1 -id3v2_version 0` MP3。
3. **Fail-Closed 声学 QA**：逐轨执行 `ffmpeg -xerror` 全量解码校验、`ffprobe` 格式与时长核验、`volumedetect` 响度边界断言及人耳试听复核，确认无底噪、无咔哒声、无杂音人声、且 `contract` 与 `relax` 听觉区分清晰。
