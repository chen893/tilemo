"use strict";

// 边界探针：复用共享合成云桥接层（直连内存版 tilemoApi），
// 验证播放器异常中断、跨午夜归属、设备偏好重置、反馈 API 容错与 tabBar 生命周期。

const path = require("path");
const assert = require("node:assert/strict");
const { createCloudBridge, MINIPROGRAM_ROOT } = require("./cloud-bridge");

const results = [];
const probeTasks = [];
function probe(name, fn) {
  probeTasks.push({ name, fn });
}

async function createActiveProbeDevice(name, openId, goalGroups) {
  const bridge = createCloudBridge();
  const device = bridge.createDevice(name, { openId });
  const openRes = await device.appStore.openAccount({ consented: true });
  assert.equal(openRes.ok, true);
  if (typeof goalGroups === "number" && goalGroups !== 3) {
    const prefRes = await device.appStore.updateCloudPreferences({ dailyGoalGroups: goalGroups });
    assert.equal(prefRes.ok, true);
  }
  return { bridge, device };
}

// A. 准备阶段点 ×：不应产生云端记录
probe("准备阶段关闭不写记录", async () => {
  const { bridge, device } = await createActiveProbeDevice("probe_a", "openid_probe_a", 3);
  const before = bridge.db.count("sessions");
  const p = device.makeComponent("components/player/player.js");
  p.start(device.appStore.getStore().getPlans()[0]);
  p.onCloseTap();
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  p.metro.dispose();
  assert.equal(bridge.db.count("sessions"), before, "prep 阶段不得写入任何云端记录");
});

// B. 做 1 次收紧后点结束：记「部分」，reps=1，不增完成组数
probe("中途结束记部分完成", async () => {
  const { bridge, device } = await createActiveProbeDevice("probe_b", "openid_probe_b", 3);
  const p = device.makeComponent("components/player/player.js");
  p.start(device.appStore.getStore().getPlans()[0]);
  p.metro.beginRunning();
  p.metro.onPhaseEnd(); // contract -> relax
  p.metro.onPhaseEnd(); // relax -> 记 1 次
  assert.equal(p.metro.startedReps, 1, "收紧计数应为 1");
  p.onEnd();
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  const sessions = bridge.db.allDocs("sessions");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].completedReps, 1);
  assert.equal(sessions[0].finished, false);
  assert.equal(device.appStore.getState().summary.today.completedCount, 0);
  assert.equal(device.appStore.getState().summary.today.partialCount, 1);
  p.metro.dispose();
});

// C. 连续两次完整训练：两条不同 sessionId 记录，节拍器归零
probe("连续两次训练不串状态", async () => {
  const { bridge, device } = await createActiveProbeDevice("probe_c", "openid_probe_c", 3);
  const p = device.makeComponent("components/player/player.js");
  const plan = device.appStore.getStore().getPlans()[0];
  p.start(plan);
  const sid1 = p.currentSessionId;
  p.metro.beginRunning();
  p.metro.finishAll(true);
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  p.onDoneOk();
  p.start(plan);
  const sid2 = p.currentSessionId;
  assert.notEqual(sid1, sid2, "第二次开训未生成新的 sessionId");
  assert.equal(p.metro.setIdx, 0, "第二次开训 setIdx 未归零");
  assert.equal(p.metro.startedReps, 0, "第二次开训 startedReps 未归零");
  p.metro.beginRunning();
  p.metro.finishAll(true);
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  p.onDoneOk();
  assert.equal(bridge.db.count("sessions"), 2, "应有 2 条云端记录");
  p.metro.dispose();
});

// D. 完成后立刻点「分享这次」：detail 里 share 与 milestone 正常携带
probe("完成后点分享的事件载荷", async () => {
  const { device } = await createActiveProbeDevice("probe_d", "openid_probe_d", 1);
  const p = device.makeComponent("components/player/player.js");
  p.start(device.appStore.getStore().getPlans()[0]);
  p.metro.beginRunning();
  p.metro.finishAll(true);
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  p.onShare();
  const closes = p.events.filter((x) => x.name === "close");
  assert.equal(closes.length, 1, "close 应触发 1 次");
  const d = closes[0].detail;
  assert.equal(d.share, "daily");
  assert.ok(d.milestone && d.milestone.value === 1, "应携带 DAY 1 里程碑");
  results.push("     载荷: share=" + JSON.stringify(d.share) + " milestone=" + d.milestone.badge);
  p.metro.dispose();
});

// E. 跨天归属与连续天数（由服务端权威 dayKey 计算）
probe("跨天日期归属与连续天数", async () => {
  const crossMs = Date.UTC(2026, 11, 1, 16, 1, 0); // 东八区 2026-12-02 00:01
  const bridge = createCloudBridge({ initialNowMs: crossMs + 60000 });
  const device = bridge.createDevice("probe_e", { openId: "openid_probe_e" });
  await device.appStore.openAccount({ consented: true, offsetMin: 480 });
  await device.appStore.updateCloudPreferences({ dailyGoalGroups: 1 });

  const dk = device.core.computeDayKey(crossMs, 480);
  assert.equal(dk, "2026-12-02");

  const submitRes = await device.appStore.submitSession({
    sessionId: "ses_probe_cross_midnight",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: crossMs,
    offsetMin: 480,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  assert.equal(submitRes.ok, true);
  assert.equal(submitRes.day.dayKey, "2026-12-02");

  const resumeRes = await device.appStore.resumeAccount({ offsetMin: 480 });
  assert.equal(resumeRes.ok, true);
  assert.equal(resumeRes.data.summary.streak.current, 1);
  results.push("     跨午夜归属=" + dk + "，服务端连续天数=" + resumeRes.data.summary.streak.current);
});

// F. 本机体验偏好重置与缓存清理：不影响云端账号偏好与已保存记录
probe("设备偏好重置与缓存清理不破坏云端状态", async () => {
  const { device } = await createActiveProbeDevice("probe_f", "openid_probe_f", 5);
  device.appStore.updateDevicePrefs({ sound: false, theme: "dark" });
  assert.equal(device.appStore.getState().devicePrefs.sound, false);
  device.appStore.resetDevicePrefs();
  assert.equal(device.appStore.getState().devicePrefs.sound, true);
  assert.equal(device.appStore.getState().devicePrefs.theme, "system");
  device.appStore.clearLocalCache();
  assert.equal(device.appStore.getState().preferences.dailyGoalGroups, 5, "清理本机缓存不得重置云端目标");
  assert.equal(
    device.getStorageKeys().filter((k) => k.startsWith("tgm:")).length,
    0,
    "严禁存在旧 tgm:* 存储键"
  );
  results.push("     重置后 sound=true theme=system，云端 dailyGoalGroups=5 保留");
});

// G. 记录页：翻到未来月、点空日
probe("记录页未来月与空日", async () => {
  const { device } = await createActiveProbeDevice("probe_g", "openid_probe_g", 3);
  const inst = device.makePage("pages/history/history.js", () =>
    device.makeComponent("components/player/player.js")
  );
  inst.onLoad();
  inst.onShow();
  inst.onNextMonth();
  inst.onNextMonth();
  const cells = inst.data.cells || [];
  const firstReal = cells.find((c) => !c.empty);
  inst.onTapDay({ currentTarget: { dataset: { key: firstReal.key } } });
  assert.ok(inst.data.detail, "未来月点日期应有 detail");
  assert.equal(inst.data.detail.count, 0, "未来月不应有记录");
  assert.equal(inst.data.showGoTrain, false, "非今天不应出现「去训练」入口");
  inst.onUnload();
});

// H. 反馈能力不可用时训练必须照常推进（H5 预览 wx.vibrateShort 直接抛错）
probe("震动 API 抛错不阻断训练", async () => {
  const { device } = await createActiveProbeDevice("probe_h", "openid_probe_h", 3);
  const raw = device.wx.vibrateShort;
  device.wx.vibrateShort = () => {
    throw new Error("wx.vibrateShort 暂不支持 H5 预览");
  };
  try {
    const p = device.makeComponent("components/player/player.js");
    p.start(device.appStore.getStore().getPlans()[0]);
    p.metro.beginRunning();
    assert.equal(p.data.stage, "breath");
    assert.ok(p.data.remaining > 0);
    p.metro.onPhaseEnd();
    assert.equal(p.metro._state, "running");
    p.metro.dispose();
  } finally {
    device.wx.vibrateShort = raw;
  }
});

probe("音频 API 抛错不阻断训练", async () => {
  const { device } = await createActiveProbeDevice("probe_i", "openid_probe_i", 3);
  const raw = device.wx.createInnerAudioContext;
  device.wx.createInnerAudioContext = () => {
    throw new Error("createInnerAudioContext 不可用");
  };
  try {
    const p = device.makeComponent("components/player/player.js");
    p.start(device.appStore.getStore().getPlans()[0]);
    p.metro.beginRunning();
    assert.equal(p.data.stage, "breath");
    p.metro.dispose();
  } finally {
    device.wx.createInnerAudioContext = raw;
    require(path.join(MINIPROGRAM_ROOT, "lib/audio.js")).dispose();
  }
});

probe("tabBar 隐藏覆盖准备/呼吸/完成三阶段", async () => {
  const { device } = await createActiveProbeDevice("probe_j", "openid_probe_j", 3);
  device.tabCalls.length = 0;
  const p = device.makeComponent("components/player/player.js");
  p.start(device.appStore.getStore().getPlans()[0]);
  assert.equal(device.tabCalls.filter((x) => x === "hide").length, 1);
  p.metro.beginRunning();
  p.metro.finishAll(true);
  if (p.lastSubmitPromise) await p.lastSubmitPromise;
  assert.equal(device.tabCalls.filter((x) => x === "hide").length, 1);
  assert.equal(device.tabCalls.filter((x) => x === "show").length, 0);
  p.onDoneOk();
  assert.equal(device.tabCalls.filter((x) => x === "show").length, 1);
  p.metro.dispose();
});

probe("分享卡文案下标边界", async () => {
  const { device } = await createActiveProbeDevice("probe_k", "openid_probe_k", 3);
  const store = device.appStore.getStore();
  const card = device.makeComponent("components/share-card/share-card.js");
  for (const i of [0, -1, 21, 22, 999]) {
    const data = device.share.buildCardData(store, store.getSettings(), {
      type: "daily",
      theme: "dark",
      quoteIndex: i
    });
    assert.ok(data.sub, "quoteIndex=" + i + " 文案为空");
    card.open(data);
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(card.tempPath, "quoteIndex=" + i + " 没出图");
  }
});

(async () => {
  for (const task of probeTasks) {
    try {
      await task.fn();
      results.push("PASS " + task.name);
    } catch (e) {
      results.push("FAIL " + task.name + " -> " + e.message);
    }
  }
  console.log(results.join("\n"));
  const failed = results.some((r) => r.startsWith("FAIL"));
  setTimeout(() => process.exit(failed ? 1 : 0), 50);
})();
