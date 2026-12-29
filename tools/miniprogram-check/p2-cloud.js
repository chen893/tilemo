// P2 自动化合成测试（无真机 / 无真实凭据）：
// 覆盖 T01、T02(换机恢复)、T03、T04、T05、T06(断网补交+满存储+退避)、T07(跨午夜与跨日补交)、
// T09(换账号/迟到响应/隔离)、T11(STALE_EPOCH/ACCOUNT_DELETING)、T12(环境映射隔离) 及零 tgm:* 键约束。

const path = require("path");
const assert = require("node:assert/strict");

const ROOT = path.resolve(__dirname, "../../apps/miniprogram");

// 构建独立可控的 wx 运行时桩
function createWxEnv(opts = {}) {
  const storage = new Map();
  const cloudCalls = [];
  const cloudInitCalls = [];
  let accountInfo = opts.accountInfo || {
    miniProgram: {
      appId: "wx_test_appid_001",
      envVersion: "develop"
    }
  };
  let storageFull = false;

  const wxMock = {
    getAccountInfoSync: () => accountInfo,
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ""),
    setStorageSync: (k, v) => {
      if (storageFull) {
        const err = new Error("setStorageSync:fail exceed storage item max length");
        err.errMsg = "setStorageSync:fail exceed storage item max length";
        throw err;
      }
      storage.set(k, v);
    },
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
    showToast: () => {},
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
    env: { USER_DATA_PATH: "/tmp" },
    getFileSystemManager: () => ({
      readdirSync: () => [],
      unlinkSync: () => {},
      writeFileSync: () => {}
    }),
    cloud: {
      init: (cfg) => {
        cloudInitCalls.push(cfg);
      },
      callFunction: (req) => {
        cloudCalls.push(req);
        if (opts.onCallFunction) {
          return Promise.resolve({ result: opts.onCallFunction(req) });
        }
        return Promise.resolve({
          result: {
            ok: false,
            requestId: req.data && req.data.requestId,
            error: { code: "TEMPORARY", message: "mock cloud unavailable" }
          }
        });
      }
    }
  };

  return {
    wx: wxMock,
    storage,
    cloudCalls,
    cloudInitCalls,
    setAccountInfo: (next) => {
      accountInfo = next;
    },
    setStorageFull: (flag) => {
      storageFull = !!flag;
    }
  };
}

// 对齐 PR #2 v1 契约的内存模拟云端服务
function createMockV1Server() {
  const VALID_PLANS = {
    plan_beginner: 10,
    plan_steady: 12,
    plan_advanced: 15,
    plan_quick: 8
  };

  const accounts = new Map(); // openId -> accountRecord
  let currentOpenId = "openid_user_A";
  let epochSeq = 1;
  let accountSeq = 1;
  let forceError = null; // (envelope) => errorResponse | null
  const callHistory = [];

  function computeDayKey(endedAtMs, offsetMin) {
    const shifted = new Date(endedAtMs + offsetMin * 60000);
    const pad2 = (n) => (n < 10 ? "0" : "") + n;
    return (
      shifted.getUTCFullYear() +
      "-" +
      pad2(shifted.getUTCMonth() + 1) +
      "-" +
      pad2(shifted.getUTCDate())
    );
  }

  function buildSummary(acct, offsetMin) {
    const todayKey = computeDayKey(Date.now(), offsetMin || 480);
    const todayRec = acct.days.get(todayKey) || {
      dayKey: todayKey,
      goalGroups: acct.preferences.dailyGoalGroups,
      completedCount: 0,
      partialCount: 0,
      revision: acct.revision
    };
    let totalDays = 0;
    let completedSessions = 0;
    let partialSessions = 0;
    let metDays = 0;
    for (const d of acct.days.values()) {
      if (d.completedCount + d.partialCount > 0) totalDays++;
      completedSessions += d.completedCount;
      partialSessions += d.partialCount;
      if (d.completedCount >= d.goalGroups) metDays++;
    }
    const streakCurrent = todayRec.completedCount >= todayRec.goalGroups ? 1 : 0;
    return {
      today: Object.assign({}, todayRec),
      streak: { current: streakCurrent, longest: Math.max(acct.longestStreak || 0, streakCurrent) },
      totals: { totalDays, completedSessions, partialSessions, metDays }
    };
  }

  function handleEnvelope(envelope) {
    callHistory.push({
      openId: currentOpenId,
      envelope: JSON.parse(JSON.stringify(envelope))
    });

    if (forceError) {
      const injected = typeof forceError === "function" ? forceError(envelope) : forceError;
      if (injected) {
        return {
          ok: false,
          requestId: envelope.requestId,
          error: injected
        };
      }
    }

    const action = envelope.action;
    const data = envelope.data || {};
    const acct = accounts.get(currentOpenId);

    if (action === "account.open") {
      if (data.consented !== true) {
        return {
          ok: false,
          requestId: envelope.requestId,
          error: { code: "CONSENT_REQUIRED", message: "未同意隐私说明" }
        };
      }
      if (acct && acct.status === "deleting") {
        return {
          ok: false,
          requestId: envelope.requestId,
          error: { code: "ACCOUNT_DELETING", message: "账号正在删除中" }
        };
      }
      if (!acct) {
        const created = {
          accountId: "acct_" + String(accountSeq++).padStart(6, "0"),
          dataEpoch: "epoch_" + String(epochSeq++).padStart(6, "0"),
          status: "active",
          consentVersion: data.consentVersion || "2026-12-v1",
          revision: 1,
          preferences: {
            dailyGoalGroups: 3,
            defaultPlanId: "plan_beginner",
            version: 1,
            updatedAt: Date.now()
          },
          sessions: new Map(), // sessionId -> item
          days: new Map(), // dayKey -> daySummary
          longestStreak: 0
        };
        accounts.set(currentOpenId, created);
        return {
          ok: true,
          requestId: envelope.requestId,
          data: {
            accountId: created.accountId,
            dataEpoch: created.dataEpoch,
            status: "active",
            consentVersion: created.consentVersion,
            revision: created.revision,
            created: true,
            preferences: Object.assign({}, created.preferences),
            summary: buildSummary(created, data.offsetMin)
          }
        };
      }
      return {
        ok: true,
        requestId: envelope.requestId,
        data: {
          accountId: acct.accountId,
          dataEpoch: acct.dataEpoch,
          status: "active",
          consentVersion: acct.consentVersion,
          revision: acct.revision,
          created: false,
          preferences: Object.assign({}, acct.preferences),
          summary: buildSummary(acct, data.offsetMin)
        }
      };
    }

    if (action === "account.resume") {
      if (!acct) {
        return {
          ok: false,
          requestId: envelope.requestId,
          error: { code: "CONSENT_REQUIRED", message: "尚未开启云端记录" }
        };
      }
      if (acct.status === "deleting") {
        return {
          ok: false,
          requestId: envelope.requestId,
          error: { code: "ACCOUNT_DELETING", message: "账号正在删除中" }
        };
      }
      return {
        ok: true,
        requestId: envelope.requestId,
        data: {
          accountId: acct.accountId,
          dataEpoch: acct.dataEpoch,
          epochChanged: !!(data.lastDataEpoch && data.lastDataEpoch !== acct.dataEpoch),
          status: "active",
          consentVersion: acct.consentVersion,
          revision: acct.revision,
          preferences: Object.assign({}, acct.preferences),
          summary: buildSummary(acct, data.offsetMin)
        }
      };
    }

    // 其余动作需要有效账号与 dataEpoch
    if (!acct) {
      return {
        ok: false,
        requestId: envelope.requestId,
        error: { code: "CONSENT_REQUIRED", message: "尚未开启云端记录" }
      };
    }
    if (acct.status === "deleting") {
      return {
        ok: false,
        requestId: envelope.requestId,
        error: { code: "ACCOUNT_DELETING", message: "账号正在删除中" }
      };
    }
    if (envelope.dataEpoch !== acct.dataEpoch) {
      return {
        ok: false,
        requestId: envelope.requestId,
        error: { code: "STALE_EPOCH", message: "数据代次已过期" }
      };
    }

    if (action === "session.create") {
      const planReps = VALID_PLANS[data.planId];
      if (!planReps || data.planVersion !== 1 || data.completedReps < 1 || data.completedReps > planReps) {
        return {
          ok: false,
          requestId: envelope.requestId,
          error: { code: "INVALID_INPUT", message: "方案或完成次数不合法" }
        };
      }
      const existing = acct.sessions.get(data.sessionId);
      if (existing) {
        const same =
          existing.planId === data.planId &&
          existing.planVersion === data.planVersion &&
          existing.endedAtMs === data.endedAtMs &&
          existing.offsetMin === data.offsetMin &&
          existing.completedReps === data.completedReps &&
          existing.durationSec === data.durationSec &&
          existing.finished === data.finished;
        if (!same) {
          return {
            ok: false,
            requestId: envelope.requestId,
            error: { code: "ID_CONFLICT", message: "同一 sessionId 对应内容不一致" }
          };
        }
        return {
          ok: true,
          requestId: envelope.requestId,
          data: {
            sessionId: existing.sessionId,
            duplicate: true,
            revision: acct.revision,
            day: Object.assign({}, acct.days.get(existing.dayKey))
          }
        };
      }

      const dayKey = computeDayKey(data.endedAtMs, data.offsetMin);
      acct.revision += 1;
      const dayRec = acct.days.get(dayKey) || {
        dayKey,
        goalGroups: acct.preferences.dailyGoalGroups,
        completedCount: 0,
        partialCount: 0,
        revision: acct.revision
      };
      if (data.finished) dayRec.completedCount += 1;
      else dayRec.partialCount += 1;
      dayRec.revision = acct.revision;
      acct.days.set(dayKey, dayRec);

      const item = Object.assign({}, data, {
        dayKey,
        receivedAt: Date.now(),
        revision: acct.revision
      });
      acct.sessions.set(data.sessionId, item);

      return {
        ok: true,
        requestId: envelope.requestId,
        data: {
          sessionId: item.sessionId,
          duplicate: false,
          revision: acct.revision,
          day: Object.assign({}, dayRec)
        }
      };
    }

    if (action === "history.month") {
      const days = [];
      for (const d of acct.days.values()) {
        if (d.dayKey.startsWith(data.month)) days.push(Object.assign({}, d));
      }
      return {
        ok: true,
        requestId: envelope.requestId,
        data: { month: data.month, revision: acct.revision, days }
      };
    }

    if (action === "history.day") {
      const items = [];
      for (const s of acct.sessions.values()) {
        if (s.dayKey === data.dayKey) items.push(Object.assign({}, s));
      }
      const day = acct.days.get(data.dayKey) || {
        dayKey: data.dayKey,
        goalGroups: acct.preferences.dailyGoalGroups,
        completedCount: 0,
        partialCount: 0,
        revision: acct.revision
      };
      return {
        ok: true,
        requestId: envelope.requestId,
        data: { day: Object.assign({}, day), items, nextCursor: null }
      };
    }

    if (action === "preferences.update") {
      if (data.expectedVersion !== acct.preferences.version) {
        return {
          ok: false,
          requestId: envelope.requestId,
          error: {
            code: "VERSION_CONFLICT",
            message: "偏好设置已被其他设备更新",
            details: { preferences: Object.assign({}, acct.preferences) }
          }
        };
      }
      if (typeof data.dailyGoalGroups === "number") {
        acct.preferences.dailyGoalGroups = data.dailyGoalGroups;
      }
      if (typeof data.defaultPlanId === "string") {
        acct.preferences.defaultPlanId = data.defaultPlanId;
      }
      acct.preferences.version += 1;
      acct.preferences.updatedAt = Date.now();
      acct.revision += 1;
      return {
        ok: true,
        requestId: envelope.requestId,
        data: {
          revision: acct.revision,
          preferences: Object.assign({}, acct.preferences)
        }
      };
    }

    return {
      ok: false,
      requestId: envelope.requestId,
      error: { code: "INVALID_INPUT", message: "未实现的测试动作: " + action }
    };
  }

  return {
    accounts,
    callHistory,
    handleEnvelope,
    setCurrentOpenId: (id) => {
      currentOpenId = id;
    },
    setForceError: (errOrFn) => {
      forceError = errOrFn;
    },
    bumpEpoch: (openId) => {
      const acct = accounts.get(openId || currentOpenId);
      if (acct) acct.dataEpoch = "epoch_" + String(epochSeq++).padStart(6, "0");
    },
    markDeleting: (openId) => {
      const acct = accounts.get(openId || currentOpenId);
      if (acct) acct.status = "deleting";
    }
  };
}

const VALID_TEST_ENV_CONFIG = {
  functionName: "tilemoApi",
  consentVersion: "2026-12-v1",
  channels: {
    develop: {
      envTier: "dev",
      envId: "tilemo-dev-env-001",
      allowedAppIds: ["wx_test_appid_001"]
    },
    trial: {
      envTier: "dev",
      envId: "tilemo-dev-env-001",
      allowedAppIds: ["wx_test_appid_001"]
    },
    release: {
      envTier: "prod",
      envId: "tilemo-prod-env-001",
      allowedAppIds: ["wx_test_appid_001"]
    }
  },
  prodEnvIds: ["tilemo-prod-env-001"]
};

function clearMiniprogramModuleCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(ROOT)) delete require.cache[key];
  }
}

function makePlayerInstance() {
  let compCfg = null;
  global.Component = (cfg) => {
    compCfg = cfg;
  };
  delete require.cache[require.resolve(path.join(ROOT, "components/player/player.js"))];
  require(path.join(ROOT, "components/player/player.js"));
  const inst = Object.assign({}, compCfg.methods);
  inst.data = JSON.parse(JSON.stringify(compCfg.data || {}));
  inst.events = [];
  inst.setData = function (patch, cb) {
    Object.assign(this.data, patch);
    if (cb) cb();
  };
  inst.triggerEvent = (name, detail) => inst.events.push({ name, detail });
  inst.createSelectorQuery = () => ({
    select: () => ({
      fields: () => ({
        exec: () => {}
      })
    })
  });
  compCfg.lifetimes.attached.call(inst);
  return inst;
}

function loadAppInstance() {
  let appCfg = null;
  global.App = (cfg) => {
    appCfg = cfg;
  };
  delete require.cache[require.resolve(path.join(ROOT, "app.js"))];
  require(path.join(ROOT, "app.js"));
  return appCfg;
}

const results = [];
async function runCase(name, fn) {
  try {
    await fn();
    results.push("PASS " + name);
  } catch (e) {
    results.push("FAIL " + name + " -> " + e.message + "\n" + (e.stack || "").split("\n").slice(1, 4).join("\n"));
  }
}

async function main() {
  // 1. T01：启动隔离 + 未开启云端记录完成训练，0 云请求、0 持久化、0 tgm:* 键
  await runCase("T01 未开启云端记录完成训练：0 云请求、0 持久化", async () => {
    clearMiniprogramModuleCache();
    const server = createMockV1Server();
    const env = createWxEnv({ onCallFunction: (req) => server.handleEnvelope(req.data) });
    global.wx = env.wx;
    global.getApp = () => ({ globalData: {} });

    const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);

    const appCfg = loadAppInstance();
    appCfg.onLaunch();
    appCfg.onShow();

    assert.equal(env.cloudInitCalls.length, 0, "启动与未同意 onShow 不应初始化 wx.cloud");
    assert.equal(env.cloudCalls.length, 0, "未同意前不应有任何云调用");

    const appStore = require(path.join(ROOT, "utils/app-store.js"));
    const player = makePlayerInstance();
    const plan = appStore.getStore().getPlans()[0];
    player.start(plan);
    player.metro.beginRunning();
    player.metro.finishAll(true);

    assert.equal(player.data.saveState, "completed_local");
    assert.equal(env.cloudCalls.length, 0, "未开启云记录完成训练后云调用必须为 0");
    const keys = Array.from(env.storage.keys());
    assert.equal(keys.filter((k) => k.startsWith("tgm:")).length, 0, "严禁写入 tgm:* 旧键");
    assert.equal(keys.filter((k) => k.includes(":outbox:")).length, 0, "未开启云记录不应写入 outbox");

    player.onDoneOk();
    player.metro.dispose();
  });

  // 2. T02 / 换机恢复：账号 A 在设备一保存训练后，设备二恢复看到同一条记录与今日进度
  await runCase("T02 换机恢复：设备一提交后设备二恢复看到同一条记录与今日进度", async () => {
    clearMiniprogramModuleCache();
    const server = createMockV1Server();

    // 设备一
    const env1 = createWxEnv({ onCallFunction: (req) => server.handleEnvelope(req.data) });
    global.wx = env1.wx;
    global.getApp = () => ({ globalData: {} });
    const cloudEnv1 = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv1.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);
    const appStore1 = require(path.join(ROOT, "utils/app-store.js"));

    const openRes = await appStore1.openAccount({ consented: true });
    assert.equal(openRes.ok, true);

    const player1 = makePlayerInstance();
    const plan = appStore1.getStore().getPlans()[0]; // plan_beginner: 10 reps
    player1.start(plan);
    const sessionId1 = player1.currentSessionId;
    player1.metro.beginRunning();
    player1.metro.finishAll(true);
    await player1.lastSubmitPromise;
    assert.equal(player1.data.saveState, "saved_cloud");
    assert.equal(appStore1.getTodayProgress().done, 1);
    player1.onDoneOk();
    player1.metro.dispose();

    // 设备二（全新空本地存储）
    clearMiniprogramModuleCache();
    const env2 = createWxEnv({ onCallFunction: (req) => server.handleEnvelope(req.data) });
    global.wx = env2.wx;
    global.getApp = () => ({ globalData: {} });
    const cloudEnv2 = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv2.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);
    const appStore2 = require(path.join(ROOT, "utils/app-store.js"));
    const core2 = require(path.join(ROOT, "lib/core.js"));

    const resumeRes = await appStore2.resumeAccount();
    assert.equal(resumeRes.ok, true);
    assert.equal(appStore2.getTodayProgress().done, 1, "设备二应看到今日进度 done=1");

    const dayRes = await appStore2.loadDay(core2.todayKey());
    assert.equal(dayRes.ok, true);
    assert.equal(dayRes.data.items.length, 1);
    assert.equal(dayRes.data.items[0].sessionId, sessionId1, "设备二应看到同一条 sessionId 记录");
  });

  // 3. T03 / T04：完成+关弹窗+分享仅提交 1 次；暂停/继续复用同 sessionId；准备取消 0 记录；练 3 次提前结束计部分训练；v1 方案校验表
  await runCase("T03/T04 幂等单次提交、准备取消 0 记录、提前结束计部分训练与方案校验表", async () => {
    clearMiniprogramModuleCache();
    const server = createMockV1Server();
    const env = createWxEnv({ onCallFunction: (req) => server.handleEnvelope(req.data) });
    global.wx = env.wx;
    global.getApp = () => ({ globalData: {} });
    const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);
    const appStore = require(path.join(ROOT, "utils/app-store.js"));

    // 校验内置方案对齐 v1（10/12/15/8 + planVersion: 1）
    const plans = appStore.getStore().getPlans();
    const planRepsMap = {};
    for (const p of plans) {
      assert.equal(p.planVersion, 1);
      planRepsMap[p.id] = p.reps * p.sets;
    }
    assert.deepEqual(planRepsMap, {
      plan_beginner: 10,
      plan_steady: 12,
      plan_advanced: 15,
      plan_quick: 8
    });

    await appStore.openAccount({ consented: true });
    // 将每日目标设为 1，便于验证云端确认回执后触发 DAY 1 里程碑
    await appStore.updateCloudPreferences({ dailyGoalGroups: 1 });

    // A. 准备阶段取消：0 记录
    const pPrep = makePlayerInstance();
    pPrep.start(plans[0]);
    pPrep.onCloseTap();
    pPrep.metro.dispose();
    assert.equal(
      server.callHistory.filter((c) => c.envelope.action === "session.create").length,
      0,
      "准备阶段取消不得提交 session.create"
    );

    // B. 完成整组（含暂停/继续）+ onShare + onDoneOk + onCloseTap -> 仅提交 1 次且触发里程碑
    const pFull = makePlayerInstance();
    pFull.start(plans[0]);
    const sid = pFull.currentSessionId;
    pFull.metro.beginRunning();
    pFull.onTogglePause();
    assert.equal(pFull.currentSessionId, sid, "暂停不得更换 sessionId");
    pFull.onTogglePause();
    assert.equal(pFull.currentSessionId, sid, "继续不得更换 sessionId");
    pFull.metro.finishAll(true);
    await pFull.lastSubmitPromise;
    assert.equal(pFull.data.saveState, "saved_cloud");
    pFull.onShare();
    pFull.onDoneOk();
    pFull.onCloseTap();
    pFull.metro.dispose();

    const createsAfterFull = server.callHistory.filter((c) => c.envelope.action === "session.create");
    assert.equal(createsAfterFull.length, 1, "完成后关弹窗/分享/返回只能提交 1 次");
    assert.equal(createsAfterFull[0].envelope.data.sessionId, sid);
    assert.equal(createsAfterFull[0].envelope.data.finished, true);
    assert.equal(createsAfterFull[0].envelope.data.completedReps, 10);
    assert.equal(createsAfterFull[0].envelope.data.planVersion, 1);
    const closeEv = pFull.events.find((e) => e.name === "close");
    assert.ok(closeEv && closeEv.detail && closeEv.detail.milestone && closeEv.detail.milestone.value === 1, "云端确认达标后应触发 DAY 1 里程碑");

    // C. 练 3 次提前结束计部分训练
    const pPartial = makePlayerInstance();
    pPartial.start(plans[0]);
    pPartial.metro.beginRunning();
    for (let i = 0; i < 3; i++) {
      pPartial.metro.onPhaseEnd(); // contract -> relax
      pPartial.metro.onPhaseEnd(); // relax -> +1 rep
    }
    pPartial.onEnd();
    await pPartial.lastSubmitPromise;
    pPartial.metro.dispose();

    const createsAfterPartial = server.callHistory.filter((c) => c.envelope.action === "session.create");
    assert.equal(createsAfterPartial.length, 2);
    assert.equal(createsAfterPartial[1].envelope.data.completedReps, 3);
    assert.equal(createsAfterPartial[1].envelope.data.finished, false);
    assert.equal(appStore.getState().summary.today.completedCount, 1);
    assert.equal(appStore.getState().summary.today.partialCount, 1);
  });

  // 4. T05：响应丢失按原 sessionId 重发 3 次仅计 1 组；篡改同 ID 返回 ID_CONFLICT 且不自动换 ID
  await runCase("T05 响应丢失重发 3 次仅计 1 组；同 ID 篡改返回 ID_CONFLICT 且不自动换 ID", async () => {
    clearMiniprogramModuleCache();
    const server = createMockV1Server();
    let dropResponseOnce = false;
    const env = createWxEnv({
      onCallFunction: (req) => {
        const res = server.handleEnvelope(req.data);
        if (dropResponseOnce && req.data.action === "session.create") {
          dropResponseOnce = false;
          // 模拟服务端已落库但回包丢失（网络超时）
          return {
            ok: false,
            requestId: req.data.requestId,
            error: { code: "TEMPORARY", message: "网络超时" }
          };
        }
        return res;
      }
    });
    global.wx = env.wx;
    global.getApp = () => ({ globalData: {} });
    const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);
    const appStore = require(path.join(ROOT, "utils/app-store.js"));
    const sessionsService = require(path.join(ROOT, "services/sessions.js"));

    await appStore.openAccount({ consented: true });
    const payload = {
      sessionId: "ses_t05_fixed_001",
      planId: "plan_beginner",
      planVersion: 1,
      endedAtMs: Date.now(),
      offsetMin: 480,
      completedReps: 10,
      durationSec: 60,
      finished: true
    };

    // 首次提交：服务端已写入，但客户端收到网络超时 -> 留在 outbox
    dropResponseOnce = true;
    const first = await appStore.submitSession(payload);
    assert.equal(first.state, "queued_offline");
    assert.equal(appStore.getState().outbox.totalCount, 1);

    // 用原 sessionId 再重发 3 次（outbox flush + 2 次直接重复调用）
    await appStore.flushOutbox({ force: true });
    assert.equal(appStore.getState().outbox.totalCount, 0, "收到 duplicate: true 后应移出队列");
    const epoch = appStore.getState().account.dataEpoch;
    const dup2 = await sessionsService.createSession(payload, { dataEpoch: epoch });
    const dup3 = await sessionsService.createSession(payload, { dataEpoch: epoch });
    assert.equal(dup2.ok, true);
    assert.equal(dup2.data.duplicate, true);
    assert.equal(dup3.ok, true);
    assert.equal(dup3.data.duplicate, true);
    assert.equal(appStore.getState().summary.today.completedCount, 1, "重发 3 次只能计 1 组");

    // 篡改同 sessionId 内容 -> 返回 ID_CONFLICT，outbox 绝不自动换 sessionId
    const tampered = Object.assign({}, payload, { completedReps: 8, finished: false });
    const conflictRes = await appStore.submitSession(tampered);
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.state, "conflict");
    assert.equal(conflictRes.error.code, "ID_CONFLICT");

    const snap = appStore.getState().outbox;
    assert.equal(snap.blockedConflictCount, 1);
    assert.equal(snap.items[0].sessionId, "ses_t05_fixed_001", "冲突时绝不能自动更换 sessionId");
    assert.ok(snap.items[0].lastRequestIdMasked.includes("..."), "应保留脱敏 requestId");

    // 用户显式丢弃冲突项
    const discarded = appStore.getContainer().outbox.discardItem("ses_t05_fixed_001");
    assert.equal(discarded, true);
    assert.equal(appStore.getState().outbox.totalCount, 0);
  });

  // 5. T06：断网暂存 -> 重启联网核验补交 1 次；模拟满存储不得误报成功；退避策略
  await runCase("T06 断网暂存重启补交 1 次、满存储不误报成功与退避策略", async () => {
    clearMiniprogramModuleCache();
    const server = createMockV1Server();
    const env = createWxEnv({ onCallFunction: (req) => server.handleEnvelope(req.data) });
    global.wx = env.wx;
    global.getApp = () => ({ globalData: {} });
    const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);
    const appStore = require(path.join(ROOT, "utils/app-store.js"));

    await appStore.openAccount({ consented: true });
    const acct = appStore.getState().account;

    // 模拟断网
    server.setForceError({ code: "TEMPORARY", message: "网络连接不可用" });

    const player = makePlayerInstance();
    player.start(appStore.getStore().getPlans()[0]);
    const offlineSessionId = player.currentSessionId;
    player.metro.beginRunning();
    player.metro.finishAll(true);
    await player.lastSubmitPromise;
    assert.equal(player.data.saveState, "queued_offline");
    assert.equal(player.data.saveStatusText, "已暂存，联网后提交");
    assert.equal(player.pendingMilestone, null, "离线暂存未获云端确认时不得触发里程碑");
    player.onDoneOk();
    player.metro.dispose();

    // 验证 outbox 存储键按 tilemo:wx:v1:outbox:<envId>:<accountId>:<dataEpoch> 隔离
    const expectedKey = `tilemo:wx:v1:outbox:tilemo-dev-env-001:${acct.accountId}:${acct.dataEpoch}`;
    assert.ok(env.storage.has(expectedKey), "outbox 存储键未按作用域隔离: " + expectedKey);

    // 模拟重启应用 + 恢复网络 + onShow 重新核验与补交
    server.setForceError(null);
    clearMiniprogramModuleCache();
    global.wx = env.wx; // 保留同一个本地存储
    global.getApp = () => ({ globalData: {} });
    const cloudEnv2 = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv2.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);
    const appStore2 = require(path.join(ROOT, "utils/app-store.js"));

    const showRes = await appStore2.handleAppShow();
    assert.equal(showRes.ok, true);
    assert.equal(appStore2.getState().outbox.totalCount, 0, "补交成功后队列应清空");
    const committed = server.accounts.get("openid_user_A").sessions.get(offlineSessionId);
    assert.ok(committed, "重启联网后应补交成功");
    const successCreates = server.callHistory.filter(
      (c) => c.envelope.action === "session.create" && c.envelope.data.sessionId === offlineSessionId
    );
    // 第 1 次断网失败 + 第 2 次补交成功
    assert.equal(successCreates.length, 2);
    assert.equal(server.accounts.get("openid_user_A").sessions.size, 1, "服务端只能计 1 条记录");

    // 模拟满存储 + 云端失败：绝不能误报成功或已暂存
    env.setStorageFull(true);
    server.setForceError({ code: "TEMPORARY", message: "服务暂不可用" });
    const pFullStorage = makePlayerInstance();
    pFullStorage.start(appStore2.getStore().getPlans()[0]);
    pFullStorage.metro.beginRunning();
    pFullStorage.metro.finishAll(true);
    const fullRes = await pFullStorage.lastSubmitPromise;
    assert.equal(fullRes.ok, false, "满存储且云端失败必须返回 ok=false");
    assert.equal(fullRes.state, "save_failed");
    assert.equal(fullRes.persistFailed, true);
    assert.equal(pFullStorage.data.saveState, "save_failed", "播放器绝不能误报已保存或已暂存");
    pFullStorage.onDoneOk();
    pFullStorage.metro.dispose();

    // 验证退避策略：RATE_LIMITED 遵守 retryAfterMs，4 次 TEMPORARY 后转 paused_retry
    env.setStorageFull(false);
    let fakeNow = 1000000;
    const outboxLib = require(path.join(ROOT, "services/outbox.js"));
    const ob = new outboxLib.OutboxManager({ now: () => fakeNow });
    ob.switchScope("tilemo-dev-env-001", acct.accountId, acct.dataEpoch);
    server.setForceError({ code: "RATE_LIMITED", message: "请求频繁", retryAfterMs: 12345 });
    await ob.enqueueAndSubmit({
      sessionId: "ses_backoff_001",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: Date.now(),
      offsetMin: 480,
      completedReps: 8,
      durationSec: 40,
      finished: true
    });
    assert.equal(ob.getSnapshot().items[0].nextRetryAt, fakeNow + 12345, "应严格遵守 retryAfterMs");

    // 连续 4 次 TEMPORARY（无 retryAfterMs）后第 5 次转 paused_retry
    server.setForceError({ code: "TEMPORARY", message: "临时错误" });
    const ob2 = new outboxLib.OutboxManager({ now: () => fakeNow });
    ob2.switchScope("tilemo-dev-env-001", acct.accountId, "epoch_backoff_test");
    await ob2.enqueueAndSubmit({
      sessionId: "ses_backoff_002",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: Date.now(),
      offsetMin: 480,
      completedReps: 8,
      durationSec: 40,
      finished: true
    });
    // attempts=1 -> +2000ms
    assert.equal(ob2.getSnapshot().items[0].nextRetryAt, fakeNow + 2000);
    for (const expectedDelay of [5000, 15000, 60000]) {
      fakeNow += 70000;
      await ob2.flush();
      assert.equal(ob2.getSnapshot().items[0].nextRetryAt, fakeNow + expectedDelay);
    }
    fakeNow += 70000;
    await ob2.flush();
    assert.equal(ob2.getSnapshot().items[0].status, "paused_retry", "超过 4 次前台退避后应暂停");
  });

  // 6. T07：跨午夜结束（23:59→00:01）归次日；断网跨日补交仍保留原结束时刻与时差
  await runCase("T07 跨午夜归次日与断网跨日补交保留原结束时刻与时差", async () => {
    clearMiniprogramModuleCache();
    const server = createMockV1Server();
    const env = createWxEnv({ onCallFunction: (req) => server.handleEnvelope(req.data) });
    global.wx = env.wx;
    global.getApp = () => ({ globalData: {} });
    const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);
    const appStore = require(path.join(ROOT, "utils/app-store.js"));
    const core = require(path.join(ROOT, "lib/core.js"));

    await appStore.openAccount({ consented: true });

    // A. 东八区 2026-12-01 00:01:00（UTC 为 2026-11-30 16:01:00）
    const crossMidnightMs = Date.UTC(2026, 10, 30, 16, 1, 0);
    assert.equal(core.computeDayKey(crossMidnightMs, 480), "2026-12-01");
    const r1 = await appStore.submitSession({
      sessionId: "ses_midnight_001",
      planId: "plan_beginner",
      planVersion: 1,
      endedAtMs: crossMidnightMs,
      offsetMin: 480,
      completedReps: 10,
      durationSec: 120,
      finished: true
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.day.dayKey, "2026-12-01", "跨午夜 00:01 应归次日 2026-12-01");

    // B. 东八区 2026-11-30 23:55:00 断网暂存，次日 08:30 补交仍归 2026-11-30
    const beforeMidnightMs = Date.UTC(2026, 10, 30, 15, 55, 0);
    server.setForceError({ code: "TEMPORARY", message: "offline" });
    const qRes = await appStore.submitSession({
      sessionId: "ses_late_flush_001",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: beforeMidnightMs,
      offsetMin: 480,
      completedReps: 8,
      durationSec: 40,
      finished: true
    });
    assert.equal(qRes.state, "queued_offline");

    // 模拟次日恢复网络补交
    server.setForceError(null);
    await appStore.flushOutbox({ force: true });
    const saved = server.accounts.get("openid_user_A").sessions.get("ses_late_flush_001");
    assert.equal(saved.endedAtMs, beforeMidnightMs, "补交必须保留原 endedAtMs");
    assert.equal(saved.offsetMin, 480, "补交必须保留原 offsetMin");
    assert.equal(saved.dayKey, "2026-11-30", "跨日补交必须归属原训练日期 2026-11-30");
  });

  // 7. T09 / T11 / T12：换账号/换代次丢弃迟到响应并隔离旧队列、STALE_EPOCH/ACCOUNT_DELETING、onHide 遮蔽、体验包误指生产阻断
  await runCase("T09/T11/T12 换账号丢弃迟到响应、STALE_EPOCH/ACCOUNT_DELETING 隔离与环境错配阻断", async () => {
    clearMiniprogramModuleCache();
    const server = createMockV1Server();
    let holdMonthResolve = null;
    const env = createWxEnv({
      onCallFunction: (req) => {
        if (req.data.action === "history.month" && req.data.data.month === "2026-11") {
          return new Promise((resolve) => {
            holdMonthResolve = () => resolve(server.handleEnvelope(req.data));
          });
        }
        return server.handleEnvelope(req.data);
      }
    });
    global.wx = env.wx;
    global.getApp = () => ({ globalData: {} });
    const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);
    const appStore = require(path.join(ROOT, "utils/app-store.js"));

    // 账号 A 登录并写入一条离线记录
    await appStore.openAccount({ consented: true });
    const acctA = appStore.getState().account;

    // 发起一个慢请求（history.month 2026-11）
    const slowMonthPromise = appStore.loadMonth("2026-11");

    // 请求未返回前切换为账号 B
    server.setCurrentOpenId("openid_user_B");
    appStore.clearSession();
    await appStore.openAccount({ consented: true });
    const acctB = appStore.getState().account;
    assert.notEqual(acctA.accountId, acctB.accountId);

    // 释放账号 A 的迟到响应 -> 必须被丢弃，不污染账号 B 的内存缓存
    holdMonthResolve();
    const staleRes = await slowMonthPromise;
    assert.equal(staleRes.stale, true, "旧账号的迟到响应必须被标记并丢弃");
    assert.equal(Object.keys(appStore.getContainer().state.monthCache).length, 0, "迟到响应不得污染新账号缓存");

    // 测试 onHide 遮蔽历史内容
    await appStore.submitSession({
      sessionId: "ses_user_b_001",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: Date.now(),
      offsetMin: 480,
      completedReps: 8,
      durationSec: 40,
      finished: true
    });
    assert.equal(appStore.getTodayProgress().done, 1);
    appStore.setHistoryMasked(true);
    assert.equal(appStore.getState().historyMasked, true);
    assert.equal(appStore.getTodayProgress().done, 0, "onHide 遮蔽后不得暴露今日进度");
    assert.equal(appStore.getStore().getDay(require(path.join(ROOT, "lib/core.js")).todayKey()), null);
    appStore.setHistoryMasked(false);

    // 测试 preferences.update 乐观锁 VERSION_CONFLICT
    const prefOk = await appStore.updateCloudPreferences({ dailyGoalGroups: 5 });
    assert.equal(prefOk.ok, true);
    assert.equal(appStore.getState().preferences.version, 2);
    // 故意用旧 expectedVersion=1 触发冲突
    const prefConflict = await appStore.updateCloudPreferences({ expectedVersion: 1, dailyGoalGroups: 4 });
    assert.equal(prefConflict.ok, false);
    assert.equal(prefConflict.conflict, true);
    assert.equal(prefConflict.latestPreferences.dailyGoalGroups, 5);

    // 测试 STALE_EPOCH：立即停止上传并隔离旧队列，不自动重开户
    server.bumpEpoch("openid_user_B");
    const beforeCalls = server.callHistory.length;
    const staleWrite = await appStore.submitSession({
      sessionId: "ses_stale_epoch_001",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: Date.now(),
      offsetMin: 480,
      completedReps: 8,
      durationSec: 40,
      finished: true
    });
    assert.equal(staleWrite.ok, false);
    assert.equal(appStore.getState().accountStatus, "auth_failed");
    assert.equal(appStore.getState().outbox.quarantined, true, "STALE_EPOCH 后必须隔离旧队列");
    assert.equal(
      server.callHistory.slice(beforeCalls).filter((c) => c.envelope.action === "account.open").length,
      0,
      "STALE_EPOCH 后禁止自动重新开户"
    );

    // 测试 ACCOUNT_DELETING：同样立即隔离并置为 deleting
    await appStore.resumeAccount();
    server.markDeleting("openid_user_B");
    const delWrite = await appStore.submitSession({
      sessionId: "ses_deleting_001",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: Date.now(),
      offsetMin: 480,
      completedReps: 8,
      durationSec: 40,
      finished: true
    });
    assert.equal(delWrite.ok, false);
    assert.equal(appStore.getState().accountStatus, "deleting");

    // 测试 T12：体验包误指生产 / touristappid / 缺少映射 -> 立即禁止云调用且不自动切换环境
    const cloudService = require(path.join(ROOT, "services/cloud.js"));
    const callsBeforeT12 = env.cloudCalls.length;

    // 1) touristappid
    env.setAccountInfo({ miniProgram: { appId: "touristappid", envVersion: "develop" } });
    const rTourist = await cloudService.callTilemoApi("account.resume", { offsetMin: 480 });
    assert.equal(rTourist.ok, false);
    assert.equal(rTourist.error.code, "FORBIDDEN");

    // 2) 体验包误指生产 envId
    env.setAccountInfo({ miniProgram: { appId: "wx_test_appid_001", envVersion: "trial" } });
    cloudEnv.setRuntimeEnvConfig({
      functionName: "tilemoApi",
      consentVersion: "2026-12-v1",
      channels: {
        develop: { envTier: "dev", envId: "tilemo-dev-env-001", allowedAppIds: ["wx_test_appid_001"] },
        trial: { envTier: "dev", envId: "tilemo-prod-env-001", allowedAppIds: ["wx_test_appid_001"] },
        release: { envTier: "prod", envId: "tilemo-prod-env-001", allowedAppIds: ["wx_test_appid_001"] }
      },
      prodEnvIds: ["tilemo-prod-env-001"]
    });
    const rMismatch = await cloudService.callTilemoApi("account.resume", { offsetMin: 480 });
    assert.equal(rMismatch.ok, false);
    assert.equal(rMismatch.error.code, "FORBIDDEN");
    assert.equal(rMismatch.error.details.reason, "CHANNEL_ENV_MISMATCH");

    // 3) 默认样板（占位 EnvId / 缺少映射）
    cloudEnv.resetRuntimeEnvConfig();
    env.setAccountInfo({ miniProgram: { appId: "wx_test_appid_001", envVersion: "develop" } });
    const rPlaceholder = await cloudService.callTilemoApi("account.resume", { offsetMin: 480 });
    assert.equal(rPlaceholder.ok, false);
    assert.equal(rPlaceholder.error.code, "FORBIDDEN");

    assert.equal(env.cloudCalls.length, callsBeforeT12, "环境校验失败时绝对不能调用 wx.cloud.callFunction");
  });

  // 8. 专项回归：store 写满抛错、core 清理本地覆写、player 确认前不展示虚假摘要、前台退避定时调度
  await runCase("专项回归：写满不吞错、core 清理旧路径、player 确认后才更新摘要与前台退避定时器", async () => {
    clearMiniprogramModuleCache();
    const server = createMockV1Server();
    let holdCreateResolve = null;
    const env = createWxEnv({
      onCallFunction: (req) => {
        if (req.data.action === "session.create" && holdCreateResolve === "ARMED") {
          return new Promise((resolve) => {
            holdCreateResolve = () => resolve(server.handleEnvelope(req.data));
          });
        }
        return server.handleEnvelope(req.data);
      }
    });
    global.wx = env.wx;
    global.getApp = () => ({ globalData: {} });
    const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);
    const storeLib = require(path.join(ROOT, "lib/store.js"));
    const core = require(path.join(ROOT, "lib/core.js"));
    const appStore = require(path.join(ROOT, "utils/app-store.js"));
    const outboxLib = require(path.join(ROOT, "services/outbox.js"));

    // 1) core 已彻底移除本地整天覆写 recordSession 与本地权威 recomputeStreak
    assert.equal(core.recordSession, undefined, "core.recordSession 必须已移除");
    assert.equal(core.recomputeStreak, undefined, "core.recomputeStreak 必须已移除");

    // 2) createWxAdapter().setItem 写满时必须向上抛错，严禁静默吞错
    const adapter = storeLib.createWxAdapter();
    env.setStorageFull(true);
    assert.throws(
      () => adapter.setItem("tilemo:wx:v1:test_full", "payload"),
      /exceed storage/,
      "createWxAdapter().setItem 写满时必须抛出异常"
    );
    env.setStorageFull(false);

    // 3) player 在云端确认前（saving 态）不得展示 doneSummary，云确认后才展示
    await appStore.openAccount({ consented: true });
    holdCreateResolve = "ARMED";
    const player = makePlayerInstance();
    player.start(appStore.getStore().getPlans()[0]);
    player.metro.beginRunning();
    player.metro.finishAll(true);
    assert.equal(player.data.saveState, "saving");
    assert.equal(player.data.doneSummary, "", "云端未确认前不得提前展示今日进度摘要");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(typeof holdCreateResolve, "function", "应已发出挂起的 session.create 请求");
    holdCreateResolve();
    await player.lastSubmitPromise;
    assert.equal(player.data.saveState, "saved_cloud");
    assert.equal(player.data.doneSummary, "今日 1 / 3 组", "云端确认后才展示权威今日进度摘要");
    player.onDoneOk();
    player.metro.dispose();

    // 4) 前台退避定时器按 2/5/15/60s 自动调度，超 4 次后暂停；切后台（setHistoryMasked(true)）取消定时器
    server.setForceError({ code: "TEMPORARY", message: "临时故障" });
    let fakeNow = 2000000;
    const scheduled = [];
    const cancelled = [];
    let timerSeq = 0;
    const ob = new outboxLib.OutboxManager({
      now: () => fakeNow,
      scheduleTimer: (fn, delay) => {
        const id = ++timerSeq;
        scheduled.push({ id, delay, fn });
        return id;
      },
      cancelTimer: (id) => {
        cancelled.push(id);
      }
    });
    const acct = appStore.getState().account;
    ob.switchScope("tilemo-dev-env-001", acct.accountId, "epoch_timer_test");
    await ob.enqueueAndSubmit({
      sessionId: "ses_timer_001",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: Date.now(),
      offsetMin: 480,
      completedReps: 8,
      durationSec: 40,
      finished: true
    });
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 2000, "第 1 次失败应安排 2 秒后重试");

    // 触发 2s、5s、15s、60s 退避链
    for (const nextExpected of [5000, 15000, 60000]) {
      const last = scheduled[scheduled.length - 1];
      fakeNow += last.delay;
      last.fn();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(scheduled[scheduled.length - 1].delay, nextExpected);
    }
    // 触发第 4 次（60s）后应进入 paused_retry 且不再调度新定时器
    const countBeforePause = scheduled.length;
    const lastTimer = scheduled[scheduled.length - 1];
    fakeNow += lastTimer.delay;
    lastTimer.fn();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(ob.getSnapshot().items[0].status, "paused_retry");
    assert.equal(scheduled.length, countBeforePause, "暂停后不得继续调度前台定时器");

    // 切后台应清理容器 outbox 的前台退避定时器
    const container = appStore.getContainer();
    container.outbox.retryTimer = 999;
    let clearedInContainer = false;
    container.outbox.cancelTimer = (id) => {
      if (id === 999) clearedInContainer = true;
    };
    appStore.setHistoryMasked(true);
    assert.equal(clearedInContainer, true, "切后台（onHide）应清理前台退避定时器");
    appStore.setHistoryMasked(false);
  });

  // 9. 性能与回归：Outbox 批量补交落盘合并、广播合并、有界并发、乱序 revision 保护与异步存储合并
  await runCase("Outbox 批量补交：K=10 落盘<=1 次、广播=2 次、并发<=ceil(K/3) 轮次与乱序/异步写回归", async () => {
    clearMiniprogramModuleCache();
    const server = createMockV1Server();
    const RTT_MS = 15;
    let inFlight = 0;
    let maxInFlight = 0;
    let delayCreate = false;

    const env = createWxEnv({
      onCallFunction: (req) => {
        if (delayCreate && req.data.action === "session.create") {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          return new Promise((resolve) => {
            setTimeout(() => {
              inFlight -= 1;
              resolve(server.handleEnvelope(req.data));
            }, RTT_MS);
          });
        }
        return server.handleEnvelope(req.data);
      }
    });

    // 统计存储写盘次数与序列化字节数
    let setSyncCalls = 0;
    let removeSyncCalls = 0;
    let setSyncBytes = 0;
    const origSetSync = env.wx.setStorageSync;
    const origRemoveSync = env.wx.removeStorageSync;
    env.wx.setStorageSync = (k, v) => {
      setSyncCalls += 1;
      setSyncBytes += Buffer.byteLength(String(v), "utf8");
      return origSetSync(k, v);
    };
    env.wx.removeStorageSync = (k) => {
      removeSyncCalls += 1;
      return origRemoveSync(k);
    };

    global.wx = env.wx;
    global.getApp = () => ({ globalData: {} });
    const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
    cloudEnv.setRuntimeEnvConfig(VALID_TEST_ENV_CONFIG);
    const core = require(path.join(ROOT, "lib/core.js"));
    const storeLib = require(path.join(ROOT, "lib/store.js"));
    const { AppStoreContainer } = require(path.join(ROOT, "utils/app-store.js"));

    const localOffset = core.getLocalOffsetMin();
    const container = new AppStoreContainer({ flushConcurrency: 3 });
    await container.openAccount({ consented: true, offsetMin: localOffset });

    // A. K = 10 离线队列 + 1 条 blocked_conflict 残留，验证整批仅 1 次 setStorageSync（O(1) 字节）、2 次 emit、<= ceil(10/3)=4 轮 RTT
    const K = 10;
    const todayLocal = new Date();
    todayLocal.setHours(12, 0, 0, 0);
    const baseMs = todayLocal.getTime();
    for (let i = 0; i < K; i++) {
      container.outbox.items.push({
        sessionId: "ses_batch_k10_" + i,
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: baseMs - (K - i) * 1000,
        offsetMin: localOffset,
        completedReps: 8,
        durationSec: 40,
        finished: true,
        attempts: 1,
        status: "pending",
        nextRetryAt: 0,
        lastErrorCode: "TEMPORARY",
        lastErrorMessage: "offline",
        lastRequestIdMasked: "",
        createdAt: baseMs,
        memoryOnly: false
      });
    }
    container.outbox.items.push({
      sessionId: "ses_batch_conflict_keep",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: baseMs - 20000,
      offsetMin: localOffset,
      completedReps: 8,
      durationSec: 40,
      finished: true,
      attempts: 1,
      status: "blocked_conflict",
      nextRetryAt: 0,
      lastErrorCode: "ID_CONFLICT",
      lastErrorMessage: "conflict",
      lastRequestIdMasked: "req_...001",
      createdAt: baseMs,
      memoryOnly: false
    });
    container.outbox.persist();

    setSyncCalls = 0;
    removeSyncCalls = 0;
    setSyncBytes = 0;
    maxInFlight = 0;
    let emitCalls = 0;
    const origEmit = container.emit.bind(container);
    container.emit = () => {
      emitCalls += 1;
      return origEmit();
    };

    delayCreate = true;
    const t0 = Date.now();
    const flushRes = await container.flushOutbox({ force: true });
    const elapsedMs = Date.now() - t0;
    delayCreate = false;

    const totalPersists = setSyncCalls + removeSyncCalls;
    assert.equal(flushRes.flushed, K, "应全部补交 K=10 条 pending 记录");
    assert.equal(flushRes.remaining, 1, "blocked_conflict 记录应保留在队列中");
    assert.ok(totalPersists <= 1, "K=10 批量补交最多允许 1 次存储落盘，实际=" + totalPersists);
    assert.equal(setSyncCalls, 1, "有残留项时应仅调用 1 次 wx.setStorageSync");
    assert.ok(setSyncBytes < 1000, "残留 1 项序列化字节数应为 O(1) 而非 O(K^2)，实际=" + setSyncBytes);
    assert.equal(emitCalls, 2, "K=10 批量补交应仅触发 2 次 AppStoreContainer.emit（开始与结束），实际=" + emitCalls);
    assert.equal(maxInFlight, 3, "默认并发 C=3 时峰值并发应为 3");
    assert.ok(
      elapsedMs < K * RTT_MS,
      "并发补交耗时应显著小于串行 K*RTT（elapsed=" + elapsedMs + "ms, serial>=" + K * RTT_MS + "ms）"
    );
    assert.equal(container.getState().summary.today.completedCount, K, "今日完成组数应准确累加到 K");
    const persistedRaw = env.storage.get(container.outbox.scope.storageKey);
    assert.ok(typeof persistedRaw === "string" && persistedRaw.length > 0, "残留冲突项必须实际写入本地存储");
    const persistedQueue = JSON.parse(persistedRaw);
    assert.equal(persistedQueue.length, 1, "落盘 JSON 载荷应仅包含 1 条残留记录");
    assert.equal(persistedQueue[0].sessionId, "ses_batch_conflict_keep", "落盘 JSON 载荷应保留冲突项 sessionId");
    assert.equal(persistedQueue[0].status, "blocked_conflict", "落盘 JSON 载荷状态应为 blocked_conflict");
    assert.equal(persistedQueue[0].lastErrorCode, "ID_CONFLICT", "落盘 JSON 载荷错误码应为 ID_CONFLICT");

    // 清理冲突项后，再测全清空场景：1 次 removeStorageSync，0 次 setStorageSync，2 次 emit
    container.outbox.discardItem("ses_batch_conflict_keep");
    for (let i = 0; i < K; i++) {
      container.outbox.items.push({
        sessionId: "ses_batch_empty_" + i,
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: baseMs - (K - i) * 500,
        offsetMin: localOffset,
        completedReps: 8,
        durationSec: 40,
        finished: true,
        attempts: 0,
        status: "pending",
        nextRetryAt: 0,
        lastErrorCode: null,
        lastErrorMessage: "",
        lastRequestIdMasked: "",
        createdAt: baseMs,
        memoryOnly: false
      });
    }
    container.outbox.persist();
    setSyncCalls = 0;
    removeSyncCalls = 0;
    emitCalls = 0;
    const emptyFlush = await container.flushOutbox({ force: true });
    assert.equal(emptyFlush.flushed, K);
    assert.equal(emptyFlush.remaining, 0);
    assert.equal(setSyncCalls + removeSyncCalls, 1, "全清空批量补交应仅触发 1 次存储操作");
    assert.equal(setSyncCalls, 0, "全清空时不应调用 setStorageSync");
    assert.equal(removeSyncCalls, 1, "全清空时应仅调用 1 次 removeStorageSync");
    assert.equal(emitCalls, 2, "全清空批量补交应仅触发 2 次 emit");
    assert.equal(env.storage.has(container.outbox.scope.storageKey), false, "全清空后本地存储键必须已移除");

    // B. flushConcurrency=1 严格首个错误即停语义，同时保留落盘与广播合并收益
    const serialContainer = new AppStoreContainer({ flushConcurrency: 1 });
    await serialContainer.openAccount({ consented: true, offsetMin: localOffset });
    for (let i = 0; i < 5; i++) {
      serialContainer.outbox.items.push({
        sessionId: "ses_serial_stop_" + i,
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: baseMs - i * 1000,
        offsetMin: localOffset,
        completedReps: 8,
        durationSec: 40,
        finished: true,
        attempts: 0,
        status: "pending",
        nextRetryAt: 0,
        lastErrorCode: null,
        lastErrorMessage: "",
        lastRequestIdMasked: "",
        createdAt: baseMs,
        memoryOnly: false
      });
    }
    serialContainer.outbox.persist();
    let serialEmits = 0;
    const origSerialEmit = serialContainer.emit.bind(serialContainer);
    serialContainer.emit = () => {
      serialEmits += 1;
      return origSerialEmit();
    };
    setSyncCalls = 0;
    removeSyncCalls = 0;
    const callsBeforeSerial = server.callHistory.length;
    server.setForceError((envelope) => {
      if (envelope.action === "session.create" && envelope.data.sessionId === "ses_serial_stop_1") {
        return { code: "TEMPORARY", message: "transient" };
      }
      return null;
    });
    const serialRes = await serialContainer.flushOutbox({ force: true });
    server.setForceError(null);
    const serialCreateCalls = server.callHistory
      .slice(callsBeforeSerial)
      .filter((c) => c.envelope.action === "session.create");
    assert.equal(serialCreateCalls.length, 2, "flushConcurrency=1 遇首个 TEMPORARY 后必须立即停止，仅发 2 次请求");
    assert.equal(serialRes.flushed, 1);
    assert.equal(serialRes.remaining, 4);
    assert.equal(setSyncCalls + removeSyncCalls, 1, "串行遇错停止后也仅落盘 1 次");
    assert.equal(serialEmits, 2, "串行遇错停止后也仅广播 2 次");
    serialContainer.outbox.discardAll();

    // C. 并发乱序回包：旧 day.revision 绝不覆盖更新的 monthCache 与 summary.today，同日 dayCache.items 保持 (endedAtMs, sessionId) 稳定排序，且过期 loadMonth/loadDay 不回退
    const todayKey = core.todayKey();
    const monthKey = todayKey.slice(0, 7);
    container.state.dayCache[todayKey] = {
      day: { dayKey: todayKey, goalGroups: 3, completedCount: 0, partialCount: 0, revision: 1 },
      items: [],
      nextCursor: null
    };
    const newerDay = {
      dayKey: todayKey,
      goalGroups: 3,
      completedCount: 25,
      partialCount: 0,
      revision: 100
    };
    const olderDay = {
      dayKey: todayKey,
      goalGroups: 3,
      completedCount: 24,
      partialCount: 0,
      revision: 99
    };
    container._applyCommittedSession(
      { revision: 100, duplicate: false, day: newerDay },
      { sessionId: "ses_rev_100", planId: "plan_quick", planVersion: 1, endedAtMs: baseMs - 1000, offsetMin: localOffset, completedReps: 8, durationSec: 40, finished: true },
      { deferEmit: true }
    );
    container._applyCommittedSession(
      { revision: 99, duplicate: false, day: olderDay },
      { sessionId: "ses_rev_99_b", planId: "plan_quick", planVersion: 1, endedAtMs: baseMs - 3000, offsetMin: localOffset, completedReps: 8, durationSec: 40, finished: true },
      { deferEmit: true }
    );
    container._applyCommittedSession(
      { revision: 99, duplicate: false, day: olderDay },
      { sessionId: "ses_rev_99_a", planId: "plan_quick", planVersion: 1, endedAtMs: baseMs - 3000, offsetMin: localOffset, completedReps: 8, durationSec: 40, finished: true },
      { deferEmit: true }
    );
    container._applyCommittedSession(
      { revision: 99, duplicate: false, day: olderDay },
      { sessionId: "ses_rev_99_mid", planId: "plan_quick", planVersion: 1, endedAtMs: baseMs - 2000, offsetMin: localOffset, completedReps: 8, durationSec: 40, finished: true },
      { deferEmit: true }
    );
    assert.equal(container.getState().summary.today.revision, 100, "旧 revision 不得覆盖 summary.today");
    assert.equal(container.getState().summary.today.completedCount, 25);
    assert.equal(
      container.state.monthCache[monthKey].daysByKey[todayKey].revision,
      100,
      "旧 revision 不得覆盖 monthCache"
    );
    assert.equal(
      container.state.dayCache[todayKey].day.revision,
      100,
      "旧 revision 不得覆盖 dayCache.day"
    );
    assert.deepEqual(
      container.state.dayCache[todayKey].items.map((x) => x.sessionId),
      ["ses_rev_99_a", "ses_rev_99_b", "ses_rev_99_mid", "ses_rev_100"],
      "并发乱序完成同日会话后 dayCache.items 必须按 (endedAtMs, sessionId) 稳定升序"
    );

    // 过期 loadMonth / loadDay 响应不得回退已提交的更高 revision
    await container.loadMonth(monthKey);
    assert.equal(
      container.state.monthCache[monthKey].daysByKey[todayKey].revision,
      100,
      "loadMonth 过期响应不得覆盖 monthCache 中更高 revision 的日摘要"
    );
    await container.loadDay(todayKey);
    assert.equal(
      container.state.dayCache[todayKey].day.revision,
      100,
      "loadDay 过期响应不得覆盖 dayCache.day 中更高 revision 的日摘要"
    );
    assert.equal(
      container.state.monthCache[monthKey].daysByKey[todayKey].revision,
      100,
      "loadDay 过期响应不得覆盖 monthCache 中更高 revision 的日摘要"
    );

    // D. createWxAdapter 异步 wx.setStorage / wx.removeStorage 写合并 + 同步 setItem 满存储抛错保留
    let asyncSetCount = 0;
    let asyncRemoveCount = 0;
    const pendingCallbacks = [];
    env.wx.setStorage = (o) => {
      asyncSetCount += 1;
      pendingCallbacks.push(() => {
        env.storage.set(o.key, o.data);
        o.success && o.success();
      });
    };
    env.wx.removeStorage = (o) => {
      asyncRemoveCount += 1;
      pendingCallbacks.push(() => {
        env.storage.delete(o.key);
        o.success && o.success();
      });
    };
    const asyncAdapter = storeLib.createWxAdapter();
    setSyncCalls = 0;
    const p1 = asyncAdapter.setItemAsync("tilemo:wx:v1:coalesce_key", "v1");
    const p2 = asyncAdapter.setItemAsync("tilemo:wx:v1:coalesce_key", "v2");
    const p3 = asyncAdapter.setItemAsync("tilemo:wx:v1:coalesce_key", "v3");
    assert.equal(setSyncCalls, 0, "存在 wx.setStorage 时 setItemAsync 不得调用同步 setStorageSync");
    assert.equal(asyncSetCount, 1, "进行中写盘时后续写入应合并排队，仅 1 次在途");
    // 放行第 1 次与合并后的第 2 次（v3），跳过中间的 v2
    pendingCallbacks.shift()();
    await p1;
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(asyncSetCount, 2, "v2 与 v3 应合并为 1 次后续写盘");
    pendingCallbacks.shift()();
    await Promise.all([p2, p3]);
    assert.equal(env.storage.get("tilemo:wx:v1:coalesce_key"), "v3", "合并后最终值应为最新写入 v3");

    const pRem = asyncAdapter.removeItemAsync("tilemo:wx:v1:coalesce_key");
    assert.equal(asyncRemoveCount, 1);
    pendingCallbacks.shift()();
    await pRem;
    assert.equal(env.storage.has("tilemo:wx:v1:coalesce_key"), false);

    // 同步 setItem 在满存储时仍必须同步抛错，且排队中的异步写等待者必须被拒绝而非误判成功
    const pInflightBeforeFull = asyncAdapter.setItemAsync("tilemo:wx:v1:sync_full_check", "old_inflight");
    const pQueuedBeforeFull = asyncAdapter.setItemAsync("tilemo:wx:v1:sync_full_check", "queued_unsaved");
    let queuedRejected = false;
    pQueuedBeforeFull.catch(() => {
      queuedRejected = true;
    });
    env.setStorageFull(true);
    assert.throws(
      () => asyncAdapter.setItem("tilemo:wx:v1:sync_full_check", "payload"),
      /exceed storage/,
      "新增异步方法后同步 setItem 仍须向上抛错"
    );
    env.setStorageFull(false);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(queuedRejected, true, "同步 setItem 抛错时，排队中的异步写不得被误判为成功");
    pendingCallbacks.shift()();
    await pInflightBeforeFull.catch(() => {});

    // 在途异步写被同步 removeItem / setItem / clearNamespace 覆盖时，回调不得复活已删键或覆盖新值
    const raceDelKey = "tilemo:wx:v1:race_del_key";
    const pStaleDel = asyncAdapter.setItemAsync(raceDelKey, "zombie");
    asyncAdapter.removeItem(raceDelKey);
    pendingCallbacks.shift()();
    let staleDelRejected = false;
    await pStaleDel.catch(() => {
      staleDelRejected = true;
    });
    assert.equal(staleDelRejected, true, "被同步 removeItem 取代的在途异步写应拒绝过期结果");
    assert.equal(env.storage.has(raceDelKey), false, "过期在途 wx.setStorage 回调不得复活已删除的键");

    const raceOverwriteKey = "tilemo:wx:v1:race_overwrite_key";
    const pStaleSet = asyncAdapter.setItemAsync(raceOverwriteKey, "stale_val");
    asyncAdapter.setItem(raceOverwriteKey, "fresh_sync_val");
    pendingCallbacks.shift()();
    let staleSetRejected = false;
    await pStaleSet.catch(() => {
      staleSetRejected = true;
    });
    assert.equal(staleSetRejected, true, "被同步 setItem 取代的在途异步写应拒绝过期结果");
    assert.equal(env.storage.get(raceOverwriteKey), "fresh_sync_val", "过期在途 wx.setStorage 回调不得覆盖同步新值");

    const raceNsKey = "tilemo:wx:v1:race_ns_inflight";
    const deviceStoreForRace = new storeLib.DeviceStore(asyncAdapter);
    const pStaleNs = asyncAdapter.setItemAsync(raceNsKey, "should_be_cleared");
    deviceStoreForRace.clearNamespace();
    pendingCallbacks.shift()();
    await pStaleNs.catch(() => {});
    assert.equal(env.storage.has(raceNsKey), false, "clearNamespace 必须阻止在途异步写复活命名空间内的键");

    // Outbox 异步持久化期间切换作用域或新增条目：不得把新作用域或新入队条目标记为已持久化
    const { OutboxManager } = require(path.join(ROOT, "services/outbox.js"));
    const scopeOutbox = new OutboxManager({ storage: asyncAdapter });
    scopeOutbox.switchScope("env-1", "acct_a", 1);
    scopeOutbox.items.push({
      sessionId: "ses_scope_a_1",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: baseMs,
      offsetMin: localOffset,
      completedReps: 8,
      durationSec: 40,
      finished: true,
      attempts: 0,
      status: "pending",
      nextRetryAt: 0,
      lastErrorCode: null,
      lastErrorMessage: "",
      lastRequestIdMasked: "",
      createdAt: baseMs,
      memoryOnly: true
    });
    const asyncPersistA = scopeOutbox.persist({ async: true });
    // 在异步落盘完成前切换到账号 B，并放入一条仅内存条目
    scopeOutbox.switchScope("env-1", "acct_b", 1);
    scopeOutbox.items.push({
      sessionId: "ses_scope_b_mem",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: baseMs,
      offsetMin: localOffset,
      completedReps: 8,
      durationSec: 40,
      finished: true,
      attempts: 0,
      status: "pending",
      nextRetryAt: 0,
      lastErrorCode: null,
      lastErrorMessage: "",
      lastRequestIdMasked: "",
      createdAt: baseMs,
      memoryOnly: true
    });
    pendingCallbacks.shift()();
    const resA = await asyncPersistA.promise;
    assert.equal(resA.ok, false, "作用域切换后旧异步持久化回调应被丢弃");
    assert.equal(resA.stale, true);
    assert.equal(scopeOutbox.items[0].memoryOnly, true, "切作用域后新账号条目不得被旧回调误标为已持久化");

    // 同一作用域内：异步持久化进行中新增的条目也不得被旧批次回调误标为已持久化
    const asyncPersistB = scopeOutbox.persist({ async: true });
    scopeOutbox.items.push({
      sessionId: "ses_scope_b_new_mem",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: baseMs + 1000,
      offsetMin: localOffset,
      completedReps: 8,
      durationSec: 40,
      finished: true,
      attempts: 0,
      status: "pending",
      nextRetryAt: 0,
      lastErrorCode: null,
      lastErrorMessage: "",
      lastRequestIdMasked: "",
      createdAt: baseMs,
      memoryOnly: true
    });
    pendingCallbacks.shift()();
    const resB = await asyncPersistB.promise;
    assert.equal(resB.ok, true);
    assert.equal(scopeOutbox.items[0].memoryOnly, false, "本次实际序列化的条目应标记为已持久化");
    assert.equal(scopeOutbox.items[1].memoryOnly, true, "异步写盘发起后新入队的条目不得被旧回调误标为已持久化");

    delete env.wx.setStorage;
    delete env.wx.removeStorage;

    // E. 补交途中遇到 STALE_EPOCH 立即隔离并停止派发后续请求
    const staleContainer = new AppStoreContainer({ flushConcurrency: 1 });
    await staleContainer.openAccount({ consented: true, offsetMin: localOffset });
    for (let i = 0; i < 4; i++) {
      staleContainer.outbox.items.push({
        sessionId: "ses_mid_stale_" + i,
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: baseMs - i * 1000,
        offsetMin: localOffset,
        completedReps: 8,
        durationSec: 40,
        finished: true,
        attempts: 0,
        status: "pending",
        nextRetryAt: 0,
        lastErrorCode: null,
        lastErrorMessage: "",
        lastRequestIdMasked: "",
        createdAt: baseMs,
        memoryOnly: false
      });
    }
    staleContainer.outbox.persist();
    const callsBeforeStale = server.callHistory.length;
    server.setForceError((envelope) => {
      if (envelope.action === "session.create" && envelope.data.sessionId === "ses_mid_stale_1") {
        return { code: "STALE_EPOCH", message: "数据代次已过期" };
      }
      return null;
    });
    await staleContainer.flushOutbox({ force: true });
    server.setForceError(null);
    const staleCreates = server.callHistory
      .slice(callsBeforeStale)
      .filter((c) => c.envelope.action === "session.create");
    assert.equal(staleCreates.length, 2, "STALE_EPOCH 后必须立即停止派发后续项");
    assert.equal(staleContainer.getState().outbox.quarantined, true);
    assert.equal(staleContainer.getState().accountStatus, "auth_failed");

    // F. 批量补交遇到 AUTH_REQUIRED 时 onAuthBlocked 不应触发额外广播（仍仅开始/结束 2 次 emit）
    const authContainer = new AppStoreContainer({ flushConcurrency: 1 });
    await authContainer.openAccount({ consented: true, offsetMin: localOffset });
    authContainer.outbox.items.push({
      sessionId: "ses_auth_defer_0",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: baseMs,
      offsetMin: localOffset,
      completedReps: 8,
      durationSec: 40,
      finished: true,
      attempts: 0,
      status: "pending",
      nextRetryAt: 0,
      lastErrorCode: null,
      lastErrorMessage: "",
      lastRequestIdMasked: "",
      createdAt: baseMs,
      memoryOnly: false
    });
    authContainer.outbox.persist();
    let authEmits = 0;
    const origAuthEmit = authContainer.emit.bind(authContainer);
    authContainer.emit = () => {
      authEmits += 1;
      return origAuthEmit();
    };
    server.setForceError((envelope) => {
      if (envelope.action === "session.create" && envelope.data.sessionId === "ses_auth_defer_0") {
        return { code: "AUTH_REQUIRED", message: "登录态失效" };
      }
      return null;
    });
    await authContainer.flushOutbox({ force: true });
    server.setForceError(null);
    assert.equal(authEmits, 2, "批量补交遇 AUTH_REQUIRED 时应合并广播，仅触发 2 次 emit");
    assert.equal(authContainer.getState().accountStatus, "auth_failed");
    authContainer.outbox.discardAll();
  });

  console.log("\n=== P2 云开发客户端自动化合成测试 ===");
  console.log(results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL")).length;
  setTimeout(() => process.exit(failed ? 1 : 0), 20);
}

main();
