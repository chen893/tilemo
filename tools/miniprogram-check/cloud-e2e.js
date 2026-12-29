"use strict";

/**
 * T01–T13 客户端 + 云端内存适配器端到端合成回归套件（零外部测试框架依赖）。
 *
 * 通过共享桥接层 cloud-bridge.js 直接串联 apps/miniprogram 与 cloud/functions/{tilemoApi,tilemoCleanup}，
 * 完整验证《Tilemo-WeChat-Cloud-v1.md》第 09 章 T01–T13 全部 13 项场景。
 */

const assert = require("node:assert/strict");
const { createCloudBridge } = require("./cloud-bridge");

const JSON_MODE = process.argv.includes("--json");
const scenarios = [];

function register(id, title, category, fn) {
  scenarios.push({ id, title, category, fn });
}

// ---------------------------------------------------------------------------
// T01：拒绝同意后完成训练，不建账号、不持久化训练、不发送保存请求
// ---------------------------------------------------------------------------
register("T01", "拒绝同意后完成训练：不建账号、不持久化、零云调用", "consent", async () => {
  const bridge = createCloudBridge();
  const dev = bridge.createDevice("t01_dev", { openId: "openid_syn_t01" });
  const app = dev.loadApp();
  app.onLaunch();
  app.onShow();

  const consentModal = dev.makeComponent("components/consent-modal/consent-modal.js");
  const home = dev.makePage("pages/home/home.js", { "#consentModal": consentModal });
  home.onLoad();
  home.onShow();

  // 打开同意弹窗且绝不预选，点击「暂不开启」
  home.onOpenConsent();
  assert.equal(consentModal.data.visible, true);
  assert.equal(consentModal.data.agreed, false, "同意弹窗绝不能预选");
  consentModal.onDefer();
  assert.equal(consentModal.data.visible, false);

  // 显式拒绝调用 openAccount 也必须拦截
  const refuseRes = await dev.appStore.openAccount({ consented: false });
  assert.equal(refuseRes.ok, false);
  assert.equal(refuseRes.error.code, "CONSENT_REQUIRED");

  // 完成整组训练
  const player = dev.makeComponent("components/player/player.js");
  const plan = dev.appStore.getStore().getPlans()[0];
  player.start(plan);
  player.metro.beginRunning();
  player.metro.finishAll(true);
  if (player.lastSubmitPromise) await player.lastSubmitPromise;
  assert.equal(player.data.saveState, "completed_local");
  player.onDoneOk();
  player.metro.dispose();
  home.onUnload();

  assert.equal(dev.cloudInitCalls.length, 0, "未同意前不得初始化 wx.cloud");
  assert.equal(dev.cloudCalls.length, 0, "拒绝同意后不得发送任何云端请求");
  assert.equal(bridge.db.count("identities"), 0, "不得创建任何身份映射");
  assert.equal(bridge.db.count("accounts"), 0, "不得创建任何云端账号");
  assert.equal(bridge.db.count("sessions"), 0, "不得持久化任何训练记录");
  assert.equal(dev.getStorageKeys().filter((k) => k.startsWith("tgm:")).length, 0);
  assert.equal(dev.getStorageKeys().filter((k) => k.includes(":outbox:")).length, 0);
});

// ---------------------------------------------------------------------------
// T02：同一微信双设备并发首次开启，仅生成单一身份与账号且跨设备可见
// ---------------------------------------------------------------------------
register("T02", "双设备并发首次开启：单一身份账号且跨设备可见", "identity", async () => {
  const bridge = createCloudBridge();
  bridge.db.yieldBeforeCommit = true;

  const dev1 = bridge.createDevice("t02_dev1", { openId: "openid_syn_t02" });
  const dev2 = bridge.createDevice("t02_dev2", { openId: "openid_syn_t02" });

  const [r1, r2] = await Promise.all([
    dev1.appStore.openAccount({ consented: true, offsetMin: 480 }),
    dev2.appStore.openAccount({ consented: true, offsetMin: 480 })
  ]);

  assert.equal(r1.ok, true, "设备一首次开启应成功");
  assert.equal(r2.ok, true, "设备二并发首次开启应成功");
  assert.equal(r1.data.accountId, r2.data.accountId, "双设备应共享同一 accountId");
  assert.equal(r1.data.dataEpoch, r2.data.dataEpoch, "双设备应共享同一 dataEpoch");
  assert.equal(bridge.db.count("identities"), 1, "并发开户只能产生 1 条身份映射");
  assert.equal(bridge.db.count("accounts"), 1, "并发开户只能产生 1 个账号");

  // 设备一完成 1 组训练，设备二恢复后可见
  dev1.use();
  const nowMs = bridge.getNow();
  const sub = await dev1.appStore.submitSession({
    sessionId: "ses_t02_cross_device",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: nowMs - 1000,
    offsetMin: 480,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  assert.equal(sub.ok, true);

  dev2.use();
  const resume2 = await dev2.appStore.resumeAccount({ offsetMin: 480 });
  assert.equal(resume2.ok, true);
  assert.equal(resume2.data.summary.today.completedCount, 1);
  const dayKey = dev2.core.computeDayKey(nowMs - 1000, 480);
  const day2 = await dev2.appStore.loadDay(dayKey);
  assert.equal(day2.ok, true);
  assert.equal(day2.data.items.length, 1);
  assert.equal(day2.data.items[0].sessionId, "ses_t02_cross_device");
});

// ---------------------------------------------------------------------------
// T03：完成入门方案后关闭弹窗并分享，仅 1 条完整记录、10 次动作且今日 +1 组
// ---------------------------------------------------------------------------
register("T03", "完成入门方案关弹窗并分享：1 条完整记录、10 次动作、今日 +1 组", "session", async () => {
  const bridge = createCloudBridge();
  const dev = bridge.createDevice("t03_dev", { openId: "openid_syn_t03" });
  const openRes = await dev.appStore.openAccount({ consented: true });
  assert.equal(openRes.ok, true);

  const player = dev.makeComponent("components/player/player.js");
  const shareCard = dev.makeComponent("components/share-card/share-card.js");
  const plan = dev.appStore.getStore().getPlans()[0]; // plan_beginner (10 reps)
  player.start(plan);
  player.metro.beginRunning();
  player.metro.finishAll(true);
  if (player.lastSubmitPromise) await player.lastSubmitPromise;
  assert.equal(player.data.saveState, "saved_cloud");

  // 依次触发分享、关闭弹窗、关闭按钮，绝不重复提交
  player.onShare();
  player.onDoneOk();
  player.onCloseTap();
  player.metro.dispose();

  const createCalls = dev.cloudCalls.filter((c) => c.envelope.action === "session.create");
  assert.equal(createCalls.length, 1, "完成后关闭弹窗并分享只能提交 1 次");
  const sessions = bridge.db.allDocs("sessions");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].planId, "plan_beginner");
  assert.equal(sessions[0].completedReps, 10);
  assert.equal(sessions[0].finished, true);
  assert.equal(dev.appStore.getState().summary.today.completedCount, 1);

  const cardData = dev.share.buildCardData(dev.appStore.getStore(), dev.appStore.getStore().getSettings(), {
    type: "daily",
    theme: "light",
    quoteIndex: 0
  });
  assert.equal(cardData.goalDone, 1, "分享卡完成组数应为已确认的 1");
  shareCard.open(cardData);
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(shareCard.tempPath, "分享卡应成功渲染临时图片");
});

// ---------------------------------------------------------------------------
// T04：准备阶段退出无记录；3 次动作提前结束记部分训练且不增完成组数
// ---------------------------------------------------------------------------
register("T04", "准备阶段退出无记录；3 次动作提前结束记部分训练且不增完成组数", "session", async () => {
  const bridge = createCloudBridge();
  const dev = bridge.createDevice("t04_dev", { openId: "openid_syn_t04" });
  await dev.appStore.openAccount({ consented: true });
  const plan = dev.appStore.getStore().getPlans()[0];

  // 1. 准备阶段退出
  const pPrep = dev.makeComponent("components/player/player.js");
  pPrep.start(plan);
  pPrep.onCloseTap();
  if (pPrep.lastSubmitPromise) await pPrep.lastSubmitPromise;
  pPrep.metro.dispose();
  assert.equal(bridge.db.count("sessions"), 0, "准备阶段退出不得产生记录");

  // 2. 练 3 次提前结束
  const pPartial = dev.makeComponent("components/player/player.js");
  pPartial.start(plan);
  pPartial.metro.beginRunning();
  for (let i = 0; i < 3; i += 1) {
    pPartial.metro.onPhaseEnd(); // contract -> relax
    pPartial.metro.onPhaseEnd(); // relax -> +1 rep
  }
  pPartial.onEnd();
  if (pPartial.lastSubmitPromise) await pPartial.lastSubmitPromise;
  pPartial.metro.dispose();

  const sessions = bridge.db.allDocs("sessions");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].completedReps, 3);
  assert.equal(sessions[0].finished, false);
  assert.equal(dev.appStore.getState().summary.today.completedCount, 0, "部分训练不得增加完成组数");
  assert.equal(dev.appStore.getState().summary.today.partialCount, 1);
});

// ---------------------------------------------------------------------------
// T05：双设备当日各完成 1 组并重发首条 3 次；同 ID 篡改返回 ID_CONFLICT
// ---------------------------------------------------------------------------
register("T05", "双设备各 1 组 + 首条重发 3 次幂等去重 + 同 ID 篡改返回 ID_CONFLICT", "duplicate_submit", async () => {
  const bridge = createCloudBridge();
  const dev1 = bridge.createDevice("t05_dev1", { openId: "openid_syn_t05" });
  const dev2 = bridge.createDevice("t05_dev2", { openId: "openid_syn_t05" });

  await dev1.appStore.openAccount({ consented: true, offsetMin: 480 });
  await dev2.appStore.resumeAccount({ offsetMin: 480 });

  const nowMs = bridge.getNow();
  const firstPayload = {
    sessionId: "ses_t05_dev1_001",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: nowMs - 60000,
    offsetMin: 480,
    completedReps: 10,
    durationSec: 60,
    finished: true
  };
  const secondPayload = {
    sessionId: "ses_t05_dev2_001",
    planId: "plan_quick",
    planVersion: 1,
    endedAtMs: nowMs - 30000,
    offsetMin: 480,
    completedReps: 8,
    durationSec: 40,
    finished: true
  };

  dev1.use();
  const s1 = await dev1.appStore.submitSession(firstPayload);
  assert.equal(s1.ok, true);
  assert.equal(s1.duplicate, false);

  dev2.use();
  const s2 = await dev2.appStore.submitSession(secondPayload);
  assert.equal(s2.ok, true);
  assert.equal(s2.duplicate, false);

  // 重发首条 3 次
  dev1.use();
  const sessionsService = require("../../apps/miniprogram/services/sessions");
  const epoch = dev1.appStore.getState().account.dataEpoch;
  for (let i = 0; i < 3; i += 1) {
    const dupRes = await sessionsService.createSession(firstPayload, { dataEpoch: epoch });
    assert.equal(dupRes.ok, true, "同内容重发应幂等成功");
    assert.equal(dupRes.data.duplicate, true, "重发响应必须标记 duplicate=true");
    assert.equal(dupRes.data.day.completedCount, 2, "重发后今日完成组数必须保持为 2");
  }
  assert.equal(bridge.db.count("sessions"), 2, "数据库会话总数必须保持为 2");

  // 篡改同 sessionId 内容 -> 返回 ID_CONFLICT，不自动换 sessionId
  const tampered = Object.assign({}, firstPayload, { completedReps: 7, finished: false });
  const conflictRes = await dev1.appStore.submitSession(tampered);
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.state, "conflict");
  assert.equal(conflictRes.error.code, "ID_CONFLICT");
  assert.equal(bridge.db.count("sessions"), 2, "ID_CONFLICT 后不得写入新记录");
  const outboxSnap = dev1.appStore.getState().outbox;
  assert.equal(outboxSnap.blockedConflictCount, 1);
  assert.equal(outboxSnap.items[0].sessionId, "ses_t05_dev1_001");
});

// ---------------------------------------------------------------------------
// T06：训练中断网暂存、重启核验身份后单次补交；模拟存储已满不得误报保存成功
// ---------------------------------------------------------------------------
register("T06", "断网暂存重启单次补交 + 存储已满不得误报保存成功", "offline", async () => {
  const bridge = createCloudBridge();
  const dev = bridge.createDevice("t06_dev", { openId: "openid_syn_t06" });
  await dev.appStore.openAccount({ consented: true });

  // 1. 断网完成训练 -> 进入持久化待提交队列
  dev.setNetworkMode("offline");
  const player = dev.makeComponent("components/player/player.js");
  player.start(dev.appStore.getStore().getPlans()[0]);
  const offlineSid = player.currentSessionId;
  player.metro.beginRunning();
  player.metro.finishAll(true);
  if (player.lastSubmitPromise) await player.lastSubmitPromise;
  assert.equal(player.data.saveState, "queued_offline");
  assert.equal(dev.appStore.getState().outbox.totalCount, 1);
  assert.equal(bridge.db.count("sessions"), 0);
  player.onDoneOk();
  player.metro.dispose();

  // 2. 杀进程重启 + 恢复联网 -> resumeAccount 核验身份后单次补交
  dev.restart();
  dev.setNetworkMode("online");
  const resumeRes = await dev.appStore.resumeAccount();
  assert.equal(resumeRes.ok, true);
  assert.equal(dev.appStore.getState().outbox.totalCount, 0, "补交完成后队列应清空");
  assert.equal(bridge.db.count("sessions"), 1, "应仅补交 1 条云端记录");
  assert.equal(bridge.db.allDocs("sessions")[0].sessionId, offlineSid);

  // 3. 模拟断网且本机存储已满 -> 严禁误报保存成功或已暂存
  dev.setNetworkMode("offline");
  dev.setStorageFull(true);
  const fullRes = await dev.appStore.submitSession({
    sessionId: "ses_t06_storage_full",
    planId: "plan_quick",
    planVersion: 1,
    endedAtMs: bridge.getNow(),
    offsetMin: 480,
    completedReps: 8,
    durationSec: 40,
    finished: true
  });
  assert.equal(fullRes.ok, false, "存储已满且断网时不得误报成功");
  assert.equal(fullRes.state, "save_failed");
  assert.notEqual(fullRes.state, "saved_cloud");
  assert.notEqual(fullRes.state, "queued_offline");
  dev.setStorageFull(false);
  dev.setNetworkMode("online");
});

// ---------------------------------------------------------------------------
// T07：跨午夜结束与跨日补交，按结束当地日期归属并回算连续天数；今日未达标时昨日连续仍可见
// ---------------------------------------------------------------------------
register("T07", "跨午夜归属 + 跨日补交回算连续 + 今日未达标昨日连续仍可见", "timezone", async () => {
  // 东八区 2026-12-29 00:10:00 = UTC 2026-12-28 16:10:00
  const nowUtc = Date.UTC(2026, 11, 28, 16, 10, 0);
  const bridge = createCloudBridge({ initialNowMs: nowUtc });
  const dev = bridge.createDevice("t07_dev", { openId: "openid_syn_t07" });

  await dev.appStore.openAccount({ consented: true, offsetMin: 480 });
  await dev.appStore.updateCloudPreferences({ dailyGoalGroups: 1 });

  // 1. 昨日（东八区 2026-12-28 22:00）达标，今日尚未训练 -> 昨日连续 1 天仍可见
  const yesterdayMs = Date.UTC(2026, 11, 28, 14, 0, 0);
  const yRes = await dev.appStore.submitSession({
    sessionId: "ses_t07_yesterday",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: yesterdayMs,
    offsetMin: 480,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  assert.equal(yRes.ok, true);
  assert.equal(yRes.day.dayKey, "2026-12-28");

  const resumeBeforeToday = await dev.appStore.resumeAccount({ offsetMin: 480 });
  assert.equal(resumeBeforeToday.ok, true);
  assert.equal(resumeBeforeToday.data.summary.today.dayKey, "2026-12-29");
  assert.equal(resumeBeforeToday.data.summary.today.completedCount, 0);
  assert.equal(resumeBeforeToday.data.summary.streak.current, 1, "今日未达标时昨日连续 1 天仍应可见");

  // 2. 跨午夜结束（东八区 2026-12-29 00:05）-> 归属 2026-12-29，连续升为 2
  const afterMidnightMs = Date.UTC(2026, 11, 28, 16, 5, 0);
  const tRes = await dev.appStore.submitSession({
    sessionId: "ses_t07_after_midnight",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: afterMidnightMs,
    offsetMin: 480,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  assert.equal(tRes.ok, true);
  assert.equal(tRes.day.dayKey, "2026-12-29");

  // 3. 跨日补交前天（东八区 2026-12-27 20:00）-> 服务端回算连续天数为 3
  const twoDaysAgoMs = Date.UTC(2026, 11, 27, 12, 0, 0);
  const lateRes = await dev.appStore.submitSession({
    sessionId: "ses_t07_late_backfill",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: twoDaysAgoMs,
    offsetMin: 480,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  assert.equal(lateRes.ok, true);
  assert.equal(lateRes.day.dayKey, "2026-12-27");

  const resumeFinal = await dev.appStore.resumeAccount({ offsetMin: 480 });
  assert.equal(resumeFinal.ok, true);
  assert.equal(resumeFinal.data.summary.streak.current, 3, "补交前天记录后连续天数应回算为 3");
});

// ---------------------------------------------------------------------------
// T08：首条训练后改目标 3→5，今日锁定原目标 3、下一训练日生效，另一设备旧版本触发 VERSION_CONFLICT
// ---------------------------------------------------------------------------
register("T08", "首条训练后改目标锁定今日 3、次日生效 + 旧版本触发 VERSION_CONFLICT", "preferences", async () => {
  const day1Ms = Date.UTC(2026, 11, 29, 2, 0, 0);
  const bridge = createCloudBridge({ initialNowMs: day1Ms });
  const dev1 = bridge.createDevice("t08_dev1", { openId: "openid_syn_t08" });
  const dev2 = bridge.createDevice("t08_dev2", { openId: "openid_syn_t08" });

  await dev1.appStore.openAccount({ consented: true, offsetMin: 480 });
  await dev2.appStore.resumeAccount({ offsetMin: 480 });

  // 今日首条训练锁定 goalGroups = 3
  dev1.use();
  const s1 = await dev1.appStore.submitSession({
    sessionId: "ses_t08_day1",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: day1Ms - 1000,
    offsetMin: 480,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  assert.equal(s1.ok, true);
  assert.equal(s1.day.goalGroups, 3);

  // 设备一将目标从 3 改为 5
  const u1 = await dev1.appStore.updateCloudPreferences({ dailyGoalGroups: 5 });
  assert.equal(u1.ok, true);
  assert.equal(u1.data.preferences.dailyGoalGroups, 5);
  assert.equal(u1.data.preferences.version, 2);
  assert.equal(dev1.appStore.getState().summary.today.goalGroups, 3, "今日目标快照须保持锁定为 3");

  // 服务端今日汇总仍锁定 3
  const day1Check = await dev1.appStore.loadDay("2026-12-29");
  assert.equal(day1Check.ok, true);
  assert.equal(day1Check.data.day.goalGroups, 3);

  // 设备二持旧版本 1 提交修改 -> 触发 VERSION_CONFLICT 并带回最新偏好
  dev2.use();
  assert.equal(dev2.appStore.getState().preferences.version, 1);
  const conflict = await dev2.appStore.updateCloudPreferences({ dailyGoalGroups: 4 });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, "VERSION_CONFLICT");
  assert.equal(dev2.appStore.getState().preferences.dailyGoalGroups, 5, "冲突后应同步最新目标 5");
  assert.equal(dev2.appStore.getState().preferences.version, 2);

  // 下一训练日提交记录 -> 新目标 5 生效
  const day2Ms = day1Ms + 86400000;
  bridge.setNow(day2Ms);
  dev1.use();
  const s2 = await dev1.appStore.submitSession({
    sessionId: "ses_t08_day2",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: day2Ms - 1000,
    offsetMin: 480,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  assert.equal(s2.ok, true);
  assert.equal(s2.day.dayKey, "2026-12-30");
  assert.equal(s2.day.goalGroups, 5, "下一训练日应按新目标 5 生效");
});

// ---------------------------------------------------------------------------
// T09：账号 B 重放账号 A 的请求、游标与导出/删除凭证全部拒绝；切账号后 A 的迟到回包被丢弃
// ---------------------------------------------------------------------------
register("T09", "账号 B 重放 A 请求/游标/导出/删除凭证全拒 + 切账号丢弃迟到回包", "idor", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 3, 0, 0);
  const bridge = createCloudBridge({ initialNowMs: nowMs });
  const devA = bridge.createDevice("t09_devA", { openId: "openid_syn_t09_A" });
  const devB = bridge.createDevice("t09_devB", { openId: "openid_syn_t09_B" });
  const devA2 = bridge.createDevice("t09_devA2", { openId: "openid_syn_t09_A2" });

  // 账号 A 建户并写入 3 条记录，产生分页游标与导出游标
  devA.use();
  const openA = await devA.appStore.openAccount({ consented: true, offsetMin: 480 });
  assert.equal(openA.ok, true);
  for (let i = 0; i < 3; i += 1) {
    const r = await devA.appStore.submitSession({
      sessionId: "ses_t09_a_" + i,
      planId: "plan_beginner",
      planVersion: 1,
      endedAtMs: nowMs - (3 - i) * 60000,
      offsetMin: 480,
      completedReps: 10,
      durationSec: 60,
      finished: true
    });
    assert.equal(r.ok, true);
  }
  const dayPageA = await devA.appStore.loadDay("2026-12-29", { limit: 2 });
  assert.equal(dayPageA.ok, true);
  assert.ok(dayPageA.data.nextCursor, "账号 A 日明细分页应产生游标");

  const expPageA = await devA.appStore.exportCloudData({ limit: 2 });
  assert.equal(expPageA.ok, true);
  assert.ok(expPageA.data.nextCursor, "账号 A 导出分页应产生游标");

  // 账号 A2 发起删除以获取删除回执凭证
  devA2.use();
  await devA2.appStore.openAccount({ consented: true, offsetMin: 480 });
  const delA2 = await devA2.appStore.requestAccountDeletion({ confirmed: true });
  assert.equal(delA2.ok, true);
  assert.ok(delA2.data.jobId && delA2.data.receiptToken);

  // 账号 B 开户并尝试跨账号重放全部凭证
  devB.use();
  const openB = await devB.appStore.openAccount({ consented: true, offsetMin: 480 });
  assert.equal(openB.ok, true);
  const epochB = openB.data.dataEpoch;

  // 1) B 持 A 的 dataEpoch 发起请求 -> 拒绝
  const replayEpoch = await devB.cloudService.callTilemoApi(
    "history.month",
    { month: "2026-12" },
    { dataEpoch: openA.data.dataEpoch }
  );
  assert.equal(replayEpoch.ok, false);
  assert.ok(["STALE_EPOCH", "FORBIDDEN"].includes(replayEpoch.error.code));

  // 2) B 伪造越权字段 accountId/userId -> 拒绝
  const forgedField = await devB.cloudService.callTilemoApi(
    "history.month",
    { month: "2026-12", userId: openA.data.accountId },
    { dataEpoch: epochB }
  );
  assert.equal(forgedField.ok, false);
  assert.ok(["INVALID_INPUT", "FORBIDDEN"].includes(forgedField.error.code));

  // 3) B 重放 A 的 history.day 游标 -> 拒绝
  const replayDayCursor = await devB.cloudService.callTilemoApi(
    "history.day",
    { dayKey: "2026-12-29", limit: 2, cursor: dayPageA.data.nextCursor },
    { dataEpoch: epochB }
  );
  assert.equal(replayDayCursor.ok, false);
  assert.equal(replayDayCursor.error.code, "FORBIDDEN");

  // 4) B 重放 A 的 data.export 游标 -> 拒绝
  const replayExportCursor = await devB.cloudService.callTilemoApi(
    "data.export",
    { limit: 2, cursor: expPageA.data.nextCursor },
    { dataEpoch: epochB }
  );
  assert.equal(replayExportCursor.ok, false);
  assert.equal(replayExportCursor.error.code, "FORBIDDEN");

  // 5) B 重放 A2 的删除回执凭证 -> 拒绝
  const replayReceipt = await devB.cloudService.callTilemoApi("deletion.status", {
    jobId: delA2.data.jobId,
    receiptToken: delA2.data.receiptToken
  });
  assert.equal(replayReceipt.ok, false);
  assert.ok(["FORBIDDEN", "NOT_FOUND"].includes(replayReceipt.error.code));

  // 6) 迟到回包乱序投递：同设备在 A 发起 loadDay 后挂起回包，切换至 B 后再释放 A 的迟到回包
  devA.use();
  const held = devA.holdNextResponse((rec) => rec.envelope.action === "history.day");
  const inFlightA = devA.appStore.loadDay("2026-12-29", { limit: 10 });
  await held.waitUntilHeld();

  // 切换该设备为账号 B 并恢复 B 状态
  devA.setOpenId("openid_syn_t09_B");
  const switchedB = await devA.appStore.resumeAccount({ offsetMin: 480 });
  assert.equal(switchedB.ok, true);
  assert.equal(devA.appStore.getState().account.accountId, openB.data.accountId);

  // 此时释放账号 A 的迟到回包 -> 必须被丢弃且不得污染账号 B 视图
  held.release();
  const lateRes = await inFlightA;
  assert.equal(lateRes.ok, false);
  assert.equal(lateRes.stale, true, "切账号后的迟到回包必须标记 stale 并丢弃");
  assert.equal(devA.appStore.getState().account.accountId, openB.data.accountId);
  assert.equal(devA.appStore.getContainer().state.dayCache["2026-12-29"], undefined, "迟到回包不得污染账号 B 缓存");
});

// ---------------------------------------------------------------------------
// T10：多月多页导出中途新增训练，仅含快照范围内本人记录；分享结束或取消后清理临时文件
// ---------------------------------------------------------------------------
register("T10", "多月多页快照导出防污染 + 分享结束与取消均清理临时文件", "export", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 3, 0, 0);
  const bridge = createCloudBridge({ initialNowMs: nowMs });
  const devA = bridge.createDevice("t10_devA", { openId: "openid_syn_t10_A" });
  const devB = bridge.createDevice("t10_devB", { openId: "openid_syn_t10_B" });

  // 账号 B 写入 1 条记录（用于确认导出仅含本人记录）
  devB.use();
  await devB.appStore.openAccount({ consented: true, offsetMin: 480 });
  await devB.appStore.submitSession({
    sessionId: "ses_t10_other_user_B",
    planId: "plan_quick",
    planVersion: 1,
    endedAtMs: nowMs - 5000,
    offsetMin: 480,
    completedReps: 8,
    durationSec: 40,
    finished: true
  });

  // 账号 A 写入跨 2 个月共 5 条记录（11 月 2 条 + 12 月 3 条）
  devA.use();
  await devA.appStore.openAccount({ consented: true, offsetMin: 480 });
  const timestamps = [
    Date.UTC(2026, 10, 28, 10, 0, 0),
    Date.UTC(2026, 10, 29, 10, 0, 0),
    Date.UTC(2026, 11, 27, 10, 0, 0),
    Date.UTC(2026, 11, 28, 10, 0, 0),
    nowMs - 60000
  ];
  for (let i = 0; i < timestamps.length; i += 1) {
    const r = await devA.appStore.submitSession({
      sessionId: "ses_t10_a_" + i,
      planId: "plan_beginner",
      planVersion: 1,
      endedAtMs: timestamps[i],
      offsetMin: 480,
      completedReps: 10,
      durationSec: 60,
      finished: true
    });
    assert.equal(r.ok, true);
  }

  // 在第 1 页导出返回后、第 2 页拉取前中途插入 1 条新训练
  let exportPageCount = 0;
  let injectedMidExport = false;
  const epochA = devA.appStore.getState().account.dataEpoch;
  devA.setCallInterceptor(async (record, proceed) => {
    const res = await proceed();
    if (record.envelope.action === "data.export") {
      exportPageCount += 1;
      if (exportPageCount === 1 && !injectedMidExport) {
        injectedMidExport = true;
        await bridge.callApi(
          {
            v: 1,
            action: "session.create",
            requestId: "req_t10_mid_export_new",
            dataEpoch: epochA,
            data: {
              sessionId: "ses_t10_mid_export_new",
              planId: "plan_quick",
              planVersion: 1,
              endedAtMs: nowMs - 1000,
              offsetMin: 480,
              completedReps: 8,
              durationSec: 40,
              finished: true
            }
          },
          { APPID: bridge.DEFAULT_APP_ID, OPENID: "openid_syn_t10_A", SOURCE: "wx_client" }
        );
      }
    }
    return res;
  });

  const exportRes = await devA.backup.fetchFullCloudExport(devA.appStore.getContainer(), { pageLimit: 2 });
  devA.setCallInterceptor(null);

  assert.equal(exportRes.ok, true);
  assert.equal(exportRes.pagesFetched, 3, "5 条记录每页 2 条应分页拉取 3 页");
  assert.equal(exportRes.payload.sessions.length, 5, "快照导出不得包含中途新增的第 6 条记录");
  const ids = exportRes.payload.sessions.map((s) => s.sessionId);
  assert.ok(!ids.includes("ses_t10_mid_export_new"), "中途新增记录不应进入本次快照导出");
  assert.ok(!ids.includes("ses_t10_other_user_B"), "导出绝不得包含他人记录");
  const jsonStr = JSON.stringify(exportRes.payload);
  assert.ok(!jsonStr.includes("openId") && !jsonStr.includes("userId"), "导出不得含身份映射字段");

  // 分享成功清理临时文件
  devA.setShareFileHandler((o) => {
    assert.ok(devA.files.has(o.filePath), "分享时临时文件应已写入");
    if (o.success) o.success({ errMsg: "shareFileMessage:ok" });
    if (o.complete) o.complete({ errMsg: "shareFileMessage:ok" });
  });
  const okShare = await devA.backup.shareCloudExport(devA.appStore.getContainer(), { pageLimit: 10 });
  assert.equal(okShare.ok, true);
  assert.equal(devA.files.size, 0, "分享成功后必须清理临时文件");

  // 分享取消清理临时文件
  devA.setShareFileHandler((o) => {
    assert.ok(devA.files.has(o.filePath), "取消前临时文件应存在");
    if (o.fail) o.fail({ errMsg: "shareFileMessage:fail cancel" });
    if (o.complete) o.complete({ errMsg: "shareFileMessage:fail cancel" });
  });
  const cancelShare = await devA.backup.shareCloudExport(devA.appStore.getContainer(), { pageLimit: 10 });
  assert.equal(cancelShare.ok, false);
  assert.equal(cancelShare.cancelled, true);
  assert.equal(devA.files.size, 0, "分享取消后必须清理临时文件");
});

// ---------------------------------------------------------------------------
// T11：账号 A 删除立即冻结、任务失败可重试、旧设备带旧队列重连永久失效、重开为空库
// ---------------------------------------------------------------------------
register("T11", "删除立即冻结 + 清理失败可重试 + 旧代次队列永久失效 + 重开为空库", "deletion", async () => {
  const bridge = createCloudBridge({ cleanupBatchSize: 1 });
  const dev1 = bridge.createDevice("t11_dev1", { openId: "openid_syn_t11" });
  const dev2 = bridge.createDevice("t11_dev2", { openId: "openid_syn_t11" });

  dev1.use();
  const open1 = await dev1.appStore.openAccount({ consented: true });
  const oldAccountId = open1.data.accountId;
  const oldEpoch = open1.data.dataEpoch;
  await dev1.appStore.submitSession({
    sessionId: "ses_t11_initial",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: bridge.getNow() - 10000,
    offsetMin: 480,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });

  // 设备二登录并断网暂存一条旧代次待提交记录
  dev2.use();
  await dev2.appStore.resumeAccount();
  dev2.setNetworkMode("offline");
  const qRes = await dev2.appStore.submitSession({
    sessionId: "ses_t11_stale_offline",
    planId: "plan_quick",
    planVersion: 1,
    endedAtMs: bridge.getNow() - 5000,
    offsetMin: 480,
    completedReps: 8,
    durationSec: 40,
    finished: true
  });
  assert.equal(qRes.state, "queued_offline");

  // 设备一发起删除 -> 立即冻结（ACCOUNT_DELETING）
  dev1.use();
  const delRes = await dev1.appStore.requestAccountDeletion({ confirmed: true });
  assert.equal(delRes.ok, true);
  assert.equal(dev1.appStore.getState().accountStatus, "deleting");

  const blockedWrite = await dev1.cloudService.callTilemoApi(
    "session.create",
    {
      sessionId: "ses_t11_during_deleting",
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: bridge.getNow(),
      offsetMin: 480,
      completedReps: 8,
      durationSec: 40,
      finished: true
    },
    { dataEpoch: oldEpoch }
  );
  assert.equal(blockedWrite.ok, false);
  assert.equal(blockedWrite.error.code, "ACCOUNT_DELETING");

  // 模拟后台清理任务首次失败 -> 再次重试成功完成
  const rawDeleteDoc = bridge.db.deleteDoc.bind(bridge.db);
  let failOnce = true;
  bridge.db.deleteDoc = async (col, id) => {
    if (failOnce && col === "sessions") {
      failOnce = false;
      throw new Error("simulated cleanup transient failure");
    }
    return rawDeleteDoc(col, id);
  };
  const firstRun = await bridge.runCleanup({}, { triggerSource: "timer" });
  bridge.db.deleteDoc = rawDeleteDoc;
  assert.equal(firstRun.processed[0].state, "retry_needed", "清理失败应进入 retry_needed 可重试态");

  const secondRun = await bridge.runCleanup({}, { triggerSource: "timer" });
  assert.equal(secondRun.processed[0].state, "completed", "重试清理应成功完成");
  assert.equal(bridge.db.count("sessions"), 0);
  assert.equal(bridge.db.count("accounts"), 0);
  assert.equal(bridge.db.count("identities"), 0);

  // 重新开启 -> 获得新 accountId 与新 dataEpoch，且为空库
  const reopen = await dev1.appStore.openAccount({ consented: true });
  assert.equal(reopen.ok, true);
  assert.notEqual(reopen.data.accountId, oldAccountId, "重开必须分配新 accountId");
  assert.notEqual(reopen.data.dataEpoch, oldEpoch, "重开必须分配新 dataEpoch");
  assert.equal(reopen.data.summary.totals.completedSessions, 0, "重开必须为空库");

  // 旧设备带旧代次队列重连 -> 触发 STALE_EPOCH 永久失效，绝不污染新账号
  dev2.use();
  dev2.setNetworkMode("online");
  const flushOld = await dev2.appStore.flushOutbox({ force: true });
  assert.equal(flushOld.flushed, 0);
  assert.equal(dev2.appStore.getState().outbox.quarantined, true, "旧代次队列必须被永久隔离");
  assert.equal(dev2.appStore.getState().lastError.code, "STALE_EPOCH");
  assert.equal(bridge.db.count("sessions"), 0, "旧代次补交绝不能写入新空库");
});

// ---------------------------------------------------------------------------
// T12：体验包误指生产环境阻断云调用；云函数不可用与权限被拒提示可重试、不切库、不清空、不显假 0
// ---------------------------------------------------------------------------
register("T12", "体验包误指生产零调用阻断 + 故障降级不切库不清空不显假 0", "environment", async () => {
  const bridge = createCloudBridge();

  // 1. 体验包误指生产 EnvId -> 立即阻断，0 次 wx.cloud.callFunction
  const badCfg = bridge.createDefaultEnvConfig();
  badCfg.channels.trial.envId = bridge.DEFAULT_PROD_ENV_ID;
  const trialDev = bridge.createDevice("t12_trial_bad", {
    openId: "openid_syn_t12",
    envVersion: "trial",
    envConfig: badCfg
  });
  const blockedOpen = await trialDev.appStore.openAccount({ consented: true });
  assert.equal(blockedOpen.ok, false);
  assert.equal(blockedOpen.error.code, "FORBIDDEN");
  assert.equal(blockedOpen.error.details.reason, "CHANNEL_ENV_MISMATCH");
  assert.equal(trialDev.cloudCalls.length, 0, "体验包误指生产时必须零云函数调用");

  // 2. 正常环境写入 1 条记录后，注入云函数不可用（TEMPORARY）与权限被拒（FORBIDDEN）
  const dev = bridge.createDevice("t12_dev_ok", { openId: "openid_syn_t12_ok" });
  await dev.appStore.openAccount({ consented: true });
  const envBefore = dev.appStore.getState().account.envId;
  await dev.appStore.submitSession({
    sessionId: "ses_t12_keep",
    planId: "plan_beginner",
    planVersion: 1,
    endedAtMs: bridge.getNow() - 1000,
    offsetMin: 480,
    completedReps: 10,
    durationSec: 60,
    finished: true
  });
  const today = dev.core.todayKey();
  await dev.appStore.loadMonth(today.slice(0, 7));
  await dev.appStore.loadDay(today);

  const home = dev.makePage("pages/home/home.js");
  const history = dev.makePage("pages/history/history.js");
  home.onLoad();
  history.onLoad();
  home.onShow();
  history.onShow();
  assert.equal(home.data.done, 1);

  // 云函数不可用 -> 不切库、不清空已确认记录、返回可重试 TEMPORARY
  dev.setNetworkMode("unavailable");
  const tempRes = await dev.appStore.loadMonth(today.slice(0, 7));
  assert.equal(tempRes.ok, false);
  assert.equal(tempRes.error.code, "TEMPORARY");
  assert.equal(dev.appStore.getState().account.envId, envBefore, "故障不得自动切换环境");
  assert.ok(dev.appStore.getContainer().state.dayCache[today].items.length === 1, "故障不得清空已有记录");

  // 权限被拒 -> 进入 auth_failed 错误态，展示「—」绝不显示虚假 0
  dev.setNetworkMode("forbidden");
  const forbRes = await dev.appStore.resumeAccount();
  assert.equal(forbRes.ok, false);
  assert.equal(forbRes.error.code, "FORBIDDEN");
  assert.equal(home.data.viewState, "error");
  assert.equal(home.data.doneDisplay, "—", "故障态严禁显示虚假 0");
  assert.equal(bridge.db.count("sessions"), 1, "云端既有记录不得被清空");

  home.onUnload();
  history.onUnload();
});

// ---------------------------------------------------------------------------
// T13：清理本机缓存保留云端数据 + 备份恢复演练先重放删除清单不复活已删记录
// ---------------------------------------------------------------------------
register("T13", "清本机缓存保留云端数据 + 备份恢复重放删除清单防复活", "recovery", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 3, 0, 0);
  const bridge = createCloudBridge({ initialNowMs: nowMs });
  const devA = bridge.createDevice("t13_devA", { openId: "openid_syn_t13_A" });
  const devB = bridge.createDevice("t13_devB", { openId: "openid_syn_t13_B" });

  // 账号 A 与 B 各自写入云端数据
  devA.use();
  const openA = await devA.appStore.openAccount({ consented: true, offsetMin: 480 });
  for (let i = 0; i < 2; i += 1) {
    await devA.appStore.submitSession({
      sessionId: "ses_t13_a_" + i,
      planId: "plan_beginner",
      planVersion: 1,
      endedAtMs: nowMs - (2 - i) * 60000,
      offsetMin: 480,
      completedReps: 10,
      durationSec: 60,
      finished: true
    });
  }

  // 1. 清理本机缓存 -> 保留云端数据与本机设备偏好
  devA.appStore.updateDevicePrefs({ sound: false });
  const settings = devA.makePage("pages/settings/settings.js");
  settings.onLoad();
  settings.onClearLocalCache();
  settings.onUnload();
  assert.equal(devA.appStore.getState().devicePrefs.sound, false, "清缓存应保留设备偏好");

  devA.restart();
  const resumeAfterCacheClear = await devA.appStore.resumeAccount({ offsetMin: 480 });
  assert.equal(resumeAfterCacheClear.ok, true);
  assert.equal(resumeAfterCacheClear.data.summary.today.completedCount, 2, "清本机缓存后云端记录必须完整保留");

  // 账号 B 写入 1 条记录
  devB.use();
  const openB = await devB.appStore.openAccount({ consented: true, offsetMin: 480 });
  await devB.appStore.submitSession({
    sessionId: "ses_t13_b_1",
    planId: "plan_quick",
    planVersion: 1,
    endedAtMs: nowMs - 10000,
    offsetMin: 480,
    completedReps: 8,
    durationSec: 40,
    finished: true
  });

  // 2. 删除前拍摄备份快照 -> 账号 A 删除并清理 -> 恢复旧快照 -> 先重放删除清单
  const preDeleteBackup = bridge.snapshotDb();

  devA.use();
  const delA = await devA.appStore.requestAccountDeletion({ confirmed: true });
  assert.equal(delA.ok, true);
  const cleanupRes = await bridge.runCleanup({}, { triggerSource: "timer" });
  assert.equal(cleanupRes.processed[0].state, "completed");

  const manifest = bridge.db.allDocs("deletion_jobs");
  assert.equal(manifest.length, 1);

  // 模拟备份回滚导致账号 A 数据复活
  bridge.restoreDb(preDeleteBackup);
  assert.equal(
    bridge.db.allDocs("sessions").filter((s) => s.userId === openA.data.accountId).length,
    2,
    "恢复旧备份后 A 的数据应处于待清除的复活态"
  );

  // 重放删除清单
  const replayRes = await bridge.runCleanup(
    { operation: "replayDeletionManifest", manifest },
    { triggerSource: "internal_admin" }
  );
  assert.equal(replayRes.ok, true);
  assert.equal(replayRes.replayedCount, 1);

  // 断言 A 零复活，B 完好无损
  for (const col of ["identities", "accounts", "preferences", "sessions", "daily_stats"]) {
    const leftoverA = bridge.db.allDocs(col).filter((d) => d.userId === openA.data.accountId);
    assert.equal(leftoverA.length, 0, `集合 ${col} 不得复活已删除账号 A 的记录`);
  }

  devA.restart();
  const resumeADead = await devA.appStore.resumeAccount({ offsetMin: 480 });
  assert.equal(resumeADead.ok, false);
  assert.equal(resumeADead.error.code, "CONSENT_REQUIRED");

  devB.restart();
  const resumeBAlive = await devB.appStore.resumeAccount({ offsetMin: 480 });
  assert.equal(resumeBAlive.ok, true);
  assert.equal(resumeBAlive.data.accountId, openB.data.accountId);
  assert.equal(resumeBAlive.data.summary.today.completedCount, 1);
});

async function main() {
  const scenarioResults = [];
  let duplicateSubmitFailures = 0;
  let idorFailures = 0;

  for (const sc of scenarios) {
    const startedAt = Date.now();
    try {
      await sc.fn();
      scenarioResults.push({
        id: sc.id,
        title: sc.title,
        category: sc.category,
        status: "PASS",
        durationMs: Date.now() - startedAt
      });
    } catch (err) {
      if (sc.category === "duplicate_submit") duplicateSubmitFailures += 1;
      if (sc.category === "idor") idorFailures += 1;
      scenarioResults.push({
        id: sc.id,
        title: sc.title,
        category: sc.category,
        status: "FAIL",
        durationMs: Date.now() - startedAt,
        error: err && err.message ? err.message : String(err)
      });
    }
  }

  const total = scenarioResults.length;
  const passed = scenarioResults.filter((r) => r.status === "PASS").length;
  const failed = total - passed;
  const passRate = total > 0 ? Number(((passed / total) * 100).toFixed(2)) : 0;

  const summary = {
    suite: "cloud-e2e",
    t01ToT13Total: 13,
    t01ToT13Covered: scenarioResults.filter((r) => /^T(0[1-9]|1[0-3])$/.test(r.id)).length,
    t01ToT13Passed: scenarioResults.filter((r) => /^T(0[1-9]|1[0-3])$/.test(r.id) && r.status === "PASS").length,
    duplicateSubmitFailures,
    idorFailures,
    passed,
    failed,
    total,
    passRate,
    scenarios: scenarioResults
  };

  if (JSON_MODE) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    for (const r of scenarioResults) {
      if (r.status === "PASS") {
        console.log(`PASS ${r.id} ${r.title} (${r.durationMs}ms)`);
      } else {
        console.log(`FAIL ${r.id} ${r.title} -> ${r.error}`);
      }
    }
    console.log("\n=== T01–T13 Cloud E2E Summary ===");
    console.log(`T01–T13 Coverage : ${summary.t01ToT13Covered} / ${summary.t01ToT13Total} (PASS: ${summary.t01ToT13Passed})`);
    console.log(`Duplicate Submit Failures : ${summary.duplicateSubmitFailures}`);
    console.log(`Cross-Account IDOR Failures : ${summary.idorFailures}`);
    console.log(`Pass Rate : ${summary.passed}/${summary.total} (${summary.passRate}%)`);
  }

  setTimeout(() => process.exit(failed ? 1 : 0), 20);
}

main();
