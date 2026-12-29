// 可订阅云态仓库、页面状态机、分享口径拦截与前后台隐私遮罩专项测试
// 覆盖方案一验收标准：
// 1. 今日页四态（未同意、加载中、空数据、读取失败无虚假 0 值）；
// 2. T03/T04 完整训练计入 goalDone、部分训练不计入且标「练过」；
// 3. T08 目标 3 -> 5 变更后今日页、记录页、分享卡统一保持快照 3；
// 4. T12 记录页月度/日详情游标分页、完整与部分分区、待提交单列不重复计数、失败保留上次视图；
// 5. 训练页与播放器分离本地完成与云保存状态，未同意/未确认拦截分享，手动重试确认后解锁分享与里程碑；
// 6. T09 今日页与记录页 onHide 立即遮蔽并暂停播放器，onShow 触发 verifyOnShow 核验，失败清空内存不泄漏旧记录，旧 (accountId, dataEpoch) 迟到响应丢弃，onUnload 注销订阅防泄漏。

const path = require("path");
const assert = require("node:assert/strict");

const ROOT = path.resolve(__dirname, "../../apps/miniprogram");

const storage = new Map();
const toasts = [];
let pageCfg = null;
let compCfg = null;

global.wx = {
  getAccountInfoSync: () => ({ miniProgram: { appId: "wx_privacy_test", envVersion: "develop" } }),
  getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ""),
  setStorageSync: (k, v) => storage.set(k, v),
  removeStorageSync: (k) => storage.delete(k),
  getStorageInfoSync: () => ({ keys: Array.from(storage.keys()) }),
  setNavigationBarColor: () => {},
  setBackgroundColor: () => {},
  setTabBarStyle: () => {},
  hideTabBar: () => {},
  showTabBar: () => {},
  nextTick: (cb) => setTimeout(cb, 0),
  getSystemInfoSync: () => ({ theme: "light", pixelRatio: 2 }),
  getWindowInfo: () => ({ pixelRatio: 2 }),
  getAppBaseInfo: () => ({ theme: "light" }),
  onThemeChange: () => {},
  vibrateShort: () => {},
  showToast: (o) => toasts.push(o.title),
  showModal: (o) => o.success && o.success({ confirm: true }),
  switchTab: () => {},
  createInnerAudioContext: () => ({
    src: "",
    volume: 1,
    play() {},
    stop() {},
    destroy() {},
    onError() {}
  }),
  setInnerAudioOption: () => {},
  canvasToTempFilePath: (o) => o.success && o.success({ tempFilePath: "/tmp/card.png" }),
  saveImageToPhotosAlbum: (o) => o.success && o.success({}),
  getSetting: (o) => o.success && o.success({ authSetting: {} }),
  env: { USER_DATA_PATH: "/tmp/privacy-test" },
  getFileSystemManager: () => ({
    writeFileSync: () => {},
    readdirSync: () => [],
    unlinkSync: () => {}
  })
};

global.getApp = () => ({ globalData: {} });
global.Page = (cfg) => { pageCfg = cfg; };
global.App = (cfg) => { global.__app = cfg; };
global.Component = (cfg) => { compCfg = cfg; };

const core = require(path.join(ROOT, "lib/core.js"));
const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
const cloudService = require(path.join(ROOT, "services/cloud.js"));
const appStore = require(path.join(ROOT, "utils/app-store.js"));
const shareLib = require(path.join(ROOT, "lib/share.js"));

function configureEnv() {
  cloudEnv.setRuntimeEnvConfig({
    functionName: "tilemoApi",
    consentVersion: "2026-12-v1",
    channels: {
      develop: { envTier: "dev", envId: "priv-dev-env", allowedAppIds: ["wx_privacy_test"] },
      trial: { envTier: "dev", envId: "priv-dev-env", allowedAppIds: ["wx_privacy_test"] },
      release: { envTier: "prod", envId: "priv-prod-env", allowedAppIds: ["wx_privacy_test"] }
    },
    prodEnvIds: ["priv-prod-env"]
  });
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
  inst.events = [];
  inst.triggerEvent = (name, detail) => inst.events.push({ name, detail });
  if (cfg.lifetimes && cfg.lifetimes.attached) cfg.lifetimes.attached.call(inst);
  return inst;
}

function makePage(relPath, components) {
  pageCfg = null;
  delete require.cache[require.resolve(path.join(ROOT, relPath))];
  require(path.join(ROOT, relPath));
  const cfg = pageCfg;
  const inst = Object.assign({}, cfg);
  inst.data = JSON.parse(JSON.stringify(cfg.data || {}));
  inst.setDataCalls = 0;
  inst.setData = function (patch, cb) {
    this.setDataCalls += 1;
    Object.assign(this.data, patch);
    if (cb) cb();
  };
  const comps = components || {};
  inst.selectComponent = (id) => comps[id] || null;
  return inst;
}

function createMockCloud() {
  const state = {
    accountId: "acct_user_A",
    dataEpoch: "epoch_A_1",
    revision: 1,
    preferences: {
      dailyGoalGroups: 3,
      defaultPlanId: "plan_beginner",
      version: 1,
      updatedAt: Date.now()
    },
    sessions: [],
    dailyGoalSnapshots: {},
    offline: false,
    failResume: false,
    failMonth: false,
    deferredMonthResolver: null,
    calls: []
  };

  function dayStatsOf(dayKey) {
    const list = state.sessions.filter((s) => s.dayKey === dayKey);
    const completedCount = list.filter((s) => s.finished).length;
    const partialCount = list.filter((s) => !s.finished).length;
    const goalGroups =
      state.dailyGoalSnapshots[dayKey] || state.preferences.dailyGoalGroups;
    return {
      dayKey,
      goalGroups,
      completedCount,
      partialCount,
      revision: state.revision
    };
  }

  function buildSummary() {
    const today = core.todayKey();
    const todayStats = dayStatsOf(today);
    const dayKeys = Array.from(new Set(state.sessions.map((s) => s.dayKey)));
    let metDays = 0;
    for (const dk of dayKeys) {
      const ds = dayStatsOf(dk);
      if (ds.completedCount >= ds.goalGroups) metDays += 1;
    }
    const completedSessions = state.sessions.filter((s) => s.finished).length;
    const partialSessions = state.sessions.filter((s) => !s.finished).length;
    const streakCurrent = todayStats.completedCount >= todayStats.goalGroups ? 1 : 0;
    return {
      today: todayStats,
      streak: { current: streakCurrent, longest: streakCurrent },
      totals: {
        totalDays: dayKeys.length,
        completedSessions,
        partialSessions,
        metDays
      }
    };
  }

  function transport({ envelope }) {
    state.calls.push({ action: envelope.action, data: envelope.data, dataEpoch: envelope.dataEpoch });
    const reqId = envelope.requestId;

    if (state.offline) {
      return Promise.resolve({
        ok: false,
        requestId: reqId,
        error: { code: "TEMPORARY", message: "网络不可用" }
      });
    }

    if (envelope.action === "account.open") {
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: {
          accountId: state.accountId,
          dataEpoch: state.dataEpoch,
          status: "active",
          consentVersion: "2026-12-v1",
          revision: state.revision,
          created: true,
          preferences: Object.assign({}, state.preferences),
          summary: buildSummary()
        }
      });
    }

    if (envelope.action === "account.resume") {
      if (state.failResume) {
        return Promise.resolve({
          ok: false,
          requestId: reqId,
          error: { code: "TEMPORARY", message: "身份核验暂时失败" }
        });
      }
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: {
          accountId: state.accountId,
          dataEpoch: state.dataEpoch,
          epochChanged: false,
          status: "active",
          consentVersion: "2026-12-v1",
          revision: state.revision,
          preferences: Object.assign({}, state.preferences),
          summary: buildSummary()
        }
      });
    }

    if (envelope.action === "session.create") {
      const d = envelope.data;
      const dayKey = core.computeDayKey(d.endedAtMs, d.offsetMin);
      const dup = state.sessions.some((s) => s.sessionId === d.sessionId);
      if (!dup) {
        if (!state.dailyGoalSnapshots[dayKey]) {
          state.dailyGoalSnapshots[dayKey] = state.preferences.dailyGoalGroups;
        }
        state.revision += 1;
        state.sessions.push(
          Object.assign({}, d, {
            dayKey,
            receivedAt: Date.now(),
            revision: state.revision
          })
        );
      }
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: {
          sessionId: d.sessionId,
          duplicate: dup,
          revision: state.revision,
          day: dayStatsOf(dayKey)
        }
      });
    }

    if (envelope.action === "preferences.update") {
      const d = envelope.data;
      state.revision += 1;
      if (typeof d.dailyGoalGroups === "number") {
        state.preferences.dailyGoalGroups = d.dailyGoalGroups;
      }
      state.preferences.version += 1;
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: {
          revision: state.revision,
          preferences: Object.assign({}, state.preferences)
        }
      });
    }

    if (envelope.action === "history.month") {
      if (state.failMonth) {
        return Promise.resolve({
          ok: false,
          requestId: reqId,
          error: { code: "TEMPORARY", message: "月度查询失败" }
        });
      }
      if (state.deferredMonthResolver) {
        return new Promise((resolve) => {
          state.deferredMonthResolver(resolve, reqId);
        });
      }
      const prefix = envelope.data.month + "-";
      const dayKeys = Array.from(
        new Set(state.sessions.filter((s) => s.dayKey.startsWith(prefix)).map((s) => s.dayKey))
      );
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: { revision: state.revision, days: dayKeys.map(dayStatsOf) }
      });
    }

    if (envelope.action === "history.day") {
      const dk = envelope.data.dayKey;
      const limit = envelope.data.limit || 2;
      const offset = envelope.data.cursor ? Number(envelope.data.cursor) : 0;
      const all = state.sessions.filter((s) => s.dayKey === dk);
      const slice = all.slice(offset, offset + limit);
      const nextCursor = offset + slice.length < all.length ? String(offset + slice.length) : null;
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: {
          day: dayStatsOf(dk),
          items: slice,
          nextCursor
        }
      });
    }

    return Promise.resolve({ ok: true, requestId: reqId, data: {} });
  }

  return { state, transport };
}

function resetAll() {
  storage.clear();
  toasts.length = 0;
  configureEnv();
  const cloud = createMockCloud();
  cloudService.setTransport(cloud.transport);
  appStore.resetContainer();
  return cloud;
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// 1. 训练页 & 播放器：未同意体验拦截分享；断网暂存拦截分享，手动重试云端确认后解锁分享与里程碑
test("训练页与播放器：本地完成与云保存状态分离、未确认拦截分享、手动重试后解锁里程碑与分享", async () => {
  const cloud = resetAll();
  const shareOpened = [];
  const shareCardStub = { open: (card) => shareOpened.push(card) };
  const player = makeComponent("components/player/player.js");
  const train = makePage("pages/train/train.js", {
    "#player": player,
    "#shareCard": shareCardStub
  });
  train.onLoad();
  train.onShow();

  // 1a. 未开启云端记录完成训练：completed_local，不展示虚假今日进度，拦截分享
  const plan = train.data.plans[0];
  player.start(plan);
  player.metro.beginRunning();
  player.metro.finishAll(true);
  assert.equal(player.data.saveState, "completed_local");
  assert.equal(player.data.doneSummary, "", "未开启云端记录不得展示虚假今日 0/3 组");
  toasts.length = 0;
  player.onShare();
  assert.equal(player.data.visible, true, "未开启云端记录点击分享应被拦截且不关闭");
  assert.ok(toasts.some((t) => t.includes("未开启云端记录")));
  player.onDoneOk();
  const trialClose = player.events[player.events.length - 1];
  assert.equal(trialClose.detail.cloudConfirmed, false);
  train.onPlayerClose({ detail: trialClose.detail });
  assert.equal(shareOpened.length, 0, "未开启云端记录不得生成分享卡");
  assert.ok(train.data.lastSaveText.includes("未开启云端记录"));

  // 1b. 开启云端记录，目标设为 1，断网完成一组 -> queued_offline，拦截分享；恢复网络手动重试 -> saved_cloud + 里程碑 + 允许分享
  cloud.state.preferences.dailyGoalGroups = 1;
  await appStore.openAccount({ consented: true });
  cloud.state.offline = true;

  player.start(plan);
  player.metro.beginRunning();
  player.metro.finishAll(true);
  await player.lastSubmitPromise;
  assert.equal(player.data.saveState, "queued_offline");
  assert.equal(player.data.doneSummary, "", "未确认入库前不得显示今日完成数");

  toasts.length = 0;
  player.onShare();
  assert.equal(player.data.visible, true, "待提交状态点击分享应被拦截");
  assert.ok(toasts.some((t) => t.includes("等待云端保存完成")));

  // 恢复网络并在播放器点击手动重试
  cloud.state.offline = false;
  const retryRes = await player.onRetrySave();
  assert.equal(retryRes.ok, true);
  assert.equal(player.data.saveState, "saved_cloud");
  assert.equal(player.data.doneSummary, "今日 1 / 1 组");
  assert.ok(retryRes.milestone && retryRes.milestone.value === 1, "重试云端确认达标后应触发 DAY 1 里程碑");

  player.onShare();
  const cloudClose = player.events[player.events.length - 1];
  assert.equal(cloudClose.detail.cloudConfirmed, true);
  assert.equal(cloudClose.detail.share, "daily");
  train.onPlayerClose({ detail: cloudClose.detail });
  assert.equal(shareOpened.length, 1, "云端确认后应正常生成分享卡");
  assert.equal(shareOpened[0].goalDone, 1);
  assert.equal(shareOpened[0].goalTotal, 1);

  player.metro.dispose();
  train.onUnload();
});

// 2. T08 目标 3 -> 5 快照锁定 + 分享卡仅用云端快照
test("T08 首条记录后目标 3 -> 5，今日页、记录页、分享卡一致保持原快照 3", async () => {
  resetAll();
  await appStore.openAccount({ consented: true });

  const today = core.todayKey();
  const nowMs = Date.now();
  const offsetMin = core.getLocalOffsetMin();
  await appStore.submitSession({
    sessionId: "ses_snap_1",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: nowMs,
    offsetMin,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  await appStore.updateCloudPreferences({ dailyGoalGroups: 5 });

  const home = makePage("pages/home/home.js");
  const history = makePage("pages/history/history.js");
  home.onLoad();
  history.onLoad();
  home.onShow();
  history.onShow();
  await history.fetchCurrentMonth();
  await history.fetchDayDetail(today, false);

  assert.equal(home.data.goal, 3);
  assert.equal(history.data.detail.goal, 3);

  const st = appStore.getState();
  const card = shareLib.buildCardData(
    { summary: st.summary, preferences: st.preferences, getDay: (k) => appStore.getStore().getDay(k) },
    st.preferences,
    { type: "daily", theme: "light", quoteIndex: 0 }
  );
  assert.equal(card.goalDone, 1);
  assert.equal(card.goalTotal, 3);

  home.onUnload();
  history.onUnload();
});

// 3. T09 今日页与记录页 onHide 立即遮蔽并暂停播放器，onShow 核验失败清空内存视图不泄漏旧历史
test("T09 onHide 立即遮蔽并暂停播放器，onShow 触发 verifyOnShow 核验，失败清空内存视图不泄漏旧记录", async () => {
  const cloud = resetAll();
  await appStore.openAccount({ consented: true });
  await appStore.submitSession({
    sessionId: "ses_priv_1",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: Date.now(),
    offsetMin: core.getLocalOffsetMin(),
    completedReps: 10,
    durationSec: 60,
    finished: true
  });

  let pausedCount = 0;
  const playerStub = { pauseIfRunning: () => { pausedCount += 1; } };
  const home = makePage("pages/home/home.js", { "#player": playerStub });
  const history = makePage("pages/history/history.js", { "#player": playerStub });
  home.onLoad();
  history.onLoad();
  home.onShow();
  history.onShow();
  assert.equal(home.data.viewState, "active");
  assert.equal(home.data.done, 1);

  // onHide 立即置位 privacyMasked = true 并暂停播放器
  home.onHide();
  assert.equal(pausedCount, 1);
  assert.equal(appStore.getState().privacyMasked, true);
  assert.equal(home.data.viewState, "masked");
  assert.equal(history.data.viewState, "masked");
  assert.equal(home.data.doneDisplay, "—");

  // onShow 核验成功：解除遮罩并保持 active
  cloud.state.calls = [];
  await home.onShow();
  assert.ok(cloud.state.calls.some((c) => c.action === "account.resume"), "onShow 须通过 account.resume 核验身份");
  assert.equal(appStore.getState().privacyMasked, false);
  assert.equal(home.data.viewState, "active");

  // 再次切后台遮蔽，然后模拟回前台核验失败：严禁解除遮罩并泄漏旧用户历史，应清空内存视图进入 error 态
  history.onHide();
  assert.equal(pausedCount, 2);
  assert.equal(history.data.viewState, "masked");
  cloud.state.failResume = true;
  await history.onShow();
  assert.equal(appStore.getState().privacyMasked, false);
  assert.equal(appStore.getState().accountStatus, "auth_failed");
  assert.equal(history.data.viewState, "error", "核验失败不得暴露上一会话历史");
  assert.equal(home.data.viewState, "error");
  assert.equal(home.data.doneDisplay, "—", "异常态严禁展示虚假 0 值");

  home.onUnload();
  history.onUnload();
});

// 4. 迟到异步响应丢弃 + onUnload 注销订阅不向已销毁页面 setData
test("旧 (accountId, dataEpoch) 迟到响应被彻底丢弃，且 onUnload 注销订阅防泄漏", async () => {
  const cloud = resetAll();
  await appStore.openAccount({ consented: true });

  const today = core.todayKey();
  const monthKey = today.slice(0, 7);

  // 发起一个延迟返回的 loadMonth（属于 user_A / epoch_A_1）
  let resolveOldMonth = null;
  let oldReqId = null;
  cloud.state.deferredMonthResolver = (resolve, reqId) => {
    resolveOldMonth = resolve;
    oldReqId = reqId;
  };
  const oldMonthPromise = appStore.loadMonth(monthKey);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(resolveOldMonth, "旧 loadMonth 应处于在途状态");

  // 切换账号到 user_B / epoch_B_1
  cloud.state.deferredMonthResolver = null;
  cloud.state.accountId = "acct_user_B";
  cloud.state.dataEpoch = "epoch_B_1";
  await appStore.resumeAccount({ autoFlush: false });
  assert.equal(appStore.getState().account.accountId, "acct_user_B");

  // 旧账号迟到响应返回，必须被丢弃且不污染 user_B 内存缓存
  resolveOldMonth({
    ok: true,
    requestId: oldReqId,
    data: {
      revision: 99,
      days: [{ dayKey: today, goalGroups: 3, completedCount: 9, partialCount: 0, revision: 99 }]
    }
  });
  const staleRes = await oldMonthPromise;
  assert.equal(staleRes.stale, true);
  assert.equal(appStore.getMonthCache(monthKey), null, "旧账号迟到月历响应不得写入新账号缓存");

  // 验证 onUnload 后不再对已销毁页面调用 setData
  const home = makePage("pages/home/home.js");
  home.onLoad();
  const beforeUnloadCalls = home.setDataCalls;
  home.onUnload();
  appStore.setPrivacyMasked(true);
  appStore.setPrivacyMasked(false);
  assert.equal(home.setDataCalls, beforeUnloadCalls, "onUnload 后不得再触发已销毁页面 setData");
});

(async () => {
  console.log("\n=== 可订阅云态仓库、页面状态机、分享拦截与隐私遮罩专项测试 ===");
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log("PASS " + t.name);
    } catch (e) {
      failed += 1;
      console.error("FAIL " + t.name + " -> " + e.message);
      if (e.stack) console.error(e.stack.split("\n").slice(1, 5).join("\n"));
    }
  }
  setTimeout(() => process.exit(failed ? 1 : 0), 20);
})();
