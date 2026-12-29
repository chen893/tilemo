"use strict";

// 无 IDE 的本地冒烟测试：复用共享合成云桥接层（直连内存版 tilemoApi），
// 验证四页渲染、设备偏好、分享卡隐私与小熊猫 Canvas 2D 绘制链路。

const fs = require("fs");
const path = require("path");
const assert = require("node:assert/strict");
const { createCloudBridge, MINIPROGRAM_ROOT } = require("./cloud-bridge");

const bridge = createCloudBridge();
const device = bridge.createDevice("smoke_device", { openId: "openid_syn_smoke_001" });

let activePlayer = null;
let activeShare = null;
function selectStub(id) {
  if (id === "#player") return activePlayer;
  if (id === "#shareCard") return activeShare;
  return { start() {}, open() {} };
}

const results = [];
const tasks = [];
function check(name, fn) {
  tasks.push({ name, fn });
}

check("显式同意开启云端账号并提交 3 组训练（tilemo:wx:v1 命名空间）", async () => {
  device.use();
  const { appStore, core } = device;
  const openRes = await appStore.openAccount({ consented: true });
  assert.equal(openRes.ok, true, "显式同意开户应成功");

  const nowMs = bridge.getNow();
  const offsetMin = core.getLocalOffsetMin(new Date(nowMs));
  const today = core.computeDayKey(nowMs, offsetMin);

  for (let i = 0; i < 3; i += 1) {
    const res = await appStore.submitSession({
      sessionId: "ses_smoke_seed_" + i,
      planId: "plan_beginner",
      planVersion: 1,
      endedAtMs: nowMs - (3 - i) * 60000,
      offsetMin,
      completedReps: 10,
      durationSec: 60,
      finished: true
    });
    assert.equal(res.ok, true, "云端提交训练记录应成功");
    assert.equal(res.state, "saved_cloud");
  }

  const monthRes = await appStore.loadMonth(today.slice(0, 7));
  assert.equal(monthRes.ok, true);
  const dayRes = await appStore.loadDay(today);
  assert.equal(dayRes.ok, true);
  assert.equal(dayRes.data.items.length, 3);

  const keys = device.getStorageKeys();
  assert.ok(
    keys.some((k) => k.startsWith("tilemo:wx:v1:")),
    "本地元数据应写入 tilemo:wx:v1 命名空间"
  );
  assert.equal(
    keys.filter((k) => k.startsWith("tgm:")).length,
    0,
    "严禁写入任何旧 tgm:* 键"
  );

  const streak = appStore.getStore().getStreak();
  assert.ok(streak.current >= 1, "达标后连续天数应 >= 1: " + JSON.stringify(streak));
});

check("home 页渲染", () => {
  device.use();
  activePlayer = device.makeComponent("components/player/player.js");
  activeShare = device.makeComponent("components/share-card/share-card.js");
  const page = device.makePage("pages/home/home.js", selectStub);
  page.onLoad();
  page.onShow();
  assert.ok(page.data.dateLabel, "dateLabel 为空");
  assert.equal(page.data.week.length, 7, "本周条不是 7 天");
  assert.ok(page.data.done >= 3, "今日组数应 >= 3");
  assert.ok(page.data.ctaText, "ctaText 为空");
  assert.match(page.data.shareIcon, /^\/assets\/icons\/share(-d)?\.png$/, "分享图标路径不对");
  page.onShare();
  page.onStart();
  page.onPlayerClose({ detail: { finished: true, milestone: null } });
  page.onUnload();
});

check("train 页渲染", () => {
  device.use();
  const page = device.makePage("pages/train/train.js", selectStub);
  page.onLoad();
  page.onShow();
  assert.equal(page.data.plans.length, 4, "方案数量不对");
  assert.ok(page.data.plans[0].idxLabel, "缺序号");
  page.onPick({ currentTarget: { dataset: { id: page.data.plans[1].id } } });
  page.onPlayerClose({ detail: { finished: true, milestone: { badge: "一周" } } });
  page.onUnload();
});

check("history 页渲染 + 选日 + 翻月", () => {
  device.use();
  activePlayer = device.makeComponent("components/player/player.js");
  activeShare = device.makeComponent("components/share-card/share-card.js");
  const page = device.makePage("pages/history/history.js", selectStub);
  page.onLoad();
  page.onShow();
  assert.ok(page.data.cells.length > 0, "月历为空");
  assert.ok(page.data.totalSessions >= 3, "总组数应 >= 3");
  const today = device.core.todayKey();
  page.onTapDay({ currentTarget: { dataset: { key: today } } });
  assert.ok(page.data.detail, "没有弹出当天明细");
  assert.ok(
    page.data.detail.completedSessions.length + page.data.detail.partialSessions.length >= 3,
    "明细里没有训练记录"
  );
  page.onPrevMonth();
  page.onNextMonth();
  page.onGoTrain();
  assert.equal(activePlayer.data.visible, true, "记录页点「去训练」没有开播放层");
  activePlayer.metro.endEarly();
  activePlayer.metro.dispose();
  page.onPlayerClose({ detail: { finished: true, share: "daily" } });
  page.onUnload();
});

check("settings 页设备偏好读写 + 主题切换", () => {
  device.use();
  const page = device.makePage("pages/settings/settings.js", selectStub);
  page.onLoad();
  page.onShow();
  page.onPickTheme({ currentTarget: { dataset: { v: "dark" } } });
  assert.equal(page.data.themeClass, "t-dark", "深色主题没生效");
  page.onPickTheme({ currentTarget: { dataset: { v: "light" } } });
  assert.equal(page.data.themeClass, "", "浅色主题没恢复");
  const beforeSound = page.data.sound;
  page.onToggleSound();
  assert.notEqual(page.data.sound, beforeSound, "声音开关没切换");
  page.onToggleHaptics();
  page.onToggleQuote();
  page.onResetDevicePrefs();
  assert.equal(page.data.sound, true, "本机体验偏好重置未生效");
  page.onClearLocalCache();
  page.onUnload();
});

check("清理本机缓存保留设备偏好，并清理 tilemo-export 临时导出文件", () => {
  device.use();
  const page = device.makePage("pages/settings/settings.js", selectStub);
  page.onLoad();
  const dir = device.wx.env.USER_DATA_PATH;
  device.files.set(dir + "/tilemo-export-2026-12-29.json", "{}");
  device.files.set(dir + "/tilemo-export-2026-12-29-part1-of-2.json", "{}");
  device.files.set(dir + "/other.json", "{}");
  page.onClearLocalCache();
  assert.deepEqual(Array.from(device.files.keys()), [dir + "/other.json"]);
  device.files.clear();
  page.onUnload();
});

check("普通转发不使用预览过的训练卡", () => {
  device.use();
  for (const name of ["home", "train", "history"]) {
    const page = device.makePage(`pages/${name}/${name}.js`, selectStub);
    page.cardImage = "/tmp/previous-card.png";
    const image = page.onShareAppMessage({ from: "menu" }).imageUrl;
    assert.ok(image && image.startsWith("/assets/"));
  }
});

check("player 走完一整组（异步云端提交）", async () => {
  device.use();
  const store = device.appStore.getStore();
  const plan = store.getPlans()[0];
  const player = device.makeComponent("components/player/player.js");
  player.start(plan);
  assert.equal(player.data.visible, true, "覆盖层没打开");
  assert.ok(player.currentSessionId, "未生成稳定 sessionId");
  player.metro.beginRunning();
  assert.equal(player.data.stage, "breath", "准备阶段没推进到呼吸");
  player.onTogglePause();
  assert.equal(player.data.paused, true, "暂停没生效");
  player.onTogglePause();
  player.metro.finishAll(true);
  assert.equal(player.sessionSubmitted, true, "完成一组未标记已提交");
  if (player.lastSubmitPromise) await player.lastSubmitPromise;
  assert.equal(player.data.saveState, "saved_cloud");
  player.onDoneOk();
  player.metro.dispose();
});

check("player 已暂停态处于结束待确认时隐藏页面会无条件清理确认态", () => {
  device.use();
  const store = device.appStore.getStore();
  const plan = store.getPlans()[0];
  const player = device.makeComponent("components/player/player.js");
  activePlayer = player;
  const trainPage = device.makePage("pages/train/train.js", selectStub);
  trainPage.onLoad();
  player.start(plan);
  player.metro.beginRunning();
  assert.equal(player.data.stage, "breath", "应处于呼吸训练阶段");

  // 先暂停，再点击一次「结束」进入 3 秒待确认态
  player.onTogglePause();
  assert.equal(player.data.paused, true, "播放器应处于已暂停态");
  player.onTapEnd();
  assert.equal(player.data.confirmingEnd, true, "已暂停态首次点击结束应进入待确认态");
  assert.ok(player.endConfirmTimer, "应已创建二次确认自动复位定时器");

  // 3 秒内触发页面隐藏（train.onHide -> player.pauseIfRunning）
  trainPage.onHide();
  assert.equal(player.data.confirmingEnd, false, "已暂停态页面隐藏后应无条件清理 confirmingEnd");
  assert.equal(player.endConfirmTimer, null, "已暂停态页面隐藏后应清理确认定时器");
  assert.equal(player.pauseIfRunning(), false, "已暂停态调用 pauseIfRunning 应返回 false");

  // 返回后再次单次点击「结束」不得直接结束训练，而是重新进入待确认态
  player.onTapEnd();
  assert.equal(player.data.stage, "breath", "返回后单次点击结束不应直接结束训练");
  assert.equal(player.data.confirmingEnd, true, "返回后首次点击结束应重新进入待确认态");

  player.clearEndConfirm();
  player.metro.dispose();
  trainPage.onUnload();
});

check("分享卡三种类型绘制", async () => {
  device.use();
  const store = device.appStore.getStore();
  const settings = store.getSettings();
  const comp = device.makeComponent("components/share-card/share-card.js");
  for (const type of ["daily", "review", "milestone"]) {
    const opts = { type, theme: "dark", quoteIndex: 3 };
    if (type === "milestone") opts.milestone = device.core.STREAK_MILESTONES[2];
    const card = device.share.buildCardData(store, settings, opts);
    comp.open(card);
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(comp.tempPath, type + " 卡没生成图片");
    assert.ok(card.headline, type + " 卡没有标题");
  }
  comp.onSave();
});

check("转发只使用当前已生成的卡片", async () => {
  device.use();
  const card = device.makeComponent("components/share-card/share-card.js");
  activeShare = card;
  const page = device.makePage("pages/home/home.js", selectStub);
  const store = device.appStore.getStore();
  const data = device.share.buildCardData(store, store.getSettings(), { type: "review" });
  const menu = { from: "menu" };
  const cover = page.onShareAppMessage(menu).imageUrl;
  const cardButton = (version) => ({ from: "button", target: { dataset: { cardVersion: version } } });
  const exportCanvas = device.wx.canvasToTempFilePath;
  const pending = [];
  try {
    device.wx.canvasToTempFilePath = (options) => pending.push(options);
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
    device.wx.canvasToTempFilePath = exportCanvas;
  }
});

check("里程碑识别", () => {
  assert.ok(device.core.detectStreakMilestone(0, 1), "DAY 1 未识别");
  assert.ok(device.core.detectStreakMilestone(6, 7), "DAY 7 未识别");
  assert.equal(device.core.detectStreakMilestone(7, 8), null, "不该命中");
});

check("小熊猫 Canvas 2D 动画舞台与绘制链路正常", () => {
  const wxml = fs.readFileSync(path.join(MINIPROGRAM_ROOT, "components/player/player.wxml"), "utf8");
  const js = fs.readFileSync(path.join(MINIPROGRAM_ROOT, "components/player/player.js"), "utf8");
  const panda = require(path.join(MINIPROGRAM_ROOT, "lib/panda"));
  assert.match(wxml, /canvas[^>]*type="2d"[^>]*id="pandaCanvas"/, "player.wxml 缺少 type=2d 的 #pandaCanvas");
  assert.ok(js.includes("initPandaCanvas") && js.includes("scheduleRetry"), "player.js 缺少 Canvas 2D 初始化重试逻辑");
  const engine = new panda.PandaEngine();
  engine.sync({
    stage: "breath",
    state: "running",
    phase: "contract",
    remaining: 3,
    startedReps: 1,
    contractSec: 3,
    relaxSec: 3
  });
  const frame = engine.step(0.032, "light");
  assert.ok(frame.lift >= 0 && frame.lift <= 1, "PandaEngine step 返回异常 lift");
  const mockCtx = bridge.makeCanvasCtx();
  panda.drawPandaCanvas(mockCtx, 240, frame, "light");
  panda.drawPandaCanvas(mockCtx, 240, frame, "dark");
});

(async () => {
  for (const task of tasks) {
    try {
      await task.fn();
      results.push("PASS " + task.name);
    } catch (e) {
      results.push(
        "FAIL " + task.name + " -> " + e.message + "\n" + (e.stack || "").split("\n").slice(1, 4).join("\n")
      );
    }
  }
  console.log(results.join("\n"));
  const failed = results.filter((r) => r.startsWith("FAIL")).length;
  setTimeout(() => process.exit(failed ? 1 : 0), 20);
})();
