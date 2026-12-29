// P3 四页云状态接入、在线偏好/冲突、分页全量导出、撤回删除与文案扫描自动化合成测试
// 覆盖：
// 1. 四页状态渲染：加载中 / 失败不显示 0 / 隐私遮蔽 / 未开启同意弹窗不预选；
// 2. T08：首条训练后改目标提示「今日仍按原目标，下一训练日生效」，乐观锁 VERSION_CONFLICT 展示最新值，
//    首页 / 记录页 / 分享卡一致读 daily_stats.goalGroups；
// 3. T10：多页分页导出快照一致性、不含敏感字段、存在待提交项时的提示分流、超容量分卷、发送/取消后临时文件清理、云端失败不用缓存冒充；
// 4. T11：撤回并删除流程（无网严禁宣告删除成功并保存待删意向、联网核验原身份优先办理、在线冻结与 deletion.status 查询）；
// 5. T13：清理本机缓存不删云端数据且保留待提交项；丢弃待提交项需二次确认；本机体验偏好独立离线修改与重置；
// 6. 全页面 / 组件 / 分享 / README 小程序部分文案扫描，确认无“仅保存在本机”等旧承诺残留。

const fs = require("fs");
const path = require("path");
const assert = require("node:assert/strict");

const ROOT = path.resolve(__dirname, "../../apps/miniprogram");
const REPO_ROOT = path.resolve(__dirname, "../..");

// ---------- 模拟微信运行时 ----------
let storage = new Map();
let files = new Map();
let clipboard = [];
let toasts = [];
let modals = [];
let actionSheets = [];
let nextModalResult = { confirm: true, cancel: false };
let nextActionSheetResult = { tapIndex: 0 };
let shareFileHandler = null;
let systemTheme = "light";
let themeChangeListeners = [];
let pageCfg = null;
let compCfg = null;

function emitThemeChange(nextTheme) {
  systemTheme = nextTheme === "dark" ? "dark" : "light";
  const snapshot = themeChangeListeners.slice();
  for (const fn of snapshot) {
    fn({ theme: systemTheme });
  }
}

global.wx = {
  getAccountInfoSync: () => ({ miniProgram: { appId: "wx_p3_test_appid", envVersion: "develop" } }),
  getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ""),
  setStorageSync: (k, v) => storage.set(k, v),
  removeStorageSync: (k) => storage.delete(k),
  getStorageInfoSync: () => ({ keys: Array.from(storage.keys()) }),
  setNavigationBarColor: () => {},
  setBackgroundColor: () => {},
  setTabBarStyle: () => {},
  hideTabBar: () => {},
  showTabBar: () => {},
  getSystemInfoSync: () => ({ theme: systemTheme, pixelRatio: 2 }),
  getAppBaseInfo: () => ({ theme: systemTheme }),
  onThemeChange: (fn) => {
    if (typeof fn === "function") themeChangeListeners.push(fn);
  },
  offThemeChange: (fn) => {
    const idx = themeChangeListeners.indexOf(fn);
    if (idx !== -1) themeChangeListeners.splice(idx, 1);
  },
  vibrateShort: () => {},
  showToast: (o) => toasts.push(o.title),
  showModal: (o) => {
    modals.push(o);
    const r = typeof nextModalResult === "function" ? nextModalResult(o) : nextModalResult;
    if (o.success) o.success(r);
  },
  showActionSheet: (o) => {
    actionSheets.push(o);
    const r =
      typeof nextActionSheetResult === "function" ? nextActionSheetResult(o) : nextActionSheetResult;
    if (o.success) o.success(r);
  },
  setClipboardData: (o) => {
    clipboard.push(o.data);
    if (o.success) o.success({});
  },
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
  canvasToTempFilePath: (o) => o.success && o.success({ tempFilePath: "/tmp/p3-card.png" }),
  saveImageToPhotosAlbum: (o) => o.success && o.success({}),
  getSetting: (o) => o.success && o.success({ authSetting: {} }),
  env: { USER_DATA_PATH: "/tmp/p3-export" },
  getFileSystemManager: () => ({
    writeFileSync: (filePath, data) => files.set(filePath, data),
    readdirSync: () => Array.from(files.keys(), (p) => path.basename(p)),
    unlinkSync: (filePath) => files.delete(filePath)
  }),
  shareFileMessage: (o) => {
    if (shareFileHandler) return shareFileHandler(o);
    if (o.success) o.success({ errMsg: "shareFileMessage:ok" });
    if (o.complete) o.complete({ errMsg: "shareFileMessage:ok" });
  }
};

global.getApp = () => ({ globalData: {} });
global.Page = (cfg) => {
  pageCfg = cfg;
};
global.App = (cfg) => {
  global.__app = cfg;
};
global.Component = (cfg) => {
  compCfg = cfg;
};

const core = require(path.join(ROOT, "lib/core.js"));
const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
const cloudService = require(path.join(ROOT, "services/cloud.js"));
const appStore = require(path.join(ROOT, "utils/app-store.js"));
const shareLib = require(path.join(ROOT, "lib/share.js"));
const backup = require(path.join(ROOT, "lib/backup.js"));

function configureTestEnv() {
  cloudEnv.setRuntimeEnvConfig({
    functionName: "tilemoApi",
    consentVersion: "2026-12-v1",
    channels: {
      develop: { envTier: "dev", envId: "p3-dev-env", allowedAppIds: ["wx_p3_test_appid"] },
      trial: { envTier: "dev", envId: "p3-dev-env", allowedAppIds: ["wx_p3_test_appid"] },
      release: { envTier: "prod", envId: "p3-prod-env", allowedAppIds: ["wx_p3_test_appid"] }
    },
    prodEnvIds: ["p3-prod-env"]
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
  inst.setData = function (patch, cb) {
    Object.assign(this.data, patch);
    if (cb) cb();
  };
  const comps = components || {};
  inst.selectComponent = (id) => comps[id] || null;
  return inst;
}

// ---------- 内存模拟 v1 云端后端 ----------
function createMockCloud() {
  let state = {
    accountId: "acct_p3_001",
    dataEpoch: "epoch_p3_001",
    status: "active",
    revision: 1,
    preferences: {
      dailyGoalGroups: 3,
      defaultPlanId: "plan_beginner",
      version: 1,
      updatedAt: Date.now()
    },
    sessions: [], // { sessionId, planId, planVersion, endedAtMs, offsetMin, dayKey, completedReps, durationSec, finished, receivedAt, revision }
    dailyGoalSnapshots: {}, // dayKey -> goalGroups
    deletionJob: null,
    deletionPollCount: 0,
    offline: false,
    failHistoryMonth: false,
    failHistoryDay: false,
    failExport: false,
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
    const byDay = {};
    for (const s of state.sessions) {
      byDay[s.dayKey] = true;
    }
    const dayKeys = Object.keys(byDay);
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
      if (!envelope.data || envelope.data.consented !== true) {
        return Promise.resolve({
          ok: false,
          requestId: reqId,
          error: { code: "CONSENT_REQUIRED", message: "需要明确同意" }
        });
      }
      state.status = "active";
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: {
          accountId: state.accountId,
          dataEpoch: state.dataEpoch,
          status: state.status,
          consentVersion: envelope.data.consentVersion,
          revision: state.revision,
          created: true,
          preferences: Object.assign({}, state.preferences),
          summary: buildSummary()
        }
      });
    }

    if (envelope.action === "account.resume") {
      if (state.status === "deleting") {
        return Promise.resolve({
          ok: false,
          requestId: reqId,
          error: { code: "ACCOUNT_DELETING", message: "账号正在删除中" }
        });
      }
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: {
          accountId: state.accountId,
          dataEpoch: state.dataEpoch,
          epochChanged: false,
          status: state.status,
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
      if (d.expectedVersion !== state.preferences.version) {
        return Promise.resolve({
          ok: false,
          requestId: reqId,
          error: {
            code: "VERSION_CONFLICT",
            message: "偏好版本冲突",
            details: { preferences: Object.assign({}, state.preferences) }
          }
        });
      }
      state.revision += 1;
      if (typeof d.dailyGoalGroups === "number") {
        state.preferences.dailyGoalGroups = d.dailyGoalGroups;
      }
      if (typeof d.defaultPlanId === "string") {
        state.preferences.defaultPlanId = d.defaultPlanId;
      }
      state.preferences.version += 1;
      state.preferences.updatedAt = Date.now();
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
      if (state.failHistoryMonth) {
        return Promise.resolve({
          ok: false,
          requestId: reqId,
          error: { code: "TEMPORARY", message: "月历查询超时" }
        });
      }
      const prefix = envelope.data.month + "-";
      const seen = {};
      const days = [];
      for (const s of state.sessions) {
        if (s.dayKey.startsWith(prefix) && !seen[s.dayKey]) {
          seen[s.dayKey] = true;
          days.push(dayStatsOf(s.dayKey));
        }
      }
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: { revision: state.revision, days }
      });
    }

    if (envelope.action === "history.day") {
      if (state.failHistoryDay) {
        return Promise.resolve({
          ok: false,
          requestId: reqId,
          error: { code: "TEMPORARY", message: "日明细查询超时" }
        });
      }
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

    if (envelope.action === "data.export") {
      if (state.failExport) {
        return Promise.resolve({
          ok: false,
          requestId: reqId,
          error: { code: "TEMPORARY", message: "云端导出服务暂时不可用" }
        });
      }
      const limit = envelope.data.limit || 2;
      const offset = envelope.data.cursor ? Number(envelope.data.cursor) : 0;
      const slice = state.sessions.slice(offset, offset + limit).map((s) =>
        Object.assign({}, s, {
          // 刻意混入敏感字段以验证客户端导出层剥离逻辑
          openId: "o_secret_should_strip",
          userId: "u_secret_should_strip"
        })
      );
      const nextCursor =
        offset + slice.length < state.sessions.length ? String(offset + slice.length) : null;
      const dayKeys = Array.from(new Set(state.sessions.map((s) => s.dayKey)));
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: {
          exportedAt: "2026-12-29T00:00:00.000Z",
          snapshotRevision: state.revision,
          preferences: Object.assign({}, state.preferences),
          summary: buildSummary(),
          dailyStats: offset === 0 ? dayKeys.map(dayStatsOf) : [],
          sessions: slice,
          nextCursor
        }
      });
    }

    if (envelope.action === "account.delete") {
      state.status = "deleting";
      state.deletionJob = {
        jobId: "job_del_" + envelope.data.operationId,
        receiptToken: "rcpt_token_secret",
        state: "queued",
        operationId: envelope.data.operationId
      };
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: Object.assign({}, state.deletionJob)
      });
    }

    if (envelope.action === "deletion.status") {
      state.deletionPollCount += 1;
      const nextState = state.deletionPollCount >= 2 ? "completed" : "running";
      if (state.deletionJob) state.deletionJob.state = nextState;
      return Promise.resolve({
        ok: true,
        requestId: reqId,
        data: {
          jobId: envelope.data.jobId,
          state: nextState
        }
      });
    }

    return Promise.resolve({ ok: true, requestId: reqId, data: {} });
  }

  return { state, transport };
}

function resetAll() {
  storage.clear();
  files.clear();
  clipboard = [];
  toasts = [];
  modals = [];
  actionSheets = [];
  nextModalResult = { confirm: true, cancel: false };
  nextActionSheetResult = { tapIndex: 0 };
  shareFileHandler = null;
  systemTheme = "light";
  themeChangeListeners = [];
  configureTestEnv();
  const cloud = createMockCloud();
  cloudService.setTransport(cloud.transport);
  appStore.resetContainer();
  return cloud;
}

const results = [];
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// =========================================================================
// 1. 四页状态渲染：加载中 / 失败不显示 0 / 隐私遮蔽 / 未开启同意弹窗不预选
// =========================================================================
test("四页状态渲染：未开启引导、同意弹窗不预选、加载中与失败不显示 0、隐私遮蔽", async () => {
  const cloud = resetAll();
  const consentModal = makeComponent("components/consent-modal/consent-modal.js");
  const home = makePage("pages/home/home.js", { "#consentModal": consentModal });
  const history = makePage("pages/history/history.js", { "#consentModal": consentModal });
  const train = makePage("pages/train/train.js", { "#consentModal": consentModal });

  home.onLoad();
  home.onShow();
  history.onLoad();
  history.onShow();
  train.onLoad();
  train.onShow();

  // 未开启云端记录态
  assert.equal(home.data.viewState, "idle");
  assert.equal(history.data.viewState, "idle");
  assert.equal(train.data.accountStatus, "idle");
  assert.equal(cloud.state.calls.length, 0, "未开启时不得调用任何云函数");

  // 打开单独同意弹窗：绝不预选
  home.onOpenConsent();
  assert.equal(consentModal.data.visible, true);
  assert.equal(consentModal.data.agreed, false, "同意勾选框绝不能预选");
  assert.equal(consentModal.data.showDetail, false);

  // 未勾选点击开启应拦截，不发请求
  await consentModal.onConfirm();
  assert.equal(cloud.state.calls.length, 0, "未勾选同意不得发起 account.open");
  assert.ok(consentModal.data.errorText.includes("勾选"));

  // 查看详细说明与暂不开启
  consentModal.onToggleDetail();
  assert.equal(consentModal.data.showDetail, true);
  consentModal.onDefer();
  assert.equal(consentModal.data.visible, false);
  assert.equal(cloud.state.calls.length, 0, "暂不开启不得建户");

  // 记录页本地试练完成点击「开启云端记录」关闭播放器后，应弹出未预选的单独同意弹窗（且零云端请求）
  history.onPlayerClose({
    detail: {
      finished: true,
      openConsent: false,
      cloudConfirmed: false,
      saveState: "completed_local"
    }
  });
  assert.equal(consentModal.data.visible, false, "未点击开启云端记录时不得误弹同意弹窗");
  history.onPlayerClose({
    detail: {
      finished: true,
      openConsent: true,
      cloudConfirmed: false,
      saveState: "completed_local"
    }
  });
  assert.equal(consentModal.data.visible, true, "记录页收到 openConsent 时应打开同意弹窗");
  assert.equal(consentModal.data.agreed, false, "记录页弹出同意弹窗绝不能预选");
  assert.equal(cloud.state.calls.length, 0, "记录页弹出同意弹窗确认前不得调用云函数");
  consentModal.onDefer();
  assert.equal(consentModal.data.visible, false);

  // 模拟加载中态（严禁显示 0）
  const container = appStore.getContainer();
  container.state.accountStatus = "loading";
  container.emit();
  assert.equal(home.data.viewState, "loading");
  assert.equal(home.data.doneDisplay, "—", "加载中不得显示为 0");
  assert.equal(history.data.viewState, "loading");

  // 模拟请求失败态（严禁显示 0，必须提供重试）
  container.state.accountStatus = "auth_failed";
  container.state.lastError = { code: "TEMPORARY", message: "网络连接超时" };
  container.emit();
  assert.equal(home.data.viewState, "error");
  assert.equal(home.data.doneDisplay, "—", "请求失败不得显示为 0");
  assert.equal(history.data.viewState, "error");

  // 手动勾选同意并开启云端记录
  home.onOpenConsent();
  assert.equal(consentModal.data.agreed, false, "再次打开仍须重置为未勾选");
  consentModal.onToggleAgree();
  assert.equal(consentModal.data.agreed, true);
  const openRes = await consentModal.onConfirm();
  assert.equal(openRes.ok, true);
  assert.equal(home.data.viewState, "active");
  assert.equal(home.data.isEmptyToday, true, "尚无训练时明确标示空态");

  // 隐私遮蔽（onHide -> historyMasked = true）
  appStore.setHistoryMasked(true);
  assert.equal(home.data.viewState, "masked");
  assert.equal(history.data.viewState, "masked");
  assert.equal(home.data.doneDisplay, "—", "遮蔽态不得暴露数字");

  // 前台恢复核验后解除遮蔽
  await appStore.handleAppShow();
  assert.equal(home.data.viewState, "active");
  assert.equal(history.data.viewState, "active");

  home.onUnload();
  history.onUnload();
  train.onUnload();
});

// =========================================================================
// 2. T08：首条训练后改目标提示、乐观锁 VERSION_CONFLICT、首页/记录页/分享卡一致读 goalGroups
// =========================================================================
test("T08 首条训练后改目标提示、乐观锁冲突展示最新值、首页/记录页/分享卡一致读 goalGroups", async () => {
  const cloud = resetAll();
  await appStore.openAccount({ consented: true });

  const today = core.todayKey();
  const nowMs = Date.now();
  const offsetMin = core.getLocalOffsetMin(new Date(nowMs));

  // 提交 1 条完整训练 + 1 条部分训练（当日目标快照冻结为 3）
  await appStore.submitSession({
    sessionId: "ses_t08_complete_1",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: nowMs - 120000,
    offsetMin,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  await appStore.submitSession({
    sessionId: "ses_t08_partial_1",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: nowMs - 60000,
    offsetMin,
    completedReps: 4,
    durationSec: 25,
    finished: false
  });

  const home = makePage("pages/home/home.js");
  const history = makePage("pages/history/history.js");
  const settings = makePage("pages/settings/settings.js");
  home.onLoad();
  history.onLoad();
  settings.onLoad();
  home.onShow();
  history.onShow();
  settings.onShow();

  // 修改目标 3 -> 4：当天已有记录，应提示「今日仍按原目标，下一训练日生效」
  toasts = [];
  await settings.onGoalPlus();
  assert.equal(settings.data.goal, 4);
  assert.equal(settings.data.goalNotice, "今日仍按原目标，下一训练日生效");
  assert.ok(toasts.includes("今日仍按原目标，下一训练日生效"));

  // 首页、记录页、分享卡一致读取今日快照 goalGroups === 3，且不把部分训练计入完成组数
  await history.fetchCurrentMonth();
  await history.fetchDayDetail(today, false);
  assert.equal(home.data.goal, 3, "首页今日目标须保持原快照 3");
  assert.equal(home.data.done, 1, "首页完成组数只计完整训练 1");
  assert.equal(history.data.detail.goal, 3, "记录页今日目标须保持原快照 3");
  assert.equal(history.data.detail.completedSessions.length, 1, "完整训练应单独展示 1 条");
  assert.equal(history.data.detail.partialSessions.length, 1, "部分训练应单独展示 1 条");

  const card = shareLib.buildCardData(appStore.getStore(), appStore.getStore().getSettings(), {
    type: "daily",
    theme: "light",
    quoteIndex: 1
  });
  assert.equal(card.goalTotal, 3, "分享卡今日目标须保持原快照 3");
  assert.equal(card.goalDone, 1, "分享卡完成组数不计入部分训练");

  // 模拟其他设备更新云端偏好（版本 2 -> 3，目标改为 6），本机持旧版本 2 提交触发 VERSION_CONFLICT
  cloud.state.preferences.version = 3;
  cloud.state.preferences.dailyGoalGroups = 6;
  cloud.state.preferences.defaultPlanId = "plan_steady";

  const conflictRes = await settings.onGoalPlus(); // 本机以 expectedVersion=2 提交 dailyGoalGroups=5
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.conflict, true);
  assert.ok(settings.data.prefConflict, "遇到 VERSION_CONFLICT 必须展示冲突核对面板");
  assert.equal(settings.data.prefConflict.latestGoal, 6);
  assert.equal(settings.data.prefConflict.latestVersion, 3);
  assert.equal(settings.data.goal, 6, "冲突后界面应回填最新云端值");

  // 用户核对后点击「按我的修改重新提交」：携带新版本 3 成功提交
  const retryRes = await settings.onResolveConflictRetry();
  assert.equal(retryRes.ok, true);
  assert.equal(settings.data.prefConflict, null);
  assert.equal(settings.data.goal, 5);
  assert.equal(settings.data.prefVersion, 4);

  // 保存失败保留已确认的值
  cloud.state.offline = true;
  await settings.onGoalPlus();
  assert.equal(settings.data.goal, 5, "保存失败须保留原已确认的值 5");
  cloud.state.offline = false;

  home.onUnload();
  history.onUnload();
  settings.onUnload();
});

// =========================================================================
// 3. 记录页：部分训练热力图仅标「练过」、分页查询、失败保留上次结果、待提交单列不重复计入
// =========================================================================
test("记录页：部分训练热力图标「练过」、分页加载、失败保留上次结果、待提交单列不计入统计", async () => {
  const cloud = resetAll();
  await appStore.openAccount({ consented: true });

  const today = core.todayKey();
  const offsetMin = core.getLocalOffsetMin();
  const nowMs = Date.now();
  const yesterdayMs = nowMs - 86400000;
  const yesterdayKey = core.computeDayKey(yesterdayMs, offsetMin);

  // 昨天仅有一条部分训练；今天有 3 条完整训练（测试 history.day limit=2 分页）
  await appStore.submitSession({
    sessionId: "ses_hist_y_partial",
    planId: "plan_quick",
    planVersion: 1,
    endedAtMs: yesterdayMs,
    offsetMin,
    completedReps: 3,
    durationSec: 18,
    finished: false
  });
  for (let i = 0; i < 3; i++) {
    await appStore.submitSession({
      sessionId: "ses_hist_t_" + i,
      planId: "plan_beginner",
      planVersion: 1,
      endedAtMs: nowMs - i * 10000,
      offsetMin,
      completedReps: 10,
      durationSec: 60,
      finished: true
    });
  }

  // 断网再提交 1 条：进入本机待提交队列
  cloud.state.offline = true;
  const offRes = await appStore.submitSession({
    sessionId: "ses_hist_offline_pending",
    planId: "plan_steady",
    planVersion: 1,
    endedAtMs: nowMs + 1000,
    offsetMin,
    completedReps: 12,
    durationSec: 120,
    finished: true
  });
  assert.equal(offRes.state, "queued_offline");
  cloud.state.offline = false;

  const history = makePage("pages/history/history.js");
  history.onLoad();
  await history.fetchCurrentMonth();
  await history.fetchDayDetail(today, false);

  // 验证昨天（如果同月）热力图标「练过」且 level === 1
  if (yesterdayKey.slice(0, 7) === today.slice(0, 7)) {
    const yCell = history.data.cells.find((c) => c.key === yesterdayKey);
    assert.ok(yCell);
    assert.equal(yCell.cntLabel, "练过", "仅有部分训练应标「练过」");
    assert.equal(yCell.level, 1, "仅有部分训练不可标达标（level 应为 1）");
  }

  // 验证分页：首屏 2 条 + dayHasMore=true，加载更多后共 3 条
  assert.equal(history.data.detail.completedSessions.length, 2);
  assert.equal(history.data.dayHasMore, true);
  await history.onLoadMoreDay();
  assert.equal(history.data.detail.completedSessions.length, 3);
  assert.equal(history.data.dayHasMore, false);

  // 本机待提交单列展示，不计入云端统计（云端完成组数仍为 3，不是 4）
  assert.equal(history.data.pendingItems.length, 1);
  assert.equal(history.data.totalSessions, 3, "待提交条目绝不得重复计入云端统计");

  // 查询失败保留上次结果并提示重试，不清空界面
  cloud.state.failHistoryMonth = true;
  cloud.state.failHistoryDay = true;
  await history.fetchCurrentMonth();
  await history.fetchDayDetail(today, false);
  assert.ok(history.data.monthError.length > 0);
  assert.ok(history.data.dayError.length > 0);
  assert.ok(history.data.cells.length > 0, "月历查询失败不得清空上次结果");
  assert.equal(history.data.detail.completedSessions.length, 3, "日明细查询失败不得清空上次结果");

  history.onUnload();
});

// =========================================================================
// 4. T10：多页分页导出快照一致性、待提交提示分流、分卷、发送/取消后临时文件清理
// =========================================================================
test("T10 多页分页导出快照一致性、待提交分流、分卷与发送/取消后临时文件清理", async () => {
  const cloud = resetAll();
  await appStore.openAccount({ consented: true });
  const offsetMin = core.getLocalOffsetMin();
  const nowMs = Date.now();

  // 写入 5 条云端记录（每页 limit=2 需翻 3 页）
  for (let i = 0; i < 5; i++) {
    await appStore.submitSession({
      sessionId: "ses_exp_" + i,
      planId: "plan_beginner",
      planVersion: 1,
      endedAtMs: nowMs - i * 30000,
      offsetMin,
      completedReps: 10,
      durationSec: 60,
      finished: true
    });
  }

  // 验证多页分页导出 + 敏感字段剥离
  const fetchRes = await backup.fetchFullCloudExport(appStore.getContainer(), { pageLimit: 2 });
  assert.equal(fetchRes.ok, true);
  assert.equal(fetchRes.pagesFetched, 3, "5 条记录按每页 2 条应分页拉取 3 页");
  assert.equal(fetchRes.payload.sessions.length, 5);
  const serialized = JSON.stringify(fetchRes.payload);
  assert.ok(!serialized.includes("openId"), "导出 JSON 严禁包含 openId");
  assert.ok(!serialized.includes("userId"), "导出 JSON 严禁包含 userId");

  // 验证超容量自动分卷
  const volumes = backup.splitExportVolumes(fetchRes.payload, { maxVolumeBytes: 900 });
  assert.ok(volumes.length >= 2, "超过单卷上限时应自动分卷");
  assert.ok(volumes[0].fileName.includes("-part1-of-" + volumes.length));

  // 验证无 Buffer 环境下 UTF-8 字节计数与 Buffer.byteLength 完全一致（ASCII / 2字节 / CJK / Emoji / 孤立代理对）
  const OrigBuffer = global.Buffer;
  const utf8Samples = [
    "",
    "hello-world-123",
    "café naïve résumé",
    "提了么中文记录统计",
    "训练完成🎉🔥🐼👍",
    "孤立高代理\uD800与低代理\uDC00与混合\uD800\uD83D\uDE00"
  ];
  const expectedByteLengths = utf8Samples.map((s) => OrigBuffer.byteLength(s, "utf8"));
  try {
    global.Buffer = undefined;
    for (let sIdx = 0; sIdx < utf8Samples.length; sIdx++) {
      assert.equal(
        backup.byteLength(utf8Samples[sIdx]),
        expectedByteLengths[sIdx],
        "无 Buffer 时 byteLength 必须与 Buffer.byteLength 一致: sample#" + sIdx
      );
    }

    // 验证无 Buffer 时分卷结果与有 Buffer 时完全一致，并覆盖 >=10 卷多位数页码、超限单条与 undefined 条目
    const edgeSessions = [];
    for (let k = 0; k < 14; k++) {
      edgeSessions.push({
        sessionId: "ses_edge_" + k,
        note: "中文记录🎉_" + "x".repeat(k === 5 ? 700 : 120),
        completedReps: 10
      });
    }
    edgeSessions.splice(3, 0, undefined);
    const edgePayload = {
      formatVersion: 1,
      schema: "tilemo.wx.cloud.export.v1",
      exportedAt: "2026-12-29T00:00:00.000Z",
      snapshotRevision: 7,
      preferences: { dailyGoalGroups: 3 },
      summary: { totalSessions: 14 },
      dailyStats: [{ dayKey: "2026-12-29", completedSessions: 3 }],
      sessions: edgeSessions
    };
    const noBufVols = backup.splitExportVolumes(edgePayload, { maxVolumeBytes: 600, dateStr: "2026-12-29" });
    assert.ok(noBufVols.length >= 10, "应触发 10 卷以上以覆盖多位数 part 字节偏移");
    assert.equal(
      noBufVols.reduce((sum, v) => sum + v.sessionsCount, 0),
      edgeSessions.length,
      "分卷后总记录数必须守恒"
    );
    noBufVols.forEach((v, idx) => {
      const parsed = JSON.parse(v.content);
      assert.equal(parsed.volume.part, idx + 1);
      assert.equal(parsed.volume.totalParts, noBufVols.length);
      if (v.sessionsCount > 1) {
        assert.ok(backup.byteLength(v.content) <= 600, "多条记录卷不得超出 maxVolumeBytes");
        assert.ok(OrigBuffer.byteLength(v.content, "utf8") <= 600, "多条记录卷真实 UTF-8 字节数不得超出 maxVolumeBytes");
      }
    });
    const mergedSessions = noBufVols.flatMap((v) => JSON.parse(v.content).sessions);
    const expectedMergedSessions = edgeSessions.map((s) => (s === undefined ? null : s));
    assert.deepEqual(
      mergedSessions,
      expectedMergedSessions,
      "分卷重组后的全部会话记录必须与输入逐项完全一致（无重复、丢失或错位）"
    );

    // 验证临界 maxVolumeBytes 与 >=100 卷（3 位数 totalParts）场景下每卷真实 UTF-8 字节数严格 <= maxVolumeBytes
    const largeSessions = [];
    for (let m = 0; m < 250; m++) {
      largeSessions.push({
        sessionId: "ses_large_" + m,
        note: "x".repeat(80),
        completedReps: m
      });
    }
    const largePayload = {
      formatVersion: 1,
      schema: "tilemo.wx.cloud.export.v1",
      exportedAt: "2026-12-29T00:00:00.000Z",
      snapshotRevision: 8,
      preferences: { dailyGoalGroups: 3 },
      summary: { totalSessions: largeSessions.length },
      dailyStats: [],
      sessions: largeSessions
    };
    const tightCaps = [570, 575, 580];
    for (let cIdx = 0; cIdx < tightCaps.length; cIdx++) {
      const cap = tightCaps[cIdx];
      const largeVols = backup.splitExportVolumes(largePayload, { maxVolumeBytes: cap, dateStr: "2026-12-29" });
      assert.ok(largeVols.length >= 100, "临界小上限应触发 >=100 卷以覆盖 3 位数 totalParts: cap=" + cap);
      let hasMultiSessionVol = false;
      largeVols.forEach((v, idx) => {
        const parsed = JSON.parse(v.content);
        assert.equal(parsed.volume.part, idx + 1);
        assert.equal(parsed.volume.totalParts, largeVols.length);
        const actualUtf8Bytes = OrigBuffer.byteLength(v.content, "utf8");
        assert.equal(backup.byteLength(v.content), actualUtf8Bytes);
        if (v.sessionsCount > 1) {
          hasMultiSessionVol = true;
          assert.ok(
            actualUtf8Bytes <= cap,
            "大卷数临界分卷真实 UTF-8 字节数不得超出 maxVolumeBytes: cap=" + cap + ", part=" + v.part + ", actual=" + actualUtf8Bytes
          );
        }
      });
      assert.ok(hasMultiSessionVol, "临界上限场景应包含多会话分卷: cap=" + cap);
      const reassembledLarge = largeVols.flatMap((v) => JSON.parse(v.content).sessions);
      assert.deepEqual(
        reassembledLarge,
        largeSessions,
        "大卷数分卷重组后的全部会话记录必须与输入逐项完全一致: cap=" + cap
      );
    }

    global.Buffer = OrigBuffer;
    const withBufVols = backup.splitExportVolumes(edgePayload, { maxVolumeBytes: 600, dateStr: "2026-12-29" });
    assert.deepEqual(
      noBufVols.map((v) => ({ part: v.part, sessionsCount: v.sessionsCount, content: v.content })),
      withBufVols.map((v) => ({ part: v.part, sessionsCount: v.sessionsCount, content: v.content })),
      "无 Buffer 与有 Buffer 环境下分卷边界与输出内容必须完全一致"
    );
  } finally {
    global.Buffer = OrigBuffer;
  }

  // 验证 fetchFullCloudExport 回退使用 container.getState().preferences / summary 时同样剥离敏感字段
  const fallbackContainer = {
    isCloudRecordingEnabled: () => true,
    exportCloudData: () =>
      Promise.resolve({
        ok: true,
        data: {
          snapshotRevision: 9,
          exportedAt: "2026-12-29T00:00:00.000Z",
          sessions: [{ sessionId: "s1", openId: "leak_s", completedReps: 5 }],
          dailyStats: [{ dayKey: "2026-12-29", userId: "leak_d", completedSessions: 1 }]
        }
      }),
    getState: () => ({
      preferences: { dailyGoalGroups: 4, openId: "leak_pref", accessToken: "tok_pref" },
      summary: { totalSessions: 1, userId: "leak_sum", secret: "sec_sum" }
    })
  };
  const fallbackRes = await backup.fetchFullCloudExport(fallbackContainer);
  assert.equal(fallbackRes.ok, true);
  const fallbackJson = JSON.stringify(fallbackRes.payload);
  assert.ok(!fallbackJson.includes("openId"), "回退 preferences 严禁泄漏 openId");
  assert.ok(!fallbackJson.includes("accessToken"), "回退 preferences 严禁泄漏 accessToken");
  assert.ok(!fallbackJson.includes("userId"), "回退 summary 严禁泄漏 userId");
  assert.ok(!fallbackJson.includes("secret"), "回退 summary 严禁泄漏 secret");
  assert.equal(fallbackRes.payload.preferences.dailyGoalGroups, 4);
  assert.equal(fallbackRes.payload.summary.totalSessions, 1);

  // 验证存在待提交项时的提示分流（先重试提交 vs 仅导出已确认云端记录）
  cloud.state.offline = true;
  await appStore.submitSession({
    sessionId: "ses_exp_pending",
    planId: "plan_quick",
    planVersion: 1,
    endedAtMs: nowMs + 5000,
    offsetMin,
    completedReps: 8,
    durationSec: 40,
    finished: true
  });
  cloud.state.offline = false;

  const settings = makePage("pages/settings/settings.js");
  settings.onLoad();
  settings.onShow();

  modals = [];
  actionSheets = [];
  nextModalResult = { confirm: false, cancel: true }; // 选择「仅导出云端」
  nextActionSheetResult = { tapIndex: 0 };
  settings.onExport();
  assert.equal(modals.length, 1, "存在待提交项时必须先弹窗提示分流");
  assert.ok(modals[0].content.includes("待提交"));
  assert.equal(actionSheets.length, 1);

  // 验证发送成功与取消发送后均立即清理临时文件，且取消不写入剪贴板
  const clipBefore = clipboard.length;
  const okShare = await settings.exportFile({ pageLimit: 2 });
  assert.equal(okShare.ok, true);
  assert.equal(files.size, 0, "发送成功后必须立即删除临时导出文件");

  shareFileHandler = (o) => {
    assert.ok(files.has(o.filePath), "发送回调时临时文件应存在");
    if (o.complete) o.complete({ errMsg: "shareFileMessage:fail cancel" });
  };
  const cancelShare = await settings.exportFile({ pageLimit: 2 });
  assert.equal(cancelShare.cancelled, true);
  assert.equal(files.size, 0, "取消发送后必须立即删除临时导出文件");
  assert.equal(clipboard.length, clipBefore, "取消发送绝不得回退写入剪贴板");
  shareFileHandler = null;

  // 云端导出失败绝不以不完整本地缓存冒充全量导出
  cloud.state.failExport = true;
  const failRes = await settings.exportFile({ pageLimit: 2 });
  assert.equal(failRes.ok, false);
  assert.equal(files.size, 0);
  cloud.state.failExport = false;

  settings.onUnload();
});

// =========================================================================
// 5. T11：撤回并删除流程（无网严禁宣告删除成功 + 联网核验优先办理 + 在线状态查询）
// =========================================================================
test("T11 撤回并删除：无网严禁宣告成功并保存待删意向，联网核验原身份优先办理并可查状态", async () => {
  const cloud = resetAll();
  await appStore.openAccount({ consented: true });

  const settings = makePage("pages/settings/settings.js");
  settings.onLoad();
  settings.onShow();

  // 无网时发起撤回并删除
  cloud.state.offline = true;
  toasts = [];
  const offDel = await settings.executeWithdrawAndDelete();
  assert.equal(offDel.ok, false);
  assert.equal(offDel.offlinePending, true);
  assert.equal(appStore.getState().accountStatus, "deletion_pending_offline");
  assert.ok(appStore.getState().pendingDeletion, "必须持久化待删除意向");
  assert.ok(
    !toasts.some((t) => t.includes("删除成功")),
    "未联网时严禁宣告删除成功"
  );
  assert.ok(settings.data.deletionNotice.includes("尚未收到删除请求"));

  // 离线待删期间严禁继续采集提交
  const afterOffSubmit = await appStore.submitSession({
    sessionId: "ses_blocked_during_pending_del",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: Date.now(),
    offsetMin: core.getLocalOffsetMin(),
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  assert.equal(afterOffSubmit.state, "completed_local", "已撤回待删期间不得再向云端采集");

  // 联网后前台唤醒 handleAppShow：先核验原身份，再优先办理 account.delete
  cloud.state.offline = false;
  cloud.state.calls = [];
  const resumeDelRes = await appStore.handleAppShow();
  assert.equal(resumeDelRes.ok, true);
  const actions = cloud.state.calls.map((c) => c.action);
  assert.equal(actions[0], "account.resume", "联网后必须先核验原身份");
  assert.equal(actions[1], "account.delete", "原身份一致后优先办理云端删除");
  assert.equal(appStore.getState().accountStatus, "deleting");
  assert.equal(appStore.getState().pendingDeletion, null);

  // 查询 deletion.status（running -> completed）
  const st1 = await settings.onCheckDeletionStatus();
  assert.equal(st1.ok, true);
  assert.equal(st1.data.state, "running");
  assert.equal(appStore.getState().accountStatus, "deleting");

  const st2 = await settings.onCheckDeletionStatus();
  assert.equal(st2.ok, true);
  assert.equal(st2.data.state, "completed");
  assert.equal(appStore.getState().accountStatus, "idle");

  settings.onUnload();
});

// =========================================================================
// 6. T13：清理本机缓存不删云端数据且保留待提交项；丢弃待提交项需二次确认；设备偏好离线重置
// =========================================================================
test("T13 清理本机缓存保云端与待提交项；丢弃待提交项需二次确认；本机偏好独立重置", async () => {
  const cloud = resetAll();
  await appStore.openAccount({ consented: true });
  const offsetMin = core.getLocalOffsetMin();
  const nowMs = Date.now();

  // 写一条云端记录并加载月历缓存
  await appStore.submitSession({
    sessionId: "ses_t13_cloud",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: nowMs,
    offsetMin,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  await appStore.loadMonth(core.todayKey().slice(0, 7));

  // 断网再写一条待提交记录
  cloud.state.offline = true;
  await appStore.submitSession({
    sessionId: "ses_t13_pending",
    planId: "plan_quick",
    planVersion: 1,
    endedAtMs: nowMs + 1000,
    offsetMin,
    completedReps: 8,
    durationSec: 40,
    finished: true
  });

  // 写入一个残留临时导出文件
  files.set("/tmp/p3-export/tilemo-export-2026-12-29.json", "{}");

  const settings = makePage("pages/settings/settings.js");
  settings.onLoad();
  settings.onShow();

  // 离线修改本机体验偏好（无需联网）
  settings.onToggleSound();
  assert.equal(settings.data.sound, false);

  // 执行「清理本机缓存」
  const clearRes = settings.onClearLocalCache();
  assert.equal(clearRes.ok, true);
  assert.equal(files.size, 0, "临时导出文件应被清理");
  assert.equal(appStore.getMonthCache(core.todayKey().slice(0, 7)), null, "内存月历缓存应被清理");
  assert.equal(appStore.getState().outbox.totalCount, 1, "T13：清理本机缓存必须保留待提交项");
  assert.equal(cloud.state.sessions.length, 1, "T13：清理本机缓存不得删除云端数据");
  assert.equal(appStore.getState().accountStatus, "active");

  // 独立重置本机体验偏好：不影响待提交项与云端状态
  settings.onResetDevicePrefs();
  assert.equal(settings.data.sound, true);
  assert.equal(appStore.getState().outbox.totalCount, 1);

  // 丢弃待提交项：取消二次确认时保留，确认后才丢弃
  modals = [];
  nextModalResult = { confirm: false, cancel: true };
  settings.onDiscardOutbox();
  assert.equal(modals.length, 1);
  assert.equal(appStore.getState().outbox.totalCount, 1, "取消二次确认不得丢弃待提交项");

  nextModalResult = { confirm: true, cancel: false };
  settings.onDiscardOutbox();
  assert.equal(appStore.getState().outbox.totalCount, 0, "二次确认后丢弃待提交项");
  assert.equal(cloud.state.sessions.length, 1, "丢弃待提交项不得影响云端已有数据");

  settings.onUnload();
});

// =========================================================================
// 7. 全页面 / 组件 / 分享 / README 小程序部分文案扫描（无“仅保存在本机”旧承诺残留）
// =========================================================================
test("全页面、组件、分享与 README 小程序部分文案扫描：无旧本地存储承诺残留", () => {
  const forbiddenPatterns = [
    /数据仅保存在本机/,
    /数据保存在本机/,
    /训练记录保存在本机/,
    /本机已记录/,
    /本机还没有训练记录/
  ];

  const scanDirs = [
    path.join(ROOT, "pages"),
    path.join(ROOT, "components"),
    path.join(ROOT, "lib")
  ];

  function walk(dir, out) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (/\.(js|wxml|json)$/.test(entry.name)) out.push(full);
    }
  }

  const targetFiles = [];
  for (const d of scanDirs) walk(d, targetFiles);

  for (const file of targetFiles) {
    const content = fs.readFileSync(file, "utf8");
    // 排除 privacy.js 中明确注释说明旧承诺的注释行，检查所有实际文案
    const nonCommentLines = content
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    for (const re of forbiddenPatterns) {
      assert.ok(
        !re.test(nonCommentLines),
        `发现残留旧承诺 ${re} 于文件 ${path.relative(REPO_ROOT, file)}`
      );
    }
  }

  // 检查 README.md 微信小程序章节
  const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const mpStart = readme.indexOf("## 微信小程序体验版");
  const mpEnd = readme.indexOf("## 结构");
  assert.ok(mpStart !== -1 && mpEnd > mpStart, "README.md 缺少微信小程序章节");
  const mpSection = readme.slice(mpStart, mpEnd);
  for (const re of forbiddenPatterns) {
    assert.ok(!re.test(mpSection), `README.md 小程序章节残留旧承诺 ${re}`);
  }
  assert.ok(mpSection.includes("微信云开发"), "README.md 小程序章节应补充微信云开发同步说明");
  assert.ok(mpSection.includes("单独同意"), "README.md 小程序章节应补充单独同意说明");
  assert.ok(mpSection.includes("删除"), "README.md 小程序章节应补充删除说明");
});

// =========================================================================
// 8. 独立隐私页与 theme.watch 生命周期：onUnload 后必须精确注销主题监听器，不累积也不触发 setData
// =========================================================================
test("独立隐私页 onUnload 精确注销 theme.watch 监听器，主题变更不再触发已卸载页面 setData", () => {
  resetAll();
  const theme = require(path.join(ROOT, "lib/theme.js"));

  // 先验证 theme.watch 直接注册与注销传入同一回调引用
  let directCalls = 0;
  const unwatchDirect = theme.watch(() => {
    directCalls += 1;
  });
  assert.equal(themeChangeListeners.length, 1, "theme.watch 应注册 1 个系统主题监听器");
  emitThemeChange("dark");
  assert.equal(directCalls, 1, "注销前主题变更应触发回调");
  unwatchDirect();
  assert.equal(themeChangeListeners.length, 0, "注销后全局监听器列表应清零（需传入同一回调引用）");
  emitThemeChange("light");
  assert.equal(directCalls, 1, "注销后主题变更不得再次触发回调");

  // 验证独立隐私页反复进入/离开生命周期：挂载时响应主题变更，onUnload 后彻底注销且不再调用 setData
  for (let round = 0; round < 3; round += 1) {
    systemTheme = "light";
    const privacyPage = makePage("pages/privacy/privacy.js");
    let setDataCalls = 0;
    const origSetData = privacyPage.setData.bind(privacyPage);
    privacyPage.setData = function (patch, cb) {
      setDataCalls += 1;
      return origSetData(patch, cb);
    };

    privacyPage.onLoad();
    privacyPage.onShow();
    assert.equal(themeChangeListeners.length, 1, "进入隐私页后应仅存在 1 个主题监听器");

    const callsBeforeThemeChange = setDataCalls;
    emitThemeChange("dark");
    assert.equal(
      setDataCalls,
      callsBeforeThemeChange + 1,
      "隐私页挂载期间系统主题变更应触发 setData"
    );
    assert.equal(privacyPage.data.themeClass, "t-dark");
    assert.equal(privacyPage.data.themeMode, "dark");

    privacyPage.onUnload();
    assert.equal(themeChangeListeners.length, 0, "离开隐私页 onUnload 后必须注销主题监听器");
    assert.equal(privacyPage.unwatch, null, "onUnload 后应清空 unwatch 引用");

    const callsAfterUnload = setDataCalls;
    emitThemeChange("light");
    emitThemeChange("dark");
    assert.equal(
      setDataCalls,
      callsAfterUnload,
      "隐私页卸载后系统主题变更不得再对已卸载页面调用 setData"
    );
  }
});

(async () => {
  console.log("\n=== P3 四页云状态、导出与撤回删除自动化合成测试 ===");
  for (const item of tests) {
    try {
      await item.fn();
      results.push("PASS " + item.name);
    } catch (e) {
      results.push(
        "FAIL " +
          item.name +
          " -> " +
          e.message +
          "\n" +
          (e.stack || "").split("\n").slice(1, 5).join("\n")
      );
    }
  }
  console.log(results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL")).length;
  setTimeout(() => process.exit(failed ? 1 : 0), 20);
})();
