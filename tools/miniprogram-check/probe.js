// 边界探针：只测正常点击路径覆盖不到的状态
const path = require("path");
const ROOT = path.resolve(__dirname, "../../apps/miniprogram");

const storage = new Map();
const tabCalls = [];
const log = [];
let pageCfg = null;
let compCfg = null;

global.wx = {
  getAccountInfoSync: () => ({ miniProgram: { appId: "wx_probe_appid", envVersion: "develop" } }),
  getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ""),
  setStorageSync: (k, v) => storage.set(k, v),
  removeStorageSync: (k) => storage.delete(k),
  getStorageInfoSync: () => ({ keys: Array.from(storage.keys()) }),
  setNavigationBarColor: () => {},
  setBackgroundColor: () => {},
  setTabBarStyle: () => {},
  hideTabBar: () => tabCalls.push("hide"),
  showTabBar: () => tabCalls.push("show"),
  getSystemInfoSync: () => ({ theme: "light" }),
  getAppBaseInfo: () => ({ theme: "light" }),
  onThemeChange: () => {},
  vibrateShort: () => {},
  showToast: (o) => log.push(["toast", o.title]),
  showModal: (o) => o.success && o.success({ confirm: true }),
  showActionSheet: (o) => o.success && o.success({ tapIndex: 0 }),
  setClipboardData: (o) => o.success && o.success({}),
  switchTab: () => {},
  createInnerAudioContext: () => ({ src: "", volume: 1, play() {}, stop() {}, destroy() {}, onError() {} }),
  setInnerAudioOption: () => {},
  canvasToTempFilePath: (o) => o.success && o.success({ tempFilePath: "/tmp/card.png" }),
  saveImageToPhotosAlbum: (o) => o.success && o.success({}),
  getSetting: (o) => o.success && o.success({ authSetting: {} }),
  env: { USER_DATA_PATH: "/tmp" },
  getFileSystemManager: () => ({ writeFileSync() {} }),
  shareFileMessage: (o) => o.success && o.success({}),
};
global.getApp = () => ({ globalData: {} });
global.Page = (c) => { pageCfg = c; };
global.App = (c) => { global.__app = c; };
global.Component = (c) => { compCfg = c; };

function makeComponent(rel) {
  compCfg = null;
  delete require.cache[require.resolve(path.join(ROOT, rel))];
  require(path.join(ROOT, rel));
  const inst = Object.assign({}, compCfg.methods);
  inst.data = JSON.parse(JSON.stringify(compCfg.data || {}));
  inst.setData = (p, cb) => { Object.assign(inst.data, p); if (cb) cb(); };
  inst.triggerEvent = (n, d) => log.push(["event", n, d]);
  if (compCfg.lifetimes && compCfg.lifetimes.attached) compCfg.lifetimes.attached.call(inst);
  const ctx = makeCtx();
  inst.createSelectorQuery = () => ({
    select: () => ({
      fields: () => ({
        exec: (cb) => cb([{ node: { width: 0, height: 0, getContext: () => ctx } }]),
      }),
    }),
  });
  return inst;
}

const core = require(path.join(ROOT, "lib/core.js"));
const cloudEnv = require(path.join(ROOT, "config/cloud-env.js"));
const cloudService = require(path.join(ROOT, "services/cloud.js"));
const appStore = require(path.join(ROOT, "utils/app-store.js"));

cloudEnv.setRuntimeEnvConfig({
  functionName: "tilemoApi",
  consentVersion: "2026-12-v1",
  channels: {
    develop: { envTier: "dev", envId: "probe-dev-env", allowedAppIds: ["wx_probe_appid"] },
    trial: { envTier: "dev", envId: "probe-dev-env", allowedAppIds: ["wx_probe_appid"] },
    release: { envTier: "prod", envId: "probe-prod-env", allowedAppIds: ["wx_probe_appid"] }
  },
  prodEnvIds: ["probe-prod-env"]
});

let probeSessions = [];
let probeGoal = 3;
cloudService.setTransport(({ envelope }) => {
  const today = core.todayKey();
  if (envelope.action === "account.open" || envelope.action === "account.resume") {
    return Promise.resolve({
      ok: true,
      requestId: envelope.requestId,
      data: {
        accountId: "acct_probe_001",
        dataEpoch: "epoch_probe_001",
        epochChanged: false,
        status: "active",
        consentVersion: "2026-12-v1",
        revision: 1,
        created: true,
        preferences: { dailyGoalGroups: probeGoal, defaultPlanId: "plan_beginner", version: 1, updatedAt: Date.now() },
        summary: {
          today: { dayKey: today, goalGroups: probeGoal, completedCount: 0, partialCount: 0, revision: 1 },
          streak: { current: 0, longest: 0 },
          totals: { totalDays: 0, completedSessions: 0, partialSessions: 0, metDays: 0 }
        }
      }
    });
  }
  if (envelope.action === "session.create") {
    const d = envelope.data;
    const dup = probeSessions.some((s) => s.sessionId === d.sessionId);
    if (!dup) probeSessions.push(Object.assign({}, d, { dayKey: today }));
    const completedCount = probeSessions.filter((s) => s.finished).length;
    const partialCount = probeSessions.filter((s) => !s.finished).length;
    return Promise.resolve({
      ok: true,
      requestId: envelope.requestId,
      data: {
        sessionId: d.sessionId,
        duplicate: dup,
        revision: probeSessions.length + 1,
        day: { dayKey: today, goalGroups: probeGoal, completedCount, partialCount, revision: probeSessions.length + 1 }
      }
    });
  }
  if (envelope.action === "history.month") {
    return Promise.resolve({ ok: true, requestId: envelope.requestId, data: { revision: 1, days: [] } });
  }
  if (envelope.action === "history.day") {
    return Promise.resolve({
      ok: true,
      requestId: envelope.requestId,
      data: {
        day: { dayKey: envelope.data.dayKey, goalGroups: probeGoal, completedCount: 0, partialCount: 0, revision: 1 },
        items: [],
        nextCursor: null
      }
    });
  }
  return Promise.resolve({ ok: true, requestId: envelope.requestId, data: {} });
});

function activateProbeAccount(goalGroups) {
  probeSessions = [];
  probeGoal = goalGroups || 3;
  const today = core.todayKey();
  appStore.getContainer()._activateAccount("probe-dev-env", {
    accountId: "acct_probe_001",
    dataEpoch: "epoch_probe_001",
    status: "active",
    consentVersion: "2026-12-v1",
    revision: 1,
    preferences: { dailyGoalGroups: probeGoal, defaultPlanId: "plan_beginner", version: 1, updatedAt: Date.now() },
    summary: {
      today: { dayKey: today, goalGroups: probeGoal, completedCount: 0, partialCount: 0, revision: 1 },
      streak: { current: 0, longest: 0 },
      totals: { totalDays: 0, completedSessions: 0, partialSessions: 0, metDays: 0 }
    }
  });
}

const store = appStore.getStore();
store.clearAll();
activateProbeAccount(3);

function makeCtx() {
  const noop = () => () => {};
  return new Proxy({ measureText: (t) => ({ width: String(t).length * 30 }) }, {
    get: (t, k) => (k in t ? t[k] : noop()),
    set: (t, k, v) => { t[k] = v; return true; },
  });
}

const results = [];
const probeTasks = [];
function probe(name, fn) {
  probeTasks.push({ name, fn });
}

// A. 准备阶段点 ×：不应产生记录
probe("准备阶段关闭不写记录", async () => {
  const before = probeSessions.length;
  const p = makeComponent("components/player/player.js");
  p.start(store.getPlans()[0]);
  p.onCloseTap(); // 还在 prep
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  p.metro.dispose();
  if (probeSessions.length !== before) throw new Error("prep 阶段被记了一次: " + before + " -> " + probeSessions.length);
});

// B. 做 1 次收紧后点结束：记「部分」，reps=1
probe("中途结束记部分完成", async () => {
  activateProbeAccount(3);
  const p = makeComponent("components/player/player.js");
  p.start(store.getPlans()[0]);
  p.metro.beginRunning();
  p.metro.onPhaseEnd(); // contract -> relax
  p.metro.onPhaseEnd(); // relax -> 记 1 次
  if (p.metro.startedReps !== 1) throw new Error("收紧计数错: " + p.metro.startedReps);
  p.onEnd();
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  const last = probeSessions[probeSessions.length - 1];
  if (!last || last.completedReps !== 1 || last.finished !== false) {
    throw new Error("记录的字段不对: " + JSON.stringify(last));
  }
  p.metro.dispose();
});

// C. 连续两次完整训练：两条不同 sessionId 记录，节拍器归零
probe("连续两次训练不串状态", async () => {
  activateProbeAccount(3);
  const p = makeComponent("components/player/player.js");
  const plan = store.getPlans()[0];
  p.start(plan);
  const sid1 = p.currentSessionId;
  p.metro.beginRunning();
  p.metro.finishAll(true);
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  p.onDoneOk();
  p.start(plan);
  const sid2 = p.currentSessionId;
  if (sid1 === sid2) throw new Error("第二次开训未生成新的 sessionId");
  if (p.metro.setIdx !== 0 || p.metro.startedReps !== 0) {
    throw new Error("第二次开训没归零: setIdx=" + p.metro.setIdx + " reps=" + p.metro.startedReps);
  }
  p.metro.beginRunning();
  p.metro.finishAll(true);
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  p.onDoneOk();
  if (probeSessions.length !== 2) throw new Error("应有 2 条记录，实际 " + probeSessions.length);
  p.metro.dispose();
});

// D. 完成后立刻点「分享这次」：detail 里 share 与 milestone 正常携带
probe("完成后点分享的事件载荷", async () => {
  log.length = 0;
  activateProbeAccount(1);
  const p = makeComponent("components/player/player.js");
  p.start(store.getPlans()[0]);
  p.metro.beginRunning();
  p.metro.finishAll(true);
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  p.onShare();
  const closes = log.filter((x) => x[0] === "event" && x[1] === "close");
  if (closes.length !== 1) throw new Error("close 触发 " + closes.length + " 次");
  const d = closes[0][2];
  results.push("     载荷: share=" + JSON.stringify(d.share) + " milestone=" + (d.milestone ? d.milestone.badge : "null"));
  p.metro.dispose();
});

// E. 跨天归属与连续天数（云端摘要驱动）
probe("跨天日期归属与连续天数", async () => {
  const crossMs = Date.UTC(2026, 11, 1, 16, 1, 0); // 东八区 2026-12-02 00:01
  const dk = core.computeDayKey(crossMs, 480);
  if (dk !== "2026-12-02") throw new Error("跨午夜归属日计算错误: " + dk);
  activateProbeAccount(1);
  const p = makeComponent("components/player/player.js");
  p.start(store.getPlans()[0]);
  p.metro.beginRunning();
  p.metro.finishAll(true);
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  p.onDoneOk();
  if (probeSessions.length !== 1) throw new Error("应提交 1 条记录，实际 " + probeSessions.length);
  results.push("     跨午夜归属=" + dk + "，本次提交数=" + probeSessions.length);
  p.metro.dispose();
});

// F. 清空后再读：设置与 streak 是否回到默认
probe("清空后的重置范围", () => {
  store.setSettings(Object.assign({}, store.getSettings(), { dailyGoalGroups: 5, sound: false }));
  store.clearAll();
  const s = store.getSettings();
  const st = store.getStreak();
  results.push("     清空后 dailyGoalGroups=" + s.dailyGoalGroups + " sound=" + s.sound + " longest=" + (st.longest || 0));
});

// G. 记录页：翻到未来月、点空日
probe("记录页未来月与空日", () => {
  activateProbeAccount(3);
  let inst = null;
  pageCfg = null;
  delete require.cache[require.resolve(path.join(ROOT, "pages/history/history.js"))];
  require(path.join(ROOT, "pages/history/history.js"));
  inst = Object.assign({}, pageCfg);
  inst.data = JSON.parse(JSON.stringify(pageCfg.data || {}));
  inst.setData = (p, cb) => { Object.assign(inst.data, p); if (cb) cb(); };
  inst.selectComponent = () => makeComponent("components/player/player.js");
  inst.onLoad();
  inst.onShow();
  inst.onNextMonth();
  inst.onNextMonth();
  const cells = inst.data.cells || [];
  const firstReal = cells.find((c) => !c.empty);
  inst.onTapDay({ currentTarget: { dataset: { key: firstReal.key } } });
  if (!inst.data.detail) throw new Error("未来月点日期没有 detail");
  if (inst.data.detail.count !== 0) throw new Error("未来月不应有记录");
  if (inst.data.showGoTrain) throw new Error("非今天却出现「去训练」入口");
});

// I. 反馈能力不可用时训练必须照常推进（H5 预览 wx.vibrateShort 直接抛错）
probe("震动 API 抛错不阻断训练", () => {
  const raw = wx.vibrateShort;
  wx.vibrateShort = () => { throw new Error("wx.vibrateShort 暂不支持 H5 预览"); };
  try {
    store.clearAll();
    const p = makeComponent("components/player/player.js");
    p.start(store.getPlans()[0]);
    p.metro.beginRunning();
    if (p.data.stage !== "breath") throw new Error("没进呼吸阶段: " + p.data.stage);
    if (!p.data.remaining) throw new Error("倒计时没起: " + p.data.remaining);
    p.metro.onPhaseEnd();
    if (p.metro._state !== "running") throw new Error("状态机被打断: " + p.metro._state);
    p.metro.dispose();
  } finally {
    wx.vibrateShort = raw;
  }
});

probe("音频 API 抛错不阻断训练", () => {
  const raw = wx.createInnerAudioContext;
  wx.createInnerAudioContext = () => { throw new Error("createInnerAudioContext 不可用"); };
  try {
    const p = makeComponent("components/player/player.js");
    p.start(store.getPlans()[0]);
    p.metro.beginRunning();
    if (p.data.stage !== "breath") throw new Error("没进呼吸阶段: " + p.data.stage);
    p.metro.dispose();
  } finally {
    wx.createInnerAudioContext = raw;
    require(path.join(ROOT, "lib/audio.js")).dispose();
  }
});

probe("tabBar 隐藏覆盖准备/呼吸/完成三阶段", () => {
  tabCalls.length = 0;
  const p = makeComponent("components/player/player.js");
  p.start(store.getPlans()[0]);
  const afterStart = tabCalls.filter((x) => x === "hide").length;
  if (afterStart !== 1) throw new Error("开始时应隐藏 1 次，实际 " + afterStart);
  p.metro.beginRunning();          // 呼吸阶段
  p.metro.finishAll(true);         // 完成阶段
  const hides = tabCalls.filter((x) => x === "hide").length;
  if (hides !== 1) throw new Error("中途不应重复 hide，实际 " + hides);
  const shows = tabCalls.filter((x) => x === "show").length;
  if (shows !== 0) throw new Error("训练中不应 show，实际 " + shows);
  p.onDoneOk();                    // 关闭
  const shows2 = tabCalls.filter((x) => x === "show").length;
  if (shows2 !== 1) throw new Error("关闭时应恢复 1 次，实际 " + shows2);
  p.metro.dispose();
});

// H. 分享卡 quoteIndex 边界（canvas 绘制是异步的，等一拍再断言）
async function shareProbe() {
  const shareLib = require(path.join(ROOT, "lib/share.js"));
  const card = makeComponent("components/share-card/share-card.js");
  for (const i of [0, -1, 21, 22, 999]) {
    const data = shareLib.buildCardData(store, store.getSettings(), { type: "daily", theme: "dark", quoteIndex: i });
    if (!data.sub) throw new Error("quoteIndex=" + i + " 文案为空");
    card.open(data);
    await new Promise((r) => setTimeout(r, 120));
    if (!card.tempPath) throw new Error("quoteIndex=" + i + " 没出图");
  }
  results.push("PASS 分享卡文案下标边界");
}

(async () => {
  for (const task of probeTasks) {
    try {
      await task.fn();
      results.push("PASS " + task.name);
    } catch (e) {
      results.push("FAIL " + task.name + " -> " + e.message);
    }
  }
  try {
    await shareProbe();
  } catch (e) {
    results.push("FAIL 分享卡文案下标边界 -> " + e.message);
  }
  console.log(results.join("\n"));
  const failed = results.some((r) => r.startsWith("FAIL"));
  setTimeout(() => process.exit(failed ? 1 : 0), 50);
})();
