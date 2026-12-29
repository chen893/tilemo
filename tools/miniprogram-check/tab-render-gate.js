"use strict";

// 隐藏标签页渲染门控、重复广播消除与 history.detail 去重专项回归测试

const assert = require("node:assert/strict");
const { createCloudBridge } = require("./cloud-bridge");

const tasks = [];
function test(name, fn) {
  tasks.push({ name, fn });
}

function instrumentPage(page) {
  const stats = {
    setDataCalls: 0,
    setDataBytes: 0,
    renderCalls: 0,
    patches: []
  };
  const origSetData = page.setData.bind(page);
  page.setData = function (patch, cb) {
    stats.setDataCalls += 1;
    stats.setDataBytes += JSON.stringify(patch || {}).length;
    stats.patches.push(patch);
    return origSetData(patch, cb);
  };
  const origRender = page.renderFromState.bind(page);
  page.renderFromState = function (state) {
    stats.renderCalls += 1;
    return origRender(state);
  };
  stats.reset = function () {
    stats.setDataCalls = 0;
    stats.setDataBytes = 0;
    stats.renderCalls = 0;
    stats.patches = [];
  };
  return stats;
}

function createHarness() {
  const bridge = createCloudBridge();
  const device = bridge.createDevice("tab_gate_dev", { openId: "openid_tab_gate_001" });
  device.use();
  let pausedCount = 0;
  const playerStub = {
    pauseIfRunning() {
      pausedCount += 1;
    },
    start() {}
  };
  const stubs = {
    "#player": playerStub,
    "#shareCard": { open() {} },
    "#consentModal": { open() {} }
  };
  const home = device.makePage("pages/home/home.js", stubs);
  const train = device.makePage("pages/train/train.js", stubs);
  const history = device.makePage("pages/history/history.js", stubs);
  const settings = device.makePage("pages/settings/settings.js", stubs);

  const stats = {
    home: instrumentPage(home),
    train: instrumentPage(train),
    history: instrumentPage(history),
    settings: instrumentPage(settings)
  };

  return {
    bridge,
    device,
    appStore: device.appStore,
    core: device.core,
    pages: { home, train, history, settings },
    stats,
    getPausedCount: () => pausedCount,
    unloadAll: () => {
      home.onUnload();
      train.onUnload();
      history.onUnload();
      settings.onUnload();
    }
  };
}

test("隐藏标签页在 active 且未遮蔽状态下对前台 store 变更产生 0 次 setData，切回 onShow 一次刷新", async () => {
  const h = createHarness();
  const { appStore, core, bridge, pages, stats } = h;
  await appStore.openAccount({ consented: true });

  // 挂载四个标签页，仅保持 home 可见，隐藏 train / history / settings
  pages.home.onLoad();
  pages.home.onShow();
  pages.train.onLoad();
  pages.train.onShow();
  pages.train.onHide();
  pages.history.onLoad();
  pages.history.onShow();
  pages.history.onHide();
  pages.settings.onLoad();
  pages.settings.onShow();
  pages.settings.onHide();

  // history.onHide 置位了 historyMasked=true，先通过 home.onShow 核验解除遮蔽
  await pages.home.onShow();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(appStore.getState().accountStatus, "active");
  assert.equal(appStore.getState().historyMasked, false);

  // 重置计数，触发四类前台变更
  stats.home.reset();
  stats.train.reset();
  stats.history.reset();
  stats.settings.reset();

  const nowMs = bridge.getNow();
  const offsetMin = core.getLocalOffsetMin(new Date(nowMs));
  const today = core.computeDayKey(nowMs, offsetMin);
  const monthKey = today.slice(0, 7);

  const subRes = await appStore.submitSession({
    sessionId: "ses_gate_01",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: nowMs - 60000,
    offsetMin,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  assert.equal(subRes.ok, true);

  const nextPlanId = pages.train.data.plans[1].id;
  const prefRes = await appStore.updateCloudPreferences({
    dailyGoalGroups: 5,
    defaultPlanId: nextPlanId
  });
  assert.equal(prefRes.ok, true);

  const monthRes = await appStore.loadMonth(monthKey);
  assert.equal(monthRes.ok, true);

  const dayRes = await appStore.loadDay(today);
  assert.equal(dayRes.ok, true);

  // 可见页 home 正常收到更新
  assert.ok(stats.home.setDataCalls > 0, "可见页 home 应收到更新");
  assert.equal(pages.home.data.done, 1);

  // 三个隐藏标签页在 active 且 historyMasked=false 期间必须 0 次 setData
  assert.equal(stats.train.setDataCalls, 0, "隐藏页 train 不应触发 setData");
  assert.equal(stats.history.setDataCalls, 0, "隐藏页 history 不应触发 setData");
  assert.equal(stats.settings.setDataCalls, 0, "隐藏页 settings 不应触发 setData");
  assert.equal(pages.train._stateDirty, true);
  assert.equal(pages.history._stateDirty, true);
  assert.equal(pages.settings._stateDirty, true);

  // 切回隐藏脏标签页 train：onShow 仅通过一次 renderFromState 刷新最新状态
  pages.train.onShow();
  assert.equal(stats.train.renderCalls, 1, "train.onShow 应仅执行 1 次 renderFromState");
  assert.equal(pages.train._stateDirty, false);
  assert.equal(pages.train.data.defaultPlanId, nextPlanId);

  // 切回隐藏脏标签页 settings：onShow 仅通过一次 renderFromState 刷新最新状态
  pages.settings.onShow();
  assert.equal(stats.settings.renderCalls, 1, "settings.onShow 应仅执行 1 次 renderFromState");
  assert.equal(pages.settings._stateDirty, false);
  assert.equal(pages.settings.data.goal, 5);
  assert.equal(pages.settings.data.defaultPlanId, nextPlanId);

  h.unloadAll();
});

test("隐私遮蔽与核验失败仍立即同步至所有隐藏页（保留 T09 保障）", async () => {
  const h = createHarness();
  const { appStore, core, bridge, device, pages } = h;
  await appStore.openAccount({ consented: true });

  const nowMs = bridge.getNow();
  const offsetMin = core.getLocalOffsetMin(new Date(nowMs));
  await appStore.submitSession({
    sessionId: "ses_gate_priv_01",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: nowMs - 60000,
    offsetMin,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });

  pages.home.onLoad();
  pages.history.onLoad();
  pages.train.onLoad();
  pages.settings.onLoad();

  // 隐藏 history/train/settings，仅保留 home 可见
  pages.train.onHide();
  pages.settings.onHide();
  pages.history.onHide();
  await pages.home.onShow();
  assert.equal(pages.home.data.viewState, "active");

  // home.onHide 必须立即将 home 与已隐藏的 history 均置为 masked
  pages.home.onHide();
  assert.equal(appStore.getState().historyMasked, true);
  assert.equal(pages.home.data.viewState, "masked");
  assert.equal(pages.history.data.viewState, "masked");
  assert.equal(pages.home.data.doneDisplay, "—");

  // 模拟回前台 verifyOnShow 核验失败：home 与隐藏的 history 均立即进入 error 态
  device.setNetworkMode("forbidden");
  await pages.home.onShow();
  assert.equal(appStore.getState().historyMasked, false);
  assert.equal(appStore.getState().accountStatus, "auth_failed");
  assert.equal(pages.home.data.viewState, "error");
  assert.equal(pages.history.data.viewState, "error");
  assert.equal(pages.home.data.doneDisplay, "—");

  device.setNetworkMode("online");
  h.unloadAll();
});

test("handleAppShow、月/日拉取与设置保存不触发重复广播与重复 renderFromState，且 history detail 移除 sessions", async () => {
  const h = createHarness();
  const { appStore, core, bridge, pages, stats } = h;
  await appStore.openAccount({ consented: true });

  const nowMs = bridge.getNow();
  const offsetMin = core.getLocalOffsetMin(new Date(nowMs));
  const today = core.computeDayKey(nowMs, offsetMin);

  await appStore.submitSession({
    sessionId: "ses_dedupe_c1",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: nowMs - 120000,
    offsetMin,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  await appStore.submitSession({
    sessionId: "ses_dedupe_p1",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: nowMs - 60000,
    offsetMin,
    completedReps: 4,
    durationSec: 20,
    finished: false
  });

  pages.home.onLoad();
  pages.history.onLoad();
  pages.settings.onLoad();
  pages.train.onLoad();

  // 仅保留 history 可见，验证 fetchCurrentMonth / fetchDayDetail 各触发 1 次 renderFromState
  pages.home.onHide();
  pages.train.onHide();
  pages.settings.onHide();
  await pages.history.onShow();
  await new Promise((r) => setTimeout(r, 10));

  stats.history.reset();
  const mRes = await pages.history.fetchCurrentMonth();
  assert.equal(mRes.ok, true);
  assert.equal(stats.history.renderCalls, 1, "fetchCurrentMonth 后应仅触发 1 次 renderFromState");

  stats.history.reset();
  const dRes = await pages.history.fetchDayDetail(today, false);
  assert.equal(dRes.ok, true);
  assert.equal(stats.history.renderCalls, 1, "fetchDayDetail 后应仅触发 1 次 renderFromState");

  // 验证 detail 不再包含冗余 sessions 字段，但 completedSessions / partialSessions 完整
  assert.equal(Object.prototype.hasOwnProperty.call(pages.history.data.detail, "sessions"), false);
  assert.equal(pages.history.data.detail.completedSessions.length, 1);
  assert.equal(pages.history.data.detail.partialSessions.length, 1);
  assert.equal(pages.history.data.showGoTrain, false);

  // 切换到 settings，验证 updateCloudPreferences / saveDevicePrefs / resetDevicePrefs / clearLocalCache 各触发 1 次 renderFromState
  pages.history.onHide();
  await pages.settings.onShow();
  await appStore.handleAppShow(); // 解除 history.onHide 的遮罩

  stats.settings.reset();
  const prefRes = await pages.settings.submitCloudPreference({ dailyGoalGroups: 4 });
  assert.equal(prefRes.ok, true);
  assert.equal(stats.settings.renderCalls, 1, "submitCloudPreference 后应仅触发 1 次 renderFromState");

  stats.settings.reset();
  pages.settings.saveDevicePrefs({ sound: false });
  assert.equal(stats.settings.renderCalls, 1, "saveDevicePrefs 后应仅触发 1 次 renderFromState");

  stats.settings.reset();
  pages.settings.onResetDevicePrefs();
  assert.equal(stats.settings.renderCalls, 1, "onResetDevicePrefs 后应仅触发 1 次 renderFromState");

  stats.settings.reset();
  pages.settings.onClearLocalCache();
  assert.equal(stats.settings.renderCalls, 1, "onClearLocalCache 后应仅触发 1 次 renderFromState");

  // 验证 handleAppShow 解除遮罩时不产生多余的第二次 emit
  pages.settings.onHide();
  pages.home.onShow();
  pages.home.onHide();
  let unmaskEmits = 0;
  const unsub = appStore.subscribe((st) => {
    if (!st.historyMasked && st.accountStatus === "active") {
      unmaskEmits += 1;
    }
  });
  await pages.home.onShow();
  unsub();
  assert.equal(unmaskEmits, 1, "handleAppShow 解除遮罩后应仅广播 1 次 unmasked active 状态");

  h.unloadAll();
});

test("首页跨午夜返回 onShow 刷新日期，同日无变更仍跳过渲染", async () => {
  const h = createHarness();
  const { appStore, core, pages, stats } = h;
  await appStore.openAccount({ consented: true });

  pages.home.onLoad();
  pages.home.onShow();
  const initialDayKey = core.todayKey();
  assert.equal(pages.home._lastRenderedDayKey, initialDayKey);

  // 同日且无脏状态、无主题变化时，onShow 跳过 renderFromState
  stats.home.reset();
  pages.home.onShow();
  assert.equal(stats.home.renderCalls, 0, "同日无变更时 home.onShow 不应重复渲染");
  assert.equal(stats.home.setDataCalls, 0);

  // 模拟跨午夜：core.todayKey 返回次日，即使 _stateDirty 为 false 也应触发 1 次 renderFromState
  const origTodayKey = core.todayKey;
  const nextDayKey = initialDayKey === "2099-01-02" ? "2099-01-03" : "2099-01-02";
  try {
    core.todayKey = () => nextDayKey;
    assert.equal(pages.home._stateDirty, false);
    stats.home.reset();
    pages.home.onShow();
    assert.equal(stats.home.renderCalls, 1, "跨午夜返回首页应触发 1 次 renderFromState");
    assert.ok(stats.home.setDataCalls >= 1);
    assert.equal(pages.home._lastRenderedDayKey, nextDayKey);

    // 刷新后再次同日 onShow 仍跳过渲染
    stats.home.reset();
    pages.home.onShow();
    assert.equal(stats.home.renderCalls, 0, "跨日刷新后同日再次 onShow 不应重复渲染");
  } finally {
    core.todayKey = origTodayKey;
    h.unloadAll();
  }
});

test("history 隐藏态下异步月/日请求回包不向隐藏页发 setData，onShow 返回前台后统一刷新", async () => {
  const h = createHarness();
  const { appStore, core, bridge, pages, stats } = h;
  await appStore.openAccount({ consented: true });

  const nowMs = bridge.getNow();
  const offsetMin = core.getLocalOffsetMin(new Date(nowMs));
  const today = core.computeDayKey(nowMs, offsetMin);

  pages.history.onLoad();
  await pages.history.onShow();
  await new Promise((r) => setTimeout(r, 10));

  const origLoadMonth = appStore.loadMonth.bind(appStore);
  const origLoadDay = appStore.loadDay.bind(appStore);
  let resolveMonth;
  let resolveDay;
  appStore.loadMonth = () =>
    new Promise((resolve) => {
      resolveMonth = resolve;
    });
  appStore.loadDay = () =>
    new Promise((resolve) => {
      resolveDay = resolve;
    });

  try {
    // 前台发起月/日异步请求（进入 loading 态）
    const monthPromise = pages.history.fetchCurrentMonth();
    const dayPromise = pages.history.fetchDayDetail(today, false);
    assert.equal(pages.history.data.monthLoading, true);
    assert.equal(pages.history.data.dayLoading, true);

    // 切走标签页：history 进入隐藏态（解除遮罩模拟 active + 隐藏）
    pages.history.onHide();
    appStore.setHistoryMasked(false);
    pages.history._stateDirty = false;
    stats.history.reset();

    // 在隐藏态下月/日请求分别失败和成功回包：必须 0 次 setData，仅更新内存状态并标记脏位
    resolveMonth({ ok: false, error: { message: "月历离线失败" } });
    resolveDay({ ok: true });
    await Promise.all([monthPromise, dayPromise]);

    assert.equal(stats.history.setDataCalls, 0, "隐藏态下异步月/日回包不应调用 setData");
    assert.equal(pages.history._stateDirty, true, "隐藏态回包后应标记 _stateDirty");
    assert.equal(pages.history._monthLoading, false);
    assert.equal(pages.history._monthError, "月历离线失败");
    assert.equal(pages.history._dayLoading, false);
    assert.equal(pages.history._dayError, "");
    // 隐藏期间界面 data 未被静默写入
    assert.equal(pages.history.data.monthLoading, true);
    assert.equal(pages.history.data.dayLoading, true);

    // 恢复正常 loadMonth/loadDay，并观察 onShow 首次 renderFromState 统一将内存状态刷入界面
    appStore.loadMonth = origLoadMonth;
    appStore.loadDay = origLoadDay;
    stats.history.reset();
    await pages.history.onShow();
    assert.ok(stats.history.renderCalls >= 1, "onShow 应刷新脏状态");
    assert.equal(pages.history._stateDirty, false);
    const firstActivePatch = stats.history.patches.find((p) => p && p.viewState === "active");
    assert.ok(firstActivePatch, "onShow 应包含 active 状态渲染补丁");
    assert.equal(firstActivePatch.monthLoading, false);
    assert.equal(firstActivePatch.monthError, "月历离线失败");
    assert.equal(firstActivePatch.dayLoading, false);
    assert.equal(firstActivePatch.dayError, "");
  } finally {
    appStore.loadMonth = origLoadMonth;
    appStore.loadDay = origLoadDay;
    h.unloadAll();
  }
});

(async () => {
  let failed = 0;
  for (const t of tasks) {
    try {
      await t.fn();
      console.log(`PASS ${t.name}`);
    } catch (err) {
      failed += 1;
      console.log(`FAIL ${t.name} -> ${err && err.message ? err.message : err}`);
    }
  }
  process.exit(failed > 0 ? 1 : 0);
})();
