// 无 IDE 的本地冒烟测试：用最小 wx / Page / Component 运行时驱动页面逻辑。
const path = require("path");
const assert = require("node:assert/strict");
const ROOT = path.resolve(__dirname, "../../apps/miniprogram");

const storage = new Map();
const files = new Map();
const clipboard = [];
const log = [];
let pageCfg = null;
let compCfg = null;

global.wx = {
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
  navigateTo: (o) => { log.push(["navigateTo", o.url]); if (o.success) o.success({}); },
  navigateBack: (o) => { log.push(["navigateBack"]); if (o && o.success) o.success({}); },
  getNetworkType: (o) => o.success && o.success({ networkType: "wifi" }),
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
const appStore = require(path.join(ROOT, "utils/app-store.js"));

// 预置三条记录，覆盖连续 / 明细 / 热力
check("seed data", () => {
  const store = appStore.getStore();
  const plan = store.getPlans()[0];
  for (let i = 0; i < 3; i++) {
    core.recordSession(store, plan, 10, 60, true);
  }
  const streak = store.getStreak();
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

check("settings 页本机设备偏好读写 + 主题切换 + 未开启云端拦截", () => {
  for (const k of Array.from(storage.keys())) {
    if (k.startsWith("tilemo:wx:v1:")) storage.delete(k);
  }
  const page = makePage("pages/settings/settings.js");
  page.onLoad();
  page.onShow();
  assert.equal(page.data.cloudReady, false);
  // 未开启云端记录时不允许修改云端目标
  page.onGoalPlus();
  assert.equal(page.data.goal, 3);
  // 本机设备偏好独立存储于 tilemo:wx:v1 并即时生效
  page.onPickTheme({ currentTarget: { dataset: { v: "dark" } } });
  assert.equal(page.data.themeClass, "t-dark");
  page.onPickTheme({ currentTarget: { dataset: { v: "light" } } });
  assert.equal(page.data.themeClass, "");
  const beforeSound = page.data.sound;
  page.onToggleSound();
  assert.notEqual(page.data.sound, beforeSound);
  page.onToggleHaptics();
  page.onToggleQuote();
  assert.ok(storage.has("tilemo:wx:v1:device_prefs"), "本机偏好未写入 tilemo:wx:v1:device_prefs");
  page.onResetDevicePrefs();
  assert.equal(page.data.sound, true);
  assert.equal(page.data.haptics, true);
  assert.equal(page.data.dailyQuote, true);
  assert.equal(page.data.themeValue, "system");
});

async function cloudSettingsAndPrivacyCheck() {
  const cloudState = require(path.join(ROOT, "pages/settings/cloud-state.js"));
  const backupLib = require(path.join(ROOT, "lib/backup.js"));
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
    // 1. 独立隐私子页：默认不预选同意 + 单独同意开启云端记录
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
                accountId: "acc_1",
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

    // 2. T08: 每日目标次日生效 + VERSION_CONFLICT 重试 + 报错回滚且不阻塞本机偏好
    const settingsPage = makePage("pages/settings/settings.js");
    settingsPage.onLoad();
    settingsPage.onShow();
    assert.equal(settingsPage.data.cloudReady, true);
    assert.equal(settingsPage.data.goal, 3);

    const prefCalls = [];
    wx.cloud = {
      callFunction: ({ data, success }) => {
        prefCalls.push(data);
        if (data.action === "preferences.update" && data.data.expectedVersion === 1) {
          success({
            result: {
              ok: true,
              requestId: data.requestId,
              data: { dailyGoalGroups: 5, defaultPlanId: "plan_beginner", version: 2, effectiveNextDay: true }
            }
          });
          return;
        }
        if (data.action === "preferences.update" && data.data.expectedVersion === 2) {
          success({
            result: {
              ok: false,
              requestId: data.requestId,
              error: {
                code: "VERSION_CONFLICT",
                message: "版本冲突",
                current: { dailyGoalGroups: 4, defaultPlanId: "plan_steady", version: 3 }
              }
            }
          });
          return;
        }
        if (data.action === "preferences.update" && data.data.expectedVersion === 3) {
          success({
            result: {
              ok: true,
              requestId: data.requestId,
              data: { dailyGoalGroups: 4, defaultPlanId: "plan_advanced", version: 4 }
            }
          });
          return;
        }
        success({
          result: { ok: false, requestId: data.requestId, error: { code: "TEMPORARY", message: "服务繁忙" } }
        });
      }
    };

    const goalRes = await settingsPage.updateCloudPreferences({ dailyGoalGroups: 5 });
    assert.equal(goalRes.ok, true);
    assert.equal(settingsPage.data.goal, 5);
    assert.ok(settingsPage.data.goalNextDayNotice.includes("今日仍按原目标，下一训练日生效"), "缺少次日生效提示");

    // 触发 VERSION_CONFLICT 并自动确认基于新版本重试
    wx.showModal = (o) => o.success && o.success({ confirm: true });
    const conflictRes = await settingsPage.updateCloudPreferences({ defaultPlanId: "plan_advanced" });
    assert.equal(conflictRes.ok, true);
    assert.equal(settingsPage.data.defaultPlanId, "plan_advanced");
    assert.equal(settingsPage.data.prefVersion, 4);

    // 接口报错立即回滚至已确认值，本机设备偏好不受阻塞
    const failRes = await settingsPage.updateCloudPreferences({ dailyGoalGroups: 6 });
    assert.equal(failRes.ok, false);
    assert.equal(settingsPage.data.goal, 4, "失败后未回滚到云端已确认值");
    settingsPage.onToggleSound();
    assert.equal(settingsPage.data.sound, false, "云端保存失败阻塞了本机偏好修改");

    // 3. T10: 云端分页快照导出 + 修订上限锁定 + 脱敏 + 分卷导出 + 临时文件清理
    const clipboardBefore = clipboard.length;
    const sharedFiles = [];
    wx.shareFileMessage = (options) => {
      assert.ok(files.has(options.filePath), "发送时导出文件不存在");
      const content = files.get(options.filePath);
      sharedFiles.push({ name: options.fileName, json: JSON.parse(content) });
      if (options.complete) options.complete({ errMsg: "shareFileMessage:ok" });
    };
    const exportRequests = [];
    wx.cloud = {
      callFunction: ({ data, success }) => {
        if (data.action === "data.export") {
          exportRequests.push(data.data);
          if (!data.data.cursor) {
            success({
              result: {
                ok: true,
                requestId: data.requestId,
                data: {
                  revision: 10,
                  exportedAt: "2026-12-29T00:00:00Z",
                  preferences: { dailyGoalGroups: 4, defaultPlanId: "plan_advanced", version: 4, openId: "leak_secret" },
                  dailyStats: [{ dayKey: "2026-12-28", goalGroups: 3, completedCount: 3 }],
                  sessions: [
                    { sessionId: "s1", planId: "plan_beginner", completedReps: 10, durationSec: 60, finished: true, revision: 8, openId: "o1" },
                    { sessionId: "s2", planId: "plan_steady", completedReps: 12, durationSec: 120, finished: true, revision: 9 }
                  ],
                  nextCursor: "cursor_2",
                  hasMore: true
                }
              }
            });
          } else {
            success({
              result: {
                ok: true,
                requestId: data.requestId,
                data: {
                  revision: 11,
                  sessions: [
                    { sessionId: "s3", planId: "plan_advanced", completedReps: 15, durationSec: 180, finished: true, revision: 10 },
                    // 导出中途并发新增（revision 11 > 快照上限 10），应被过滤
                    { sessionId: "s_concurrent", planId: "plan_quick", completedReps: 8, durationSec: 40, finished: true, revision: 11 }
                  ],
                  nextCursor: null,
                  hasMore: false
                }
              }
            });
          }
        }
      }
    };

    // 使用较小分卷阈值验证多卷切分与临时文件清理
    const expRes = await settingsPage.runCloudExport({ maxChunkBytes: 650 });
    assert.equal(expRes.ok, true);
    assert.equal(exportRequests.length, 2, "未按分页拉取两页");
    assert.equal(exportRequests[1].revision, 10, "第二页未锁定首页修订上限");
    assert.equal(expRes.totalSessions, 3, "导出条数应排除超过修订上限的新增记录");
    assert.ok(expRes.partCount >= 2, "超过分卷阈值时应切分多卷");
    assert.equal(files.size, 0, "导出完成后仍有残留临时文件");
    for (const sf of sharedFiles) {
      assert.equal(sf.json.preferences.openId, undefined, "导出文件不得包含 openId");
      for (const s of sf.json.sessions) {
        assert.equal(s.openId, undefined, "导出明细不得包含 openId");
        assert.notEqual(s.sessionId, "s_concurrent", "导出不得包含超出修订上限的记录");
      }
    }

    // 取消转发不写剪贴板且清理全部临时文件
    wx.shareFileMessage = (options) => {
      assert.ok(files.has(options.filePath));
      if (options.complete) options.complete({ errMsg: "shareFileMessage:fail cancel" });
    };
    const cancelRes = await settingsPage.runCloudExport({ maxChunkBytes: 650 });
    assert.equal(cancelRes.cancelled, true);
    assert.equal(clipboard.length, clipboardBefore, "取消分享时写入了剪贴板");
    assert.equal(files.size, 0, "取消分享后仍有残留临时文件");

    // 4. T13: 清理本机缓存保留待提交队列与云端数据；丢弃待提交需独立确认
    const curSession = cloudState.getCloudSession();
    cloudState.setOutboxItems([
      { sessionId: "pending_1", planId: "plan_beginner", planVersion: 1, endedAtMs: Date.now(), offsetMin: 480, completedReps: 10, durationSec: 60, finished: true }
    ], curSession);
    files.set("/tmp/tilemo-export-2026-12-28.json", "{}");
    files.set("/tmp/other.json", "{}");
    settingsPage.refresh();
    assert.equal(settingsPage.data.pendingCount, 1);
    wx.showModal = (o) => o.success && o.success({ confirm: true });
    settingsPage.onClearLocalCache();
    assert.equal(cloudState.getOutboxItems(curSession).length, 1, "清理本机缓存误删了待提交队列");
    assert.equal(cloudState.getCloudSession().enabled, true, "清理本机缓存误删了云端会话");
    assert.deepEqual(Array.from(files.keys()), ["/tmp/other.json"], "清理本机缓存未删除残留导出文件");
    settingsPage.onDiscardPending();
    assert.equal(cloudState.getOutboxItems(curSession).length, 0, "独立丢弃待提交未生效");
    assert.equal(cloudState.getCloudSession().enabled, true, "丢弃待提交误删了云端会话");

    // 5. T11: 断网删除保护 + 恢复联网后重新核验原身份优先提交删除 + deletion.status 跟踪完成
    wx.getNetworkType = (o) => o.success && o.success({ networkType: "none" });
    const delPage = makePage("pages/privacy/privacy.js");
    delPage.onLoad({ mode: "delete" });
    delPage.onShow();
    const offlineDel = await delPage.onRequestDelete();
    assert.equal(offlineDel.offline, true, "断网发起删除不应成功");
    assert.ok(cloudState.getCaptureFrozen(), "确认删除后应立即冻结本机采集");
    assert.equal(cloudState.getPendingDeletion().state, "queued_offline");
    assert.ok(delPage.data.deletionStateLabel.includes("当前未联网，云端尚未收到删除请求"));

    // 恢复联网：先 account.resume 核验原身份，再优先提交 account.delete，再刷新 deletion.status -> completed
    wx.getNetworkType = (o) => o.success && o.success({ networkType: "wifi" });
    const callOrder = [];
    wx.cloud = {
      callFunction: ({ data, success }) => {
        callOrder.push(data.action);
        if (data.action === "account.resume") {
          success({ result: { ok: true, requestId: data.requestId, data: { accountId: "acc_1", dataEpoch: "epoch_1", status: "active" } } });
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
    assert.equal(cloudState.getCaptureFrozen(), null, "删除完成后应解除冻结以便重新开启空库");

    // 验证 removeInactive 直接调用
    assert.equal(typeof backupLib.removeInactive, "function");
    results.push("PASS 云端偏好(T08) + 分页分卷导出(T10) + 离线删除保护(T11) + 缓存隔离(T13) + 隐私子页");
  } finally {
    wx.cloud = origCloud;
    wx.shareFileMessage = origShare;
    wx.showModal = origModal;
    wx.getNetworkType = origNet;
    files.clear();
  }
}

check("普通转发不使用预览过的训练卡", () => {
  for (const name of ["home", "train", "history"]) {
    const page = makePage(`pages/${name}/${name}.js`);
    page.cardImage = "/tmp/previous-card.png";
    const image = page.onShareAppMessage({ from: "menu" }).imageUrl;
    assert.ok(image && image.startsWith("/assets/"));
  }
});

check("player 走完一整组", () => {
  const store = appStore.getStore();
  const plan = store.getPlans()[0];
  const before = (store.getDay(core.todayKey()) || { sessions: [] }).sessions.length;
  const player = makeComponent("components/player/player.js");
  player.start(plan);
  if (!player.data.visible) throw new Error("覆盖层没打开");
  player.metro.beginRunning();
  if (player.data.stage !== "breath") throw new Error("准备阶段没推进到呼吸");
  player.onTogglePause();
  if (!player.data.paused) throw new Error("暂停没生效");
  player.onTogglePause();
  player.metro.finishAll(true);
  const after = (store.getDay(core.todayKey()) || { sessions: [] }).sessions.length;
  if (after !== before + 1) throw new Error("完成一组没有入库: " + before + " -> " + after);
  player.onDoneOk();
  const after2 = (store.getDay(core.todayKey()) || { sessions: [] }).sessions.length;
  if (after2 !== after) throw new Error("点「好的」重复入库: " + after + " -> " + after2);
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

shareCheck()
  .catch((e) => results.push("FAIL 分享卡三种类型绘制 -> " + e.message))
  .then(sharePrivacyCheck)
  .catch((e) => results.push("FAIL 转发只使用当前已生成的卡片 -> " + e.message))
  .then(cloudSettingsAndPrivacyCheck)
  .catch((e) => results.push("FAIL 云端偏好(T08) + 分页分卷导出(T10) + 离线删除保护(T11) + 缓存隔离(T13) + 隐私子页 -> " + e.message))
  .then(() => {
    console.log(results.join("\n"));
    console.log("\n日志:", JSON.stringify(log.slice(0, 12)));
    // Metro 的 interval 还挂着，主动退出，避免命令行挂死
    const failed = results.filter((r) => r.startsWith("FAIL")).length;
    setTimeout(() => process.exit(failed ? 1 : 0), 20);
  });
