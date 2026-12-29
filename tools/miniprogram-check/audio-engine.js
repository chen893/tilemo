"use strict";

// 独立音频引擎与资产验证套件：
// 覆盖 6 轨音频资产完整性/包体预算、CueTracker 状态机路由、单声道互斥防重叠、
// app-store 偏好联动、切后台/系统音频打断止音、单轨故障熔断与 dispose 零泄漏。

const fs = require("fs");
const path = require("path");
const assert = require("node:assert/strict");
const { createCloudBridge, MINIPROGRAM_ROOT } = require("./cloud-bridge");

const REPO_ROOT = path.resolve(__dirname, "../..");
const CUE_FILES = [
  "prep_tick.mp3",
  "contract.mp3",
  "relax.mp3",
  "set_complete.mp3",
  "session_complete.mp3",
  "toggle_soft.mp3"
];
const PLATFORM_AUDIO_DIRS = [
  "apps/miniprogram/assets/audio",
  "apps/web/public/audio",
  "apps/mobile/assets/audio",
  "apps/harmony/entry/src/main/resources/rawfile/audio"
];

const tasks = [];
const results = [];
function check(name, fn) {
  tasks.push({ name, fn });
}

function createAudioMockWx() {
  const created = [];
  const optionsCalls = [];
  const globalListeners = {
    interruptBegin: new Set(),
    interruptEnd: new Set(),
    hide: new Set(),
    show: new Set()
  };

  function makeCtx() {
    const record = {
      src: "",
      volume: 1,
      autoplay: false,
      loop: false,
      playCount: 0,
      stopCount: 0,
      seekCalls: [],
      destroyed: false,
      errorHandlers: new Set(),
      endedHandlers: new Set(),
      stopHandlers: new Set()
    };
    const ctx = {
      get src() { return record.src; },
      set src(v) { record.src = v; },
      get volume() { return record.volume; },
      set volume(v) { record.volume = v; },
      get autoplay() { return record.autoplay; },
      set autoplay(v) { record.autoplay = v; },
      get loop() { return record.loop; },
      set loop(v) { record.loop = v; },
      play() { record.playCount += 1; },
      stop() {
        record.stopCount += 1;
        for (const fn of Array.from(record.stopHandlers)) fn();
      },
      seek(pos) { record.seekCalls.push(pos); },
      destroy() { record.destroyed = true; },
      onError(fn) { record.errorHandlers.add(fn); },
      offError(fn) { record.errorHandlers.delete(fn); },
      onEnded(fn) { record.endedHandlers.add(fn); },
      offEnded(fn) { record.endedHandlers.delete(fn); },
      onStop(fn) { record.stopHandlers.add(fn); },
      offStop(fn) { record.stopHandlers.delete(fn); },
      __record: record,
      __emitError(err) {
        for (const fn of Array.from(record.errorHandlers)) fn(err || { errCode: -1 });
      },
      __emitEnded() {
        for (const fn of Array.from(record.endedHandlers)) fn();
      }
    };
    created.push(ctx);
    return ctx;
  }

  const wxMock = {
    createInnerAudioContext: () => makeCtx(),
    setInnerAudioOption: (opts) => optionsCalls.push(opts),
    onAudioInterruptionBegin: (fn) => globalListeners.interruptBegin.add(fn),
    offAudioInterruptionBegin: (fn) => globalListeners.interruptBegin.delete(fn),
    onAudioInterruptionEnd: (fn) => globalListeners.interruptEnd.add(fn),
    offAudioInterruptionEnd: (fn) => globalListeners.interruptEnd.delete(fn),
    onHide: (fn) => globalListeners.hide.add(fn),
    offHide: (fn) => globalListeners.hide.delete(fn),
    onShow: (fn) => globalListeners.show.add(fn),
    offShow: (fn) => globalListeners.show.delete(fn)
  };

  return { wxMock, created, optionsCalls, globalListeners };
}

function loadFreshAudioModule() {
  const modPath = path.join(MINIPROGRAM_ROOT, "lib/audio.js");
  delete require.cache[require.resolve(modPath)];
  return require(modPath);
}

check("多端 6 轨 MP3 资产完整、无旧 WAV 残留且小程序总包体积 <= 40 KB", () => {
  let miniprogramTotal = 0;
  for (const relDir of PLATFORM_AUDIO_DIRS) {
    const absDir = path.join(REPO_ROOT, relDir);
    assert.ok(fs.existsSync(absDir), "缺少音频目录: " + relDir);
    assert.equal(fs.existsSync(path.join(absDir, "beep_high.wav")), false, relDir + " 仍有旧 beep_high.wav");
    assert.equal(fs.existsSync(path.join(absDir, "beep_low.wav")), false, relDir + " 仍有旧 beep_low.wav");

    for (const file of CUE_FILES) {
      const full = path.join(absDir, file);
      assert.ok(fs.existsSync(full), "缺少音效文件: " + relDir + "/" + file);
      const buf = fs.readFileSync(full);
      assert.ok(buf.length >= 512, "音效文件过小异常: " + relDir + "/" + file);
      // 校验 MP3 帧同步头（0xFF 0xE0 掩码，去除了 ID3v2）
      assert.equal(buf[0], 0xff, relDir + "/" + file + " 缺少 MP3 帧同步字节 0xFF");
      assert.equal(buf[1] & 0xe0, 0xe0, relDir + "/" + file + " 缺少 MP3 帧同步位");
      if (relDir === "apps/miniprogram/assets/audio") {
        miniprogramTotal += buf.length;
      }
    }
  }
  assert.ok(
    miniprogramTotal <= 40 * 1024,
    "小程序 6 轨音频总大小超过 40 KB 预算: " + miniprogramTotal + " bytes"
  );
});

check("CueTracker 状态机路由：倒计时去重、保持静音、多组切换、暂停止音、恢复轻音与完成庆祝", () => {
  const audio = loadFreshAudioModule();
  const tracker = audio.createCueTracker();

  // open() + runPrep(3) 双发射仅响一次
  assert.deepEqual(tracker.next({ stage: "prep", state: "prep", prepN: 3, phase: "contract", setIdx: 0 }), { type: "play", cue: "prep_tick" });
  assert.deepEqual(tracker.next({ stage: "prep", state: "prep", prepN: 3, phase: "contract", setIdx: 0 }), { type: "none" });
  assert.deepEqual(tracker.next({ stage: "prep", state: "prep", prepN: 2, phase: "contract", setIdx: 0 }), { type: "play", cue: "prep_tick" });
  assert.deepEqual(tracker.next({ stage: "prep", state: "prep", prepN: 1, phase: "contract", setIdx: 0 }), { type: "play", cue: "prep_tick" });

  // 进入首拍收紧 -> 保持读秒静音 -> 放松
  assert.deepEqual(tracker.next({ stage: "breath", state: "running", phase: "contract", remaining: 3, setIdx: 0 }), { type: "play", cue: "contract" });
  assert.deepEqual(tracker.next({ stage: "breath", state: "running", phase: "contract", remaining: 2, setIdx: 0 }), { type: "none" });
  assert.deepEqual(tracker.next({ stage: "breath", state: "running", phase: "relax", remaining: 3, setIdx: 0 }), { type: "play", cue: "relax" });

  // 暂停立即止音 -> 恢复仅播 toggle_soft 不重播 relax
  assert.deepEqual(tracker.next({ stage: "breath", state: "paused", phase: "relax", remaining: 2, setIdx: 0 }), { type: "stop" });
  assert.deepEqual(tracker.next({ stage: "breath", state: "running", phase: "relax", remaining: 2, setIdx: 0 }), { type: "play", cue: "toggle_soft" });
  assert.deepEqual(tracker.next({ stage: "breath", state: "running", phase: "relax", remaining: 1, setIdx: 0 }), { type: "none" });

  // 跨组进入下一组首拍播放 set_complete（避免与 contract 重叠）
  assert.deepEqual(tracker.next({ stage: "breath", state: "running", phase: "contract", remaining: 3, setIdx: 1 }), { type: "play", cue: "set_complete" });
  assert.deepEqual(tracker.next({ stage: "breath", state: "running", phase: "relax", remaining: 3, setIdx: 1 }), { type: "play", cue: "relax" });

  // 完成整轮仅播一次 session_complete
  assert.deepEqual(tracker.next({ stage: "done", state: "done", phase: "relax", remaining: 0, setIdx: 2 }), { type: "play", cue: "session_complete" });
  assert.deepEqual(tracker.next({ stage: "done", state: "done", phase: "relax", remaining: 0, setIdx: 2 }), { type: "none" });

  // 关闭返回 idle 止音
  assert.deepEqual(tracker.next({ stage: "done", state: "idle", phase: "relax", remaining: 0, setIdx: 2 }), { type: "stop" });
  assert.deepEqual(tracker.next({ stage: "done", state: "idle", phase: "relax", remaining: 0, setIdx: 2 }), { type: "none" });
});

check("预加载、单声道互斥防重叠、同音复播 seek(0) 与全局选项只设一次", () => {
  const prevWx = global.wx;
  const mock = createAudioMockWx();
  global.wx = mock.wxMock;
  try {
    const audio = loadFreshAudioModule();

    // 声音关闭时不创建任何实例
    assert.equal(audio.preload(null, { enabled: false }), false);
    assert.equal(mock.created.length, 0);

    // 声音开启时预加载 5 轨训练音效
    assert.equal(audio.preload(null, { enabled: true }), true);
    assert.equal(mock.created.length, 5);
    assert.equal(mock.optionsCalls.length, 1);
    assert.deepEqual(mock.optionsCalls[0], { obeyMuteSwitch: false, mixWithOther: true });

    // 播 contract -> 播 relax 时先停 contract，杜绝重叠
    assert.equal(audio.play("contract", { enabled: true }), true);
    const contractCtx = mock.created.find((c) => c.__record.src.endsWith("/contract.mp3"));
    const relaxCtx = mock.created.find((c) => c.__record.src.endsWith("/relax.mp3"));
    assert.equal(contractCtx.__record.playCount, 1);
    assert.equal(audio.getStats().activeCue, "contract");

    const contractStopsBefore = contractCtx.__record.stopCount;
    assert.equal(audio.play("relax", { enabled: true }), true);
    assert.ok(contractCtx.__record.stopCount > contractStopsBefore, "切音前应先停止上一条活跃音轨");
    assert.equal(relaxCtx.__record.playCount, 1);
    assert.deepEqual(relaxCtx.__record.seekCalls, [0]);

    // 再次播 relax 触发 stop + seek(0) + play
    assert.equal(audio.play("relax", { enabled: true }), true);
    assert.equal(relaxCtx.__record.playCount, 2);
    assert.deepEqual(relaxCtx.__record.seekCalls, [0, 0]);

    audio.dispose();
  } finally {
    global.wx = prevWx;
  }
});

check("切后台、系统音频打断立即止音，且单轨故障熔断不影响其余音轨", () => {
  const prevWx = global.wx;
  const mock = createAudioMockWx();
  global.wx = mock.wxMock;
  try {
    const audio = loadFreshAudioModule();
    audio.preload(null, { enabled: true });
    assert.equal(audio.play("contract", { enabled: true }), true);
    const contractCtx = mock.created.find((c) => c.__record.src.endsWith("/contract.mp3"));
    const stopsBeforeHide = contractCtx.__record.stopCount;

    // 模拟系统音频打断
    for (const fn of mock.globalListeners.interruptBegin) fn();
    assert.ok(contractCtx.__record.stopCount > stopsBeforeHide, "系统音频打断必须立即止音");
    assert.equal(audio.play("relax", { enabled: true }), false, "打断期间不得发声");

    // 打断恢复后可继续正常播放
    for (const fn of mock.globalListeners.interruptEnd) fn();
    assert.equal(audio.play("relax", { enabled: true }), true);

    // 模拟切后台与系统音频打断交叉：切后台期间打断结束不得提前放行播放
    audio.handleAppHide();
    assert.equal(audio.play("contract", { enabled: true }), false, "切后台期间不得发声");
    for (const fn of mock.globalListeners.interruptBegin) fn();
    for (const fn of mock.globalListeners.interruptEnd) fn();
    assert.equal(audio.getStats().appHidden, true, "打断结束后 appHidden 仍应为 true");
    assert.equal(audio.getStats().audioInterrupted, false, "打断结束后 audioInterrupted 应为 false");
    assert.equal(audio.play("contract", { enabled: true }), false, "应用仍在后台时打断结束不得提前恢复播放");
    audio.handleAppShow();
    assert.equal(audio.play("relax", { enabled: true }), true, "应用回到前台且无打断后应恢复播放");

    // 单轨 onError 熔断：仅销毁该故障音轨，其余音轨照常工作
    contractCtx.__emitError({ errCode: 10001 });
    assert.equal(contractCtx.__record.destroyed, true, "故障音轨实例应立即销毁");
    assert.equal(audio.play("contract", { enabled: true }), false, "已熔断音轨应静默跳过");
    assert.equal(audio.play("relax", { enabled: true }), true, "其余正常音轨不受单轨故障影响");

    // dispose 彻底清理实例与全部事件监听（零泄漏）
    audio.dispose();
    for (const ctx of mock.created) {
      assert.equal(ctx.__record.destroyed, true, "dispose 必须销毁所有 InnerAudioContext");
      assert.equal(ctx.__record.errorHandlers.size, 0, "dispose 必须解绑 onError");
      assert.equal(ctx.__record.endedHandlers.size, 0, "dispose 必须解绑 onEnded");
      assert.equal(ctx.__record.stopHandlers.size, 0, "dispose 必须解绑 onStop");
    }
    assert.equal(mock.globalListeners.interruptBegin.size, 0, "dispose 必须解绑 onAudioInterruptionBegin");
    assert.equal(mock.globalListeners.interruptEnd.size, 0, "dispose 必须解绑 onAudioInterruptionEnd");
    assert.equal(mock.globalListeners.hide.size, 0, "dispose 必须解绑 onHide");
    assert.equal(mock.globalListeners.show.size, 0, "dispose 必须解绑 onShow");
    assert.equal(audio.getStats().poolSize, 0);
  } finally {
    global.wx = prevWx;
  }
});

check("player 与 settings 全链路联动 app-store 声音开关与组件卸载清理", async () => {
  const bridge = createCloudBridge();
  const device = bridge.createDevice("audio_e2e", { openId: "openid_audio_e2e" });
  device.use();

  const played = [];
  let stopTotal = 0;
  let destroyTotal = 0;
  device.wx.createInnerAudioContext = () => {
    let src = "";
    return {
      get src() { return src; },
      set src(v) { src = v; },
      volume: 1,
      play() { played.push(path.basename(src, ".mp3")); },
      stop() { stopTotal += 1; },
      seek() {},
      destroy() { destroyTotal += 1; },
      onError() {},
      offError() {},
      onEnded() {},
      offEnded() {},
      onStop() {},
      offStop() {}
    };
  };

  // 先在设置页关闭声音 -> 播放器全程静音
  const settingsPage = device.makePage("pages/settings/settings.js");
  settingsPage.onLoad();
  settingsPage.onShow();
  settingsPage.onToggleSound(); // true -> false
  assert.equal(device.appStore.getState().devicePrefs.sound, false);

  const player = device.makeComponent("components/player/player.js");
  // 读取 player 真实 lifetimes.detached 以验证卸载清理不被手工 dispose 掩盖
  let capturedPlayerCfg = null;
  const rawComponent = global.Component;
  global.Component = (cfg) => {
    capturedPlayerCfg = cfg;
  };
  try {
    const playerModPath = path.join(MINIPROGRAM_ROOT, "components/player/player.js");
    delete require.cache[require.resolve(playerModPath)];
    require(playerModPath);
  } finally {
    global.Component = rawComponent;
  }
  const plan = device.appStore.getStore().getPlans()[0];
  player.start(plan);
  player.metro.beginRunning();
  player.metro.onPhaseEnd();
  player.metro.finishAll(true);
  assert.equal(played.length, 0, "声音关闭时训练全程不得播放任何音效");
  player.onDoneOk();

  // 重新开启声音 -> 设置页播放 toggle_soft 试听；随后训练触发 prep_tick -> contract -> relax -> 暂停止音 -> 恢复 -> session_complete
  settingsPage.onToggleSound(); // false -> true
  assert.deepEqual(played, ["toggle_soft"], "设置页开启声音应播放轻柔试听音");
  played.length = 0;

  player.start(plan);
  player.metro.beginRunning();
  player.metro.onPhaseEnd(); // contract -> relax
  const stopsBeforePause = stopTotal;
  player.onTogglePause();
  assert.ok(stopTotal > stopsBeforePause, "暂停训练应立即止音");
  player.onTogglePause(); // resume -> toggle_soft
  player.metro.finishAll(true); // -> session_complete
  assert.deepEqual(
    played,
    ["prep_tick", "contract", "relax", "toggle_soft", "session_complete"],
    "完整训练链路音频点位序列不符合预期"
  );

  player.onDoneOk();
  // 真实触发 player lifetimes.detached，在任何手工 dispose 前断言已销毁全部音频实例
  assert.ok(capturedPlayerCfg && capturedPlayerCfg.lifetimes && capturedPlayerCfg.lifetimes.detached, "player 应定义 lifetimes.detached");
  capturedPlayerCfg.lifetimes.detached.call(player);
  const audioMod = require(path.join(MINIPROGRAM_ROOT, "lib/audio.js"));
  assert.ok(destroyTotal >= 6, "player.detached 必须主动销毁已创建的音频实例，实测 destroyTotal=" + destroyTotal);
  assert.equal(audioMod.getStats().poolSize, 0, "player.detached 后音频池应清空");
  settingsPage.onUnload();
});

(async () => {
  for (const task of tasks) {
    try {
      await task.fn();
      results.push("PASS " + task.name);
    } catch (e) {
      results.push("FAIL " + task.name + " -> " + e.message);
    }
  }
  console.log(results.join("\n"));
  const failed = results.some((r) => r.startsWith("FAIL"));
  setTimeout(() => process.exit(failed ? 1 : 0), 20);
})();
