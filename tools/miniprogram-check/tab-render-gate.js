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
