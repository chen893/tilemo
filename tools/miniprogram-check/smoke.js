// 无 IDE 的本地冒烟测试：用最小 wx / Page / Component 运行时驱动页面逻辑。
const path = require("path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const ROOT = path.resolve(__dirname, "../../apps/miniprogram");

const storage = new Map();
const files = new Map();
const clipboard = [];
const log = [];
let pageCfg = null;
let compCfg = null;

global.wx = {
  getAccountInfoSync: () => ({ miniProgram: { appId: "wx_smoke_appid", envVersion: "develop" } }),
  getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ""),
  setStorageSync: (k, v) => storage.set(k, v),
  removeStorageSync: (k) => storage.delete(k),
  getStorageInfoSync: () => ({ keys: Array.from(storage.keys()) }),
  setNavigationBarColor: () => {},
  setBackgroundColor: () => {},
  setTabBarStyle: () => {},
  hideTabBar: () => {},
  showTabBar: () => {},
  getSystemInfoSync: () => ({ theme: "light" }),
  getAppBaseInfo: () => ({ theme: "light" }),
  onThemeChange: () => {},
  vibrateShort: () => {},
  showToast: (o) => log.push(["toast", o.title]),
  showModal: (o) => o.success && o.success({ confirm: true }),
  showActionSheet: (o) => o.success && o.success({ tapIndex: 0 }),
  setClipboardData: (o) => { clipboard.push(o.data); if (o.success) o.success({}); },
  switchTab: () => {},
  createInnerAudioContext: () => ({
    src: "",
    volume: 1,
    play() {},
    stop() {},
    destroy() {},
    onError() {},
  }),
  setInnerAudioOption: () => {},
  canvasToTempFilePath: (o) => o.success && o.success({ tempFilePath: "/tmp/card.png" }),
  saveImageToPhotosAlbum: (o) => o.success && o.success({}),
  getSetting: (o) => o.success && o.success({ authSetting: {} }),
  env: { USER_DATA_PATH: "/tmp" },
  getFileSystemManager: () => ({
    writeFileSync: (name, data) => files.set(name, data),
    readdirSync: () => Array.from(files.keys(), (name) => path.basename(name)),
    unlinkSync: (name) => files.delete(name),
  }),
  shareFileMessage: (o) => { if (o.success) o.success({}); if (o.complete) o.complete({}); },
};

global.getApp = () => ({ globalData: {} });
global.Page = (cfg) => { pageCfg = cfg; };
global.App = (cfg) => { global.__app = cfg; };
global.Component = (cfg) => { compCfg = cfg; };

function makePage(relPath) {
  pageCfg = null;
  delete require.cache[require.resolve(path.join(ROOT, relPath))];
  require(path.join(ROOT, relPath));
  const cfg = pageCfg;
  const inst = Object.assign({}, cfg);
  inst.data = JSON.parse(JSON.stringify(cfg.data || {}));
  inst.setData = function (patch, cb) {
    Object.assign(this.data, patch);
    if (cb) cb();
  };
  inst.selectComponent = (id) => stubComponent(id);
  return inst;
}

function makeComponent(relPath) {
  compCfg = null;
  delete require.cache[require.resolve(path.join(ROOT, relPath))];
  require(path.join(ROOT, relPath));
  const cfg = compCfg;
  const inst = Object.assign({}, cfg.methods);
  inst.data = JSON.parse(JSON.stringify(cfg.data || {}));
  inst.setData = function (patch, cb) {
    Object.assign(this.data, patch);
    if (cb) cb();
  };
  inst.triggerEvent = (name, detail) => log.push(["event", name, detail]);
  if (cfg.lifetimes && cfg.lifetimes.attached) cfg.lifetimes.attached.call(inst);
  inst.createSelectorQuery = () => ({
    select: () => ({
      fields: () => ({
        exec: (cb) => {
          const ctx = makeCtx();
          cb([{ node: { width: 0, height: 0, getContext: () => ctx } }]);
        },
      }),
    }),
  });
  return inst;
}

function makeCtx() {
  const calls = [];
  const noop = (name) => (...a) => calls.push([name, ...a]);
  return new Proxy(
    {
      __calls: calls,
      measureText: (t) => ({ width: String(t).length * 30 }),
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return noop(prop);
      },
      set(target, prop, v) {
        target[prop] = v;
        return true;
      },
    }
  );
}

let activePlayer = null;
let activeShare = null;
function stubComponent(id) {
  if (id === "#player") return activePlayer;
  if (id === "#shareCard") return activeShare;
  return { start() {}, open() {} };
}

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push("PASS " + name);
  } catch (e) {
    results.push("FAIL " + name + " -> " + e.message + "\n" + (e.stack || "").split("\n").slice(1, 4).join("\n"));
  }
}

const core = require(path.join(ROOT, "lib/core.js"));
const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
const cloudService = require(path.join(ROOT, "services/cloud.js"));
const appStore = require(path.join(ROOT, "utils/app-store.js"));

// 冒烟环境注入内存云端 transport，验证页面与播放器在 P2 云端状态层下的完整渲染链路
cloudEnv.setRuntimeEnvConfig({
  functionName: "tilemoApi",
  consentVersion: "2026-12-v1",
  channels: {
    develop: { envTier: "dev", envId: "smoke-dev-env", allowedAppIds: ["wx_smoke_appid"] },
    trial: { envTier: "dev", envId: "smoke-dev-env", allowedAppIds: ["wx_smoke_appid"] },
    release: { envTier: "prod", envId: "smoke-prod-env", allowedAppIds: ["wx_smoke_appid"] }
  },
  prodEnvIds: ["smoke-prod-env"]
});

const smokeCloudSessions = [];
let smokeGoalGroups = 3;
cloudService.setTransport(({ envelope }) => {
  const today = core.todayKey();
  if (envelope.action === "account.open" || envelope.action === "account.resume") {
    return Promise.resolve({
      ok: true,
      requestId: envelope.requestId,
      data: {
        accountId: "acct_smoke_001",
        dataEpoch: "epoch_smoke_001",
        epochChanged: false,
        status: "active",
        consentVersion: "2026-12-v1",
        revision: 1,
        created: true,
        preferences: { dailyGoalGroups: smokeGoalGroups, defaultPlanId: "plan_beginner", version: 1, updatedAt: Date.now() },
        summary: {
          today: { dayKey: today, goalGroups: smokeGoalGroups, completedCount: 0, partialCount: 0, revision: 1 },
          streak: { current: 0, longest: 0 },
          totals: { totalDays: 0, completedSessions: 0, partialSessions: 0, metDays: 0 }
        }
      }
    });
  }
  if (envelope.action === "session.create") {
    const d = envelope.data;
    const dup = smokeCloudSessions.some((s) => s.sessionId === d.sessionId);
    if (!dup) smokeCloudSessions.push(Object.assign({}, d, { dayKey: today }));
    const completedCount = smokeCloudSessions.filter((s) => s.finished).length;
    const partialCount = smokeCloudSessions.filter((s) => !s.finished).length;
    return Promise.resolve({
      ok: true,
      requestId: envelope.requestId,
      data: {
        sessionId: d.sessionId,
        duplicate: dup,
        revision: smokeCloudSessions.length + 1,
        day: { dayKey: today, goalGroups: smokeGoalGroups, completedCount, partialCount, revision: smokeCloudSessions.length + 1 }
      }
    });
  }
  if (envelope.action === "preferences.update") {
    if (typeof envelope.data.dailyGoalGroups === "number") smokeGoalGroups = envelope.data.dailyGoalGroups;
    return Promise.resolve({
      ok: true,
      requestId: envelope.requestId,
      data: {
        revision: 10,
        preferences: { dailyGoalGroups: smokeGoalGroups, defaultPlanId: envelope.data.defaultPlanId || "plan_beginner", version: (envelope.data.expectedVersion || 1) + 1, updatedAt: Date.now() }
      }
    });
  }
  if (envelope.action === "history.month") {
    return Promise.resolve({
      ok: true,
      requestId: envelope.requestId,
      data: {
        revision: 3,
        days: [{ dayKey: today, goalGroups: smokeGoalGroups, completedCount: 3, partialCount: 0, revision: 3 }]
      }
    });
  }
  if (envelope.action === "history.day") {
    const cached = appStore.getContainer().state.dayCache[envelope.data.dayKey];
    return Promise.resolve({
      ok: true,
      requestId: envelope.requestId,
      data: {
        day: (cached && cached.day) || { dayKey: envelope.data.dayKey, goalGroups: smokeGoalGroups, completedCount: 0, partialCount: 0, revision: 3 },
        items: (cached && cached.items) || [],
        nextCursor: null
      }
    });
  }
  if (envelope.action === "data.export") {
    const cached = appStore.getContainer().state.dayCache[today];
    return Promise.resolve({
      ok: true,
      requestId: envelope.requestId,
      data: {
        exportedAt: new Date().toISOString(),
        snapshotRevision: 3,
        preferences: { dailyGoalGroups: smokeGoalGroups, defaultPlanId: "plan_beginner", version: 1, updatedAt: Date.now() },
        summary: appStore.getState().summary,
        dailyStats: cached && cached.day ? [cached.day] : [],
        sessions: (cached && cached.items) || [],
        nextCursor: null
      }
    });
  }
  return Promise.resolve({ ok: true, requestId: envelope.requestId, data: {} });
});

// 预置三条云端内存摘要与明细记录，覆盖连续 / 明细 / 热力（不写入旧 tgm:* 键）
check("seed cloud view data", () => {
  const container = appStore.getContainer();
  const today = core.todayKey();
  const now = Date.now();
  const items = [0, 1, 2].map((i) => ({
    sessionId: "ses_seed_" + i,
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: now - i * 60000,
    offsetMin: core.getLocalOffsetMin(),
    dayKey: today,
    completedReps: 10,
    durationSec: 60,
    finished: true,
    receivedAt: now,
    revision: i + 1
  }));
  container._activateAccount("smoke-dev-env", {
    accountId: "acct_smoke_001",
    dataEpoch: "epoch_smoke_001",
    status: "active",
    consentVersion: "2026-12-v1",
    revision: 3,
    preferences: { dailyGoalGroups: 3, defaultPlanId: "plan_beginner", version: 1, updatedAt: now },
    summary: {
      today: { dayKey: today, goalGroups: 3, completedCount: 3, partialCount: 0, revision: 3 },
      streak: { current: 1, longest: 1 },
      totals: { totalDays: 1, completedSessions: 3, partialSessions: 0, metDays: 1 }
    }
  });
  container.state.dayCache[today] = {
    day: { dayKey: today, goalGroups: 3, completedCount: 3, partialCount: 0, revision: 3 },
    items,
    nextCursor: null
  };
  container.state.monthCache[today.slice(0, 7)] = {
    revision: 3,
    daysByKey: { [today]: container.state.dayCache[today].day }
  };
  const streak = appStore.getStore().getStreak();
  if (streak.current < 1) throw new Error("连续天数没有算出来: " + JSON.stringify(streak));
});

check("home 页渲染", () => {
  activePlayer = makeComponent("components/player/player.js");
  activeShare = makeComponent("components/share-card/share-card.js");
  const page = makePage("pages/home/home.js");
  page.onLoad();
  page.onShow();
  if (!page.data.dateLabel) throw new Error("dateLabel 为空");
  if (page.data.week.length !== 7) throw new Error("本周条不是 7 天");
  if (page.data.done <= 0) throw new Error("今日组数为 0");
  if (!page.data.ctaText) throw new Error("ctaText 为空");
  if (!/^\/assets\/icons\/share(-d)?\.png$/.test(page.data.shareIcon)) throw new Error("分享图标路径不对: " + page.data.shareIcon);
  page.onShare();
  page.onStart();
  page.onPlayerClose({ detail: { finished: true, milestone: null } });
});

check("train 页渲染", () => {
  const page = makePage("pages/train/train.js");
  page.onLoad();
  page.onShow();
  if (page.data.plans.length !== 4) throw new Error("方案数量不对");
  if (!page.data.plans[0].idxLabel) throw new Error("缺序号");
  page.onPick({ currentTarget: { dataset: { id: page.data.plans[1].id } } });
  page.onPlayerClose({ detail: { finished: true, milestone: { badge: "一周" } } });
});

check("history 页渲染 + 选日 + 翻月", () => {
  activePlayer = makeComponent("components/player/player.js");
  activeShare = makeComponent("components/share-card/share-card.js");
  const page = makePage("pages/history/history.js");
  page.onLoad();
  page.onShow();
  if (!page.data.cells.length) throw new Error("月历为空");
  if (!page.data.totalSessions) throw new Error("总组数为 0");
  const today = core.todayKey();
  page.onTapDay({ currentTarget: { dataset: { key: today } } });
  if (!page.data.detail) throw new Error("没有弹出当天明细");
  if (!page.data.detail.sessions.length) throw new Error("明细里没有训练记录");
  page.onPrevMonth();
  page.onNextMonth();
  // 从记录页也能直接开练（对应移动端「去训练 →」）
  page.onGoTrain();
  if (!activePlayer.data.visible) throw new Error("记录页点「去训练」没有开播放层");
  activePlayer.metro.endEarly();
  page.onPlayerClose({ detail: { finished: true, share: "daily" } });
});

check("settings 页读写 + 主题切换", () => {
  const page = makePage("pages/settings/settings.js");
  page.onLoad();
  page.onShow();
  page.onPickTheme({ currentTarget: { dataset: { v: "dark" } } });
  if (page.data.themeClass !== "t-dark") throw new Error("深色主题没生效");
  page.onPickTheme({ currentTarget: { dataset: { v: "light" } } });
  if (page.data.themeClass !== "") throw new Error("浅色主题没恢复");
  const beforeSound = page.data.sound;
  page.onToggleSound();
  if (page.data.sound === beforeSound) throw new Error("声音开关没切换");
  page.onToggleHaptics();
  page.onToggleQuote();
  page.onResetDevicePrefs();
  if (page.data.sound !== true) throw new Error("本机体验偏好重置未生效");
  page.onClearLocalCache();
  page.onUnload();
});

check("清理本机缓存保留本机偏好，并清理临时导出文件", () => {
  const page = makePage("pages/settings/settings.js");
  page.onLoad();
  files.set("/tmp/tilemo-export-2026-01-01.json", "{}");
  files.set("/tmp/tgm-data-2026-01-01.json", "{}");
  files.set("/tmp/other.json", "{}");
  page.onClearLocalCache();
  assert.deepEqual(Array.from(files.keys()), ["/tmp/other.json"]);
  files.clear();
  page.onUnload();
});

check("普通转发不使用预览过的训练卡", () => {
  for (const name of ["home", "train", "history"]) {
    const page = makePage(`pages/${name}/${name}.js`);
    page.cardImage = "/tmp/previous-card.png";
    const image = page.onShareAppMessage({ from: "menu" }).imageUrl;
    assert.ok(image && image.startsWith("/assets/"));
  }
});

check("player 走完一整组（云端提交幂等）", () => {
  const store = appStore.getStore();
  const plan = store.getPlans()[0];
  const player = makeComponent("components/player/player.js");
  player.start(plan);
  if (!player.data.visible) throw new Error("覆盖层没打开");
  if (!player.currentSessionId) throw new Error("未生成稳定 sessionId");
  player.metro.beginRunning();
  if (player.data.stage !== "breath") throw new Error("准备阶段没推进到呼吸");
  player.onTogglePause();
  if (!player.data.paused) throw new Error("暂停没生效");
  player.onTogglePause();
  player.metro.finishAll(true);
  if (!player.sessionSubmitted) throw new Error("完成一组未标记已提交");
  player.onDoneOk();
  player.metro.dispose();
});

async function shareCheck() {
  const store = appStore.getStore();
  const settings = store.getSettings();
  const shareLib = require(path.join(ROOT, "lib/share.js"));
  const comp = makeComponent("components/share-card/share-card.js");
  for (const type of ["daily", "review", "milestone"]) {
    const opts = { type, theme: "dark", quoteIndex: 3 };
    if (type === "milestone") opts.milestone = core.STREAK_MILESTONES[2];
    const card = shareLib.buildCardData(store, settings, opts);
    comp.open(card);
    await new Promise((r) => setTimeout(r, 120));
    if (!comp.tempPath) throw new Error(type + " 卡没生成图片");
    if (!card.headline) throw new Error(type + " 卡没有标题");
  }
  comp.onSave();
  results.push("PASS 分享卡三种类型绘制");
}

async function sharePrivacyCheck() {
  const card = makeComponent("components/share-card/share-card.js");
  activeShare = card;
  const page = makePage("pages/home/home.js");
  const store = appStore.getStore();
  const data = require(path.join(ROOT, "lib/share.js")).buildCardData(store, store.getSettings(), { type: "review" });
  const menu = { from: "menu" };
  const cover = page.onShareAppMessage(menu).imageUrl;
  const cardButton = (version) => ({ from: "button", target: { dataset: { cardVersion: version } } });
  const exportCanvas = wx.canvasToTempFilePath;
  const pending = [];
  try {
    wx.canvasToTempFilePath = (options) => pending.push(options);
    card.open(data);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(pending.length, 1);
    card.close();
    card.open(data);
    pending[0].success({ tempFilePath: "/tmp/old-card.png" });
    assert.equal(card.data.readyVersion, 0);
    assert.equal(page.onShareAppMessage(menu).imageUrl, cover);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(pending.length, 2);
    pending[1].success({ tempFilePath: "/tmp/current-card.png" });
    const button = cardButton(card.data.readyVersion);
    assert.equal(page.onShareAppMessage(button).imageUrl, "/tmp/current-card.png");
    assert.equal(page.onShareAppMessage(menu).imageUrl, cover);
    assert.equal(page.onShareAppMessage({ from: "button" }).imageUrl, cover);
    card.close();
    assert.equal(page.onShareAppMessage(button).imageUrl, cover);
  } finally {
    wx.canvasToTempFilePath = exportCanvas;
  }
  results.push("PASS 转发只使用当前已生成的卡片");
}

check("里程碑识别", () => {
  if (!core.detectStreakMilestone(0, 1)) throw new Error("DAY 1 未识别");
  if (!core.detectStreakMilestone(6, 7)) throw new Error("DAY 7 未识别");
  if (core.detectStreakMilestone(7, 8)) throw new Error("不该命中");
});

// 静态与运行时回归：小熊猫 Canvas 2D 舞台挂载与绘制链路
check("小熊猫 Canvas 2D 动画舞台与绘制链路正常", () => {
  const fs = require("fs");
  const wxml = fs.readFileSync(path.join(ROOT, "components/player/player.wxml"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "components/player/player.js"), "utf8");
  const panda = require(path.join(ROOT, "lib/panda"));
  if (!/canvas[^>]*type="2d"[^>]*id="pandaCanvas"/.test(wxml)) {
    throw new Error("player.wxml 缺少 type=2d 的 #pandaCanvas");
  }
  if (!js.includes("initPandaCanvas") || !js.includes("scheduleRetry")) {
    throw new Error("player.js 缺少 Canvas 2D 初始化重试逻辑");
  }
  const engine = new panda.PandaEngine();
  engine.sync({ stage: "breath", state: "running", phase: "contract", remaining: 3, startedReps: 1, contractSec: 3, relaxSec: 3 });
  const frame = engine.step(0.032, "light");
  if (!(frame.lift >= 0 && frame.lift <= 1)) throw new Error("PandaEngine step 返回异常 lift");
  const noop = () => {};
  const mockCtx = {
    save: noop, restore: noop, clearRect: noop, scale: noop, translate: noop, rotate: noop,
    beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop, quadraticCurveTo: noop,
    bezierCurveTo: noop, arc: noop, ellipse: noop, fill: noop, stroke: noop, clip: noop,
    setLineDash: noop,
    createRadialGradient: () => ({ addColorStop: noop })
  };
  panda.drawPandaCanvas(mockCtx, 240, frame, "light");
  panda.drawPandaCanvas(mockCtx, 240, frame, "dark");
});

async function privacySubpageCheck() {
  const cloudState = require(path.join(ROOT, "pages/settings/cloud-state.js"));
  const origCloud = wx.cloud;
  const origShare = wx.shareFileMessage;
  const origModal = wx.showModal;
  const origNet = wx.getNetworkType;
  const clearV1 = () => {
    for (const k of Array.from(storage.keys())) {
      if (k.startsWith("tilemo:wx:v1:")) storage.delete(k);
    }
    files.clear();
  };

  try {
    clearV1();
    const privacyPage = makePage("pages/privacy/privacy.js");
    privacyPage.onLoad({});
    privacyPage.onShow();
    assert.equal(privacyPage.data.agreed, false, "同意项不得默认预选");
    let openCalled = false;
    wx.cloud = {
      callFunction: ({ data, success }) => {
        if (data.action === "account.open") {
          openCalled = true;
          success({
            result: {
              ok: true,
              requestId: data.requestId,
              data: {
                accountId: "acc_privacy_1",
                dataEpoch: "epoch_1",
                status: "active",
                revision: 5,
                preferences: { dailyGoalGroups: 3, defaultPlanId: "plan_beginner", version: 1 },
                today: { dayKey: core.todayKey(), goalGroups: 3, completedCount: 1, partialCount: 0, hasRecords: true },
                stats: { totalDays: 2, completedSessions: 4, totalSessions: 4, streakCurrent: 1 }
              }
            }
          });
        }
      }
    };
    await privacyPage.onEnableCloud();
    assert.equal(openCalled, false, "未勾选同意不得调用 account.open");
    privacyPage.onToggleAgree();
    assert.equal(privacyPage.data.agreed, true);
    const openRes = await privacyPage.onEnableCloud();
    assert.equal(openRes.ok, true);
    assert.equal(openCalled, true);
    assert.equal(privacyPage.data.cloudReady, true);

    // 断网删除保护 + 恢复联网后先核验原身份再提交删除
    wx.showModal = (o) => o.success && o.success({ confirm: true });
    wx.getNetworkType = (o) => o.success && o.success({ networkType: "none" });
    const delPage = makePage("pages/privacy/privacy.js");
    delPage.onLoad({ mode: "delete" });
    delPage.onShow();
    const offlineDel = await delPage.onRequestDelete();
    assert.equal(offlineDel.offline, true, "断网发起删除不应成功");
    assert.ok(cloudState.getCaptureFrozen(), "确认删除后应立即冻结本机采集");
    assert.equal(cloudState.getPendingDeletion().state, "queued_offline");
    assert.ok(delPage.data.deletionStateLabel.includes("当前未联网，云端尚未收到删除请求"));

    wx.getNetworkType = (o) => o.success && o.success({ networkType: "wifi" });
    const callOrder = [];
    wx.cloud = {
      callFunction: ({ data, success }) => {
        callOrder.push(data.action);
        if (data.action === "account.resume") {
          success({ result: { ok: true, requestId: data.requestId, data: { accountId: "acc_privacy_1", dataEpoch: "epoch_1", status: "active" } } });
        } else if (data.action === "account.delete") {
          success({ result: { ok: true, requestId: data.requestId, data: { jobId: "job_99", receiptToken: "rcpt_1", state: "processing" } } });
        } else if (data.action === "deletion.status") {
          success({ result: { ok: true, requestId: data.requestId, data: { state: "completed" } } });
        }
      }
    };
    await delPage.onRefreshDeletionStatus();
    assert.deepEqual(callOrder.slice(0, 2), ["account.resume", "account.delete"], "恢复联网后应先核验原身份再提交删除");
    assert.equal(delPage.data.deletionState, "processing");
    const statusRes = await delPage.onRefreshDeletionStatus();
    assert.equal(statusRes.completed, true);
    assert.equal(cloudState.getPendingDeletion(), null, "删除完成后应清理 pending_deletion");
    assert.equal(cloudState.getCloudSession().enabled, false, "删除完成后旧代次应失效");
    delPage.onUnload();
    privacyPage.onUnload();
    results.push("PASS 独立隐私子页（默认不预选同意 + 离线删除保护 + 恢复联网优先删除）");
  } finally {
    wx.cloud = origCloud;
    wx.shareFileMessage = origShare;
    wx.showModal = origModal;
    wx.getNetworkType = origNet;
    files.clear();
  }
}

shareCheck()
  .catch((e) => results.push("FAIL 分享卡三种类型绘制 -> " + e.message))
  .then(sharePrivacyCheck)
  .catch((e) => results.push("FAIL 转发只使用当前已生成的卡片 -> " + e.message))
  .then(privacySubpageCheck)
  .catch((e) => results.push("FAIL 独立隐私子页 -> " + e.message))
  .then(() => {
    console.log(results.join("\n"));
    console.log("\n日志:", JSON.stringify(log.slice(0, 12)));
    const p2Run = spawnSync(process.execPath, [path.join(__dirname, "p2-cloud.js")], {
      stdio: "inherit"
    });
    const p3Run = spawnSync(process.execPath, [path.join(__dirname, "p3-pages.js")], {
      stdio: "inherit"
    });
    // Metro 的 interval 还挂着，主动退出，避免命令行挂死
    const failed =
      results.filter((r) => r.startsWith("FAIL")).length +
      (p2Run.status || 0) +
      (p3Run.status || 0);
    setTimeout(() => process.exit(failed ? 1 : 0), 20);
  });
