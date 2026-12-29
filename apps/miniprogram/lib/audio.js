// Tilemo 小程序音频引擎：
// 1. 统一管理 6 轨经 audio1.0 生成并母带处理的温润自然木质/轻铃 MP3 音效（总计 24.05 KB）；
// 2. 懒加载 + 训练会话预加载，按 Cue 槽位复用 InnerAudioContext，避免原生实例耗尽；
// 3. 单声道互斥（Choke Group）防多音轨重叠爆音，同音复播 stop + seek(0) 保障低延迟；
// 4. 实时联动 app-store 本机设备偏好（devicePrefs.sound），声音关闭时不创建实例且立即止音；
// 5. 监听前后台切换与系统音频中断（onAudioInterruptionBegin / onHide），切后台或暂停立即止音；
// 6. 单轨出错熔断并静默降级，dispose() 彻底销毁实例并解绑全部事件监听，杜绝内存与监听器泄漏。

var CUE_SPECS = {
  prep_tick: {
    id: "prep_tick",
    src: "/assets/audio/prep_tick.mp3",
    volume: 0.58,
    preload: true
  },
  contract: {
    id: "contract",
    src: "/assets/audio/contract.mp3",
    volume: 0.80,
    preload: true
  },
  relax: {
    id: "relax",
    src: "/assets/audio/relax.mp3",
    volume: 0.74,
    preload: true
  },
  set_complete: {
    id: "set_complete",
    src: "/assets/audio/set_complete.mp3",
    volume: 0.78,
    preload: true
  },
  session_complete: {
    id: "session_complete",
    src: "/assets/audio/session_complete.mp3",
    volume: 0.84,
    preload: true
  },
  toggle_soft: {
    id: "toggle_soft",
    src: "/assets/audio/toggle_soft.mp3",
    volume: 0.50,
    preload: false
  }
};

var CUE_IDS = [
  "prep_tick",
  "contract",
  "relax",
  "set_complete",
  "session_complete",
  "toggle_soft"
];

var PRELOAD_CUES = [
  "prep_tick",
  "contract",
  "relax",
  "set_complete",
  "session_complete"
];

var entries = Object.create(null);
var activeCue = "";
var optionConfigured = false;
var hostUnsupported = false;
var appHidden = false;
var audioInterrupted = false;
var listenersBound = false;

function isPlaybackBlocked() {
  return appHidden || audioInterrupted;
}

function safeCall(fn) {
  try {
    return fn();
  } catch (e) {
    return undefined;
  }
}

function getAppStoreSoundPreference() {
  try {
    var appStore = require("../utils/app-store");
    if (appStore && typeof appStore.getState === "function") {
      var st = appStore.getState();
      if (st && st.devicePrefs && typeof st.devicePrefs.sound === "boolean") {
        return st.devicePrefs.sound;
      }
    }
    if (appStore && typeof appStore.getStore === "function") {
      var settings = appStore.getStore().getSettings();
      if (settings && typeof settings.sound === "boolean") {
        return settings.sound;
      }
    }
  } catch (e) {
    // 独立单元测试或模块未就绪时默认为开启，由调用方显式传参或兜底控制
  }
  return true;
}

function isSoundEnabled(opts) {
  if (opts && typeof opts.enabled === "boolean") {
    return opts.enabled;
  }
  return getAppStoreSoundPreference();
}

function onInterruptBegin() {
  audioInterrupted = true;
  stopAll();
}

function onInterruptEnd() {
  audioInterrupted = false;
}

function onAppHide() {
  appHidden = true;
  stopAll();
}

function onAppShow() {
  appHidden = false;
}

function bindLifecycleListeners() {
  if (listenersBound) return;
  if (typeof wx === "undefined" || !wx) return;
  listenersBound = true;
  if (typeof wx.onAudioInterruptionBegin === "function") {
    safeCall(function () { wx.onAudioInterruptionBegin(onInterruptBegin); });
  }
  if (typeof wx.onAudioInterruptionEnd === "function") {
    safeCall(function () { wx.onAudioInterruptionEnd(onInterruptEnd); });
  }
  if (typeof wx.onHide === "function") {
    safeCall(function () { wx.onHide(onAppHide); });
  }
  if (typeof wx.onShow === "function") {
    safeCall(function () { wx.onShow(onAppShow); });
  }
}

function unbindLifecycleListeners() {
  if (!listenersBound) return;
  listenersBound = false;
  if (typeof wx === "undefined" || !wx) return;
  if (typeof wx.offAudioInterruptionBegin === "function") {
    safeCall(function () { wx.offAudioInterruptionBegin(onInterruptBegin); });
  }
  if (typeof wx.offAudioInterruptionEnd === "function") {
    safeCall(function () { wx.offAudioInterruptionEnd(onInterruptEnd); });
  }
  if (typeof wx.offHide === "function") {
    safeCall(function () { wx.offHide(onAppHide); });
  }
  if (typeof wx.offShow === "function") {
    safeCall(function () { wx.offShow(onAppShow); });
  }
}

function configureAudioOption() {
  if (optionConfigured) return;
  if (typeof wx === "undefined" || !wx || typeof wx.setInnerAudioOption !== "function") return;
  optionConfigured = true;
  // iOS 静音键开启时仍遵循应用内声音开关，同时与音乐/播客柔和混音不强抢焦点。
  safeCall(function () {
    wx.setInnerAudioOption({ obeyMuteSwitch: false, mixWithOther: true });
  });
}

function destroyEntryContext(entry) {
  if (!entry || !entry.ctx) return;
  var ctx = entry.ctx;
  entry.ctx = null;
  entry.playing = false;
  if (entry.onError && typeof ctx.offError === "function") {
    safeCall(function () { ctx.offError(entry.onError); });
  }
  if (entry.onEnded && typeof ctx.offEnded === "function") {
    safeCall(function () { ctx.offEnded(entry.onEnded); });
  }
  if (entry.onStop && typeof ctx.offStop === "function") {
    safeCall(function () { ctx.offStop(entry.onStop); });
  }
  safeCall(function () {
    if (typeof ctx.stop === "function") ctx.stop();
  });
  safeCall(function () {
    if (typeof ctx.destroy === "function") ctx.destroy();
  });
}

function ensureEntry(cueId) {
  if (hostUnsupported) return null;
  var spec = CUE_SPECS[cueId];
  if (!spec) return null;

  var existing = entries[cueId];
  if (existing) {
    return existing.broken ? null : existing;
  }

  if (typeof wx === "undefined" || !wx || typeof wx.createInnerAudioContext !== "function") {
    hostUnsupported = true;
    return null;
  }

  bindLifecycleListeners();
  configureAudioOption();

  var ctx = null;
  try {
    ctx = wx.createInnerAudioContext({ useWebAudioImplement: false });
  } catch (e) {
    entries[cueId] = { ctx: null, broken: true, playing: false };
    return null;
  }

  if (!ctx) {
    entries[cueId] = { ctx: null, broken: true, playing: false };
    return null;
  }

  var entry = {
    id: cueId,
    ctx: ctx,
    volume: spec.volume,
    playing: false,
    broken: false,
    onError: null,
    onEnded: null,
    onStop: null
  };

  entry.onError = function () {
    entry.broken = true;
    entry.playing = false;
    if (activeCue === cueId) activeCue = "";
    destroyEntryContext(entry);
  };
  entry.onEnded = function () {
    entry.playing = false;
    if (activeCue === cueId) activeCue = "";
  };
  entry.onStop = function () {
    entry.playing = false;
    if (activeCue === cueId) activeCue = "";
  };

  try {
    ctx.src = spec.src;
    ctx.volume = spec.volume;
    if (typeof ctx.autoplay === "boolean") ctx.autoplay = false;
    if (typeof ctx.loop === "boolean") ctx.loop = false;
    if (typeof ctx.onError === "function") ctx.onError(entry.onError);
    if (typeof ctx.onEnded === "function") ctx.onEnded(entry.onEnded);
    if (typeof ctx.onStop === "function") ctx.onStop(entry.onStop);
  } catch (e) {
    entry.broken = true;
    destroyEntryContext(entry);
    entries[cueId] = entry;
    return null;
  }

  entries[cueId] = entry;
  return entry;
}

function stopAll() {
  activeCue = "";
  var keys = Object.keys(entries);
  for (var i = 0; i < keys.length; i++) {
    var entry = entries[keys[i]];
    if (!entry || !entry.ctx) continue;
    if (entry.playing) {
      entry.playing = false;
      safeCall(function () {
        if (typeof entry.ctx.stop === "function") entry.ctx.stop();
      });
    }
  }
}

function preload(cues, opts) {
  if (!isSoundEnabled(opts)) return false;
  if (hostUnsupported) return false;
  var list = Array.isArray(cues) && cues.length > 0 ? cues : PRELOAD_CUES;
  var loaded = 0;
  for (var i = 0; i < list.length; i++) {
    if (ensureEntry(list[i])) loaded += 1;
  }
  return loaded > 0;
}

// cueId: "prep_tick" | "contract" | "relax" | "set_complete" | "session_complete" | "toggle_soft"
function play(cueId, opts) {
  if (!CUE_SPECS[cueId]) return false;
  if (!isSoundEnabled(opts)) {
    stopAll();
    return false;
  }
  if (isPlaybackBlocked()) return false;

  var entry = ensureEntry(cueId);
  if (!entry || !entry.ctx || entry.broken) return false;

  // 单声道互斥：播放新提示音前立即停掉前一条活跃音轨，避免重叠爆音。
  stopAll();

  var ctx = entry.ctx;
  try {
    ctx.volume = entry.volume;
    if (typeof ctx.stop === "function") {
      safeCall(function () { ctx.stop(); });
    }
    if (typeof ctx.seek === "function") {
      safeCall(function () { ctx.seek(0); });
    }
    entry.playing = true;
    activeCue = cueId;
    ctx.play();
    return true;
  } catch (e) {
    entry.playing = false;
    activeCue = "";
    return false;
  }
}

function dispose() {
  stopAll();
  var keys = Object.keys(entries);
  for (var i = 0; i < keys.length; i++) {
    destroyEntryContext(entries[keys[i]]);
  }
  entries = Object.create(null);
  activeCue = "";
  optionConfigured = false;
  hostUnsupported = false;
  appHidden = false;
  audioInterrupted = false;
  unbindLifecycleListeners();
}

function handleAppHide() {
  onAppHide();
}

function handleAppShow() {
  onAppShow();
}

function getStats() {
  var keys = Object.keys(entries);
  var poolSize = 0;
  var brokenCues = [];
  for (var i = 0; i < keys.length; i++) {
    var entry = entries[keys[i]];
    if (!entry) continue;
    if (entry.ctx) poolSize += 1;
    if (entry.broken) brokenCues.push(keys[i]);
  }
  return {
    activeCue: activeCue,
    poolSize: poolSize,
    brokenCues: brokenCues,
    interrupted: isPlaybackBlocked(),
    appHidden: appHidden,
    audioInterrupted: audioInterrupted,
    hostUnsupported: hostUnsupported,
    listenersBound: listenersBound
  };
}

// 纯确定性状态机→音效事件路由，与 @tilemo/core AudioCueTracker 语义保持 1:1 一致。
function createCueTracker() {
  var prevStage = "";
  var prevState = "";
  var lastPrepN = null;
  var lastPhase = "";
  var lastSetIdx = 0;
  var donePlayed = false;

  function reset() {
    prevStage = "";
    prevState = "";
    lastPrepN = null;
    lastPhase = "";
    lastSetIdx = 0;
    donePlayed = false;
  }

  function next(snap) {
    if (!snap) return { type: "none" };

    if (snap.state === "idle") {
      var wasActive = prevState !== "" && prevState !== "idle";
      reset();
      return wasActive ? { type: "stop" } : { type: "none" };
    }

    if (snap.stage === "prep") {
      prevStage = "prep";
      prevState = snap.state;
      lastPhase = "";
      lastSetIdx = 0;
      donePlayed = false;
      if (snap.state === "prep" && snap.prepN > 0 && snap.prepN !== lastPrepN) {
        lastPrepN = snap.prepN;
        return { type: "play", cue: "prep_tick" };
      }
      return { type: "none" };
    }

    if (snap.stage === "breath") {
      if (snap.state === "paused") {
        var shouldStop = prevState === "running";
        prevStage = "breath";
        prevState = "paused";
        return shouldStop ? { type: "stop" } : { type: "none" };
      }

      if (snap.state === "running") {
        var resumedFromPause = prevStage === "breath" && prevState === "paused";
        prevStage = "breath";
        prevState = "running";
        lastPrepN = null;
        donePlayed = false;

        if (resumedFromPause) {
          return { type: "play", cue: "toggle_soft" };
        }

        var setIdx = typeof snap.setIdx === "number" ? snap.setIdx : 0;
        if (lastPhase !== "" && setIdx > lastSetIdx) {
          lastSetIdx = setIdx;
          lastPhase = snap.phase;
          return { type: "play", cue: "set_complete" };
        }

        if (snap.phase !== lastPhase) {
          lastSetIdx = setIdx;
          lastPhase = snap.phase;
          return { type: "play", cue: snap.phase };
        }
      }
      return { type: "none" };
    }

    if (snap.stage === "done") {
      var shouldCelebrate = !donePlayed && prevStage === "breath";
      prevStage = "done";
      prevState = snap.state;
      lastPhase = "";
      lastPrepN = null;
      donePlayed = true;
      return shouldCelebrate ? { type: "play", cue: "session_complete" } : { type: "none" };
    }

    return { type: "none" };
  }

  return {
    reset: reset,
    next: next
  };
}

module.exports = {
  CUE_SPECS: CUE_SPECS,
  CUE_IDS: CUE_IDS,
  PRELOAD_CUES: PRELOAD_CUES,
  preload: preload,
  play: play,
  stopAll: stopAll,
  dispose: dispose,
  handleAppHide: handleAppHide,
  handleAppShow: handleAppShow,
  createCueTracker: createCueTracker,
  getStats: getStats
};
