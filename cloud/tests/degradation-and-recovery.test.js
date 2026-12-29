"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig } = require("../functions/tilemoApi/config");
const {
  rebuildDailyStats,
  replayDeletionManifest
} = require("../functions/tilemoCleanup/src/cleanup");
const { createTestEnv, makeWxContext, OTHER_APP_ID } = require("./helpers");

test("T12：运行时配置正确解析降级开关环境变量（默认关闭）", () => {
  const prevWrites = process.env.TILEMO_WRITES_DISABLED;
  const prevReads = process.env.TILEMO_READS_AND_EXPORT_DISABLED;
  try {
    delete process.env.TILEMO_WRITES_DISABLED;
    delete process.env.TILEMO_READS_AND_EXPORT_DISABLED;
    const defaultCfg = loadConfig();
    assert.equal(defaultCfg.writesDisabled, false);
    assert.equal(defaultCfg.readsAndExportDisabled, false);

    process.env.TILEMO_WRITES_DISABLED = "true";
    process.env.TILEMO_READS_AND_EXPORT_DISABLED = "1";
    const enabledCfg = loadConfig();
    assert.equal(enabledCfg.writesDisabled, true);
    assert.equal(enabledCfg.readsAndExportDisabled, true);

    const overriddenCfg = loadConfig({ writesDisabled: false });
    assert.equal(overriddenCfg.writesDisabled, false);
    assert.equal(overriddenCfg.readsAndExportDisabled, true);
  } finally {
    if (prevWrites === undefined) delete process.env.TILEMO_WRITES_DISABLED;
    else process.env.TILEMO_WRITES_DISABLED = prevWrites;
    if (prevReads === undefined) delete process.env.TILEMO_READS_AND_EXPORT_DISABLED;
    else process.env.TILEMO_READS_AND_EXPORT_DISABLED = prevReads;
  }
});

test("T12：开启 writesDisabled 拒绝写入类动作，保留只读查询与独立删除通道", async () => {
  const env = createTestEnv({
    initialNowMs: Date.UTC(2026, 11, 29, 4, 0, 0)
  });
  const ctxA = makeWxContext("syn_openid_t12_a");
  const ctxNew = makeWxContext("syn_openid_t12_new");

  // 正常期先开户并写入 1 条训练记录
  const openRes = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t12_open_1",
      data: { consented: true, consentVersion: "2026-12-v1", offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(openRes.ok, true);
  const { dataEpoch } = openRes.data;

  const sesRes = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t12_ses_1",
      dataEpoch,
      data: {
        sessionId: "ses_t12_001",
        planId: "plan_beginner",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 3, 55, 0),
        offsetMin: 480,
        completedReps: 10,
        durationSec: 120,
        finished: true
      }
    },
    ctxA
  );
  assert.equal(sesRes.ok, true);

  // 开启只暂停写入开关
  env.config.writesDisabled = true;

  // 1. 全部写入类动作均被拒绝并返回 TEMPORARY
  const openBlocked = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t12_open_blocked",
      data: { consented: true, consentVersion: "2026-12-v1", offsetMin: 480 }
    },
    ctxNew
  );
  assert.equal(openBlocked.ok, false);
  assert.equal(openBlocked.error.code, "TEMPORARY");
  assert.equal(openBlocked.error.details.degraded, "writes_disabled");
  assert.ok(openBlocked.error.retryAfterMs > 0);

  const sesBlocked = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t12_ses_blocked",
      dataEpoch,
      data: {
        sessionId: "ses_t12_002",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 3, 58, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 90,
        finished: true
      }
    },
    ctxA
  );
  assert.equal(sesBlocked.ok, false);
  assert.equal(sesBlocked.error.code, "TEMPORARY");
  assert.equal(env.db.count("sessions"), 1);

  const prefBlocked = await env.callApi(
    {
      v: 1,
      action: "preferences.update",
      requestId: "req_t12_pref_blocked",
      dataEpoch,
      data: { dailyGoalGroups: 5, expectedVersion: 1 }
    },
    ctxA
  );
  assert.equal(prefBlocked.ok, false);
  assert.equal(prefBlocked.error.code, "TEMPORARY");

  // 2. 只读查询（account.resume / history.month / history.day）仍可用
  const resumeRes = await env.callApi(
    {
      v: 1,
      action: "account.resume",
      requestId: "req_t12_resume_ok",
      data: { offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(resumeRes.ok, true);
  assert.equal(resumeRes.data.summary.today.completedCount, 1);

  const monthRes = await env.callApi(
    {
      v: 1,
      action: "history.month",
      requestId: "req_t12_month_ok",
      dataEpoch,
      data: { month: "2026-12" }
    },
    ctxA
  );
  assert.equal(monthRes.ok, true);
  assert.equal(monthRes.data.days.length, 1);

  const dayRes = await env.callApi(
    {
      v: 1,
      action: "history.day",
      requestId: "req_t12_day_ok",
      dataEpoch,
      data: { dayKey: "2026-12-29", limit: 30 }
    },
    ctxA
  );
  assert.equal(dayRes.ok, true);
  assert.equal(dayRes.data.items.length, 1);

  // 3. 独立删除通道（account.delete / deletion.status）仍可用
  const delRes = await env.callApi(
    {
      v: 1,
      action: "account.delete",
      requestId: "req_t12_del_ok",
      dataEpoch,
      data: { confirmed: true, operationId: "op_t12_del_1" }
    },
    ctxA
  );
  assert.equal(delRes.ok, true);
  assert.equal(delRes.data.state, "pending");

  const statusRes = await env.callApi(
    {
      v: 1,
      action: "deletion.status",
      requestId: "req_t12_del_status_ok",
      data: {
        jobId: delRes.data.jobId,
        receiptToken: delRes.data.receiptToken
      }
    },
    ctxA
  );
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.data.state, "pending");
});

test("T12：开启 readsAndExportDisabled 阻断读取与导出并保留身份与白名单安全边界", async () => {
  const env = createTestEnv({
    initialNowMs: Date.UTC(2026, 11, 29, 4, 0, 0)
  });
  const ctxA = makeWxContext("syn_openid_t12_isolate");

  const openRes = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t12_iso_open",
      data: { consented: true, consentVersion: "2026-12-v1", offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(openRes.ok, true);
  const { dataEpoch } = openRes.data;

  // 开启极端串号应急隔离：同时关闭读取与导出
  env.config.readsAndExportDisabled = true;

  for (const [action, data] of [
    ["account.resume", { offsetMin: 480 }],
    ["history.month", { month: "2026-12" }],
    ["history.day", { dayKey: "2026-12-29", limit: 30 }],
    ["data.export", { limit: 30 }]
  ]) {
    const req = {
      v: 1,
      action,
      requestId: `req_t12_iso_${action}`,
      data
    };
    if (action !== "account.resume") {
      req.dataEpoch = dataEpoch;
    }
    const res = await env.callApi(req, ctxA);
    assert.equal(res.ok, false, `${action} 应被 readsAndExportDisabled 阻断`);
    assert.equal(res.error.code, "TEMPORARY");
    assert.equal(res.error.details.degraded, "reads_and_export_disabled");
  }

  // 安全边界仍优先：非白名单 AppID 与缺失身份仍返回 FORBIDDEN / AUTH_REQUIRED
  const badAppRes = await env.callApi(
    {
      v: 1,
      action: "history.month",
      requestId: "req_t12_bad_app",
      dataEpoch,
      data: { month: "2026-12" }
    },
    makeWxContext("syn_openid_t12_isolate", OTHER_APP_ID)
  );
  assert.equal(badAppRes.ok, false);
  assert.equal(badAppRes.error.code, "FORBIDDEN");

  const noAuthRes = await env.callApi(
    {
      v: 1,
      action: "account.resume",
      requestId: "req_t12_no_auth",
      data: { offsetMin: 480 }
    },
    {}
  );
  assert.equal(noAuthRes.ok, false);
  assert.equal(noAuthRes.error.code, "AUTH_REQUIRED");
});

test("T13：rebuildDailyStats 按明细精准重建每日汇总、保留原 goalGroups 快照并校验 revision 防并发覆盖", async () => {
  const env = createTestEnv({
    initialNowMs: Date.UTC(2026, 11, 29, 5, 0, 0)
  });
  const ctxA = makeWxContext("syn_openid_t13_rebuild");

  const openRes = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t13_open",
      data: { consented: true, consentVersion: "2026-12-v1", offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(openRes.ok, true);
  const { accountId: userId, dataEpoch } = openRes.data;

  // 第 1 条训练锁定 2026-12-29 的 goalGroups = 3
  const s1 = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t13_s1",
      dataEpoch,
      data: {
        sessionId: "ses_t13_001",
        planId: "plan_beginner",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 0, 0),
        offsetMin: 480,
        completedReps: 10,
        durationSec: 120,
        finished: true
      }
    },
    ctxA
  );
  assert.equal(s1.ok, true);

  // 修改每日目标 3 -> 5（不应影响 2026-12-29 已锁定的 goalGroups=3 快照）
  const pUp = await env.callApi(
    {
      v: 1,
      action: "preferences.update",
      requestId: "req_t13_pref",
      dataEpoch,
      data: { dailyGoalGroups: 5, expectedVersion: 1 }
    },
    ctxA
  );
  assert.equal(pUp.ok, true);

  // 同日再完成 1 组完整训练与 1 组部分训练
  const s2 = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t13_s2",
      dataEpoch,
      data: {
        sessionId: "ses_t13_002",
        planId: "plan_steady",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 3, 0, 0),
        offsetMin: 480,
        completedReps: 12,
        durationSec: 140,
        finished: true
      }
    },
    ctxA
  );
  assert.equal(s2.ok, true);

  const s3 = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t13_s3",
      dataEpoch,
      data: {
        sessionId: "ses_t13_003",
        planId: "plan_beginner",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 4, 0, 0),
        offsetMin: 480,
        completedReps: 4,
        durationSec: 45,
        finished: false
      }
    },
    ctxA
  );
  assert.equal(s3.ok, true);

  // 人为制造明细与汇总不一致（篡改当日计数并注入一条无明细的孤立异常日汇总）
  const targetDayDocId = `day:${userId}:${dataEpoch}:2026-12-29`;
  const corruptDay = await env.db.getDoc("daily_stats", targetDayDocId);
  assert.equal(corruptDay.goalGroups, 3);
  await env.db.setDoc("daily_stats", targetDayDocId, {
    userId,
    dataEpoch,
    dayKey: "2026-12-29",
    goalGroups: 3,
    completedCount: 99,
    partialCount: 0,
    revision: corruptDay.revision
  });
  await env.db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-12-20`, {
    userId,
    dataEpoch,
    dayKey: "2026-12-20",
    goalGroups: 3,
    completedCount: 5,
    partialCount: 0,
    revision: 1
  });

  // 严禁客户端直调、wx_http 或 timer 触发 rebuildDailyStats
  for (const forbiddenCtx of [
    { OPENID: "syn_openid_t13_rebuild", SOURCE: "wx_client" },
    { SOURCE: "wx_http", triggerSource: "internal_admin" },
    { triggerSource: "timer" },
    { SOURCE: "wx_timer" }
  ]) {
    await assert.rejects(
      () => env.runCleanup({ operation: "rebuildDailyStats", userId, dataEpoch }, forbiddenCtx),
      (err) => err && err.code === "FORBIDDEN"
    );
    await assert.rejects(
      () => rebuildDailyStats({ db: env.db, userId, dataEpoch }, forbiddenCtx),
      (err) => err && err.code === "FORBIDDEN"
    );
  }

  // 通过受限内部运维上下文执行明细重建
  const rebuildRes = await env.runCleanup(
    { operation: "rebuildDailyStats", userId, dataEpoch },
    { triggerSource: "internal_admin" }
  );
  assert.equal(rebuildRes.ok, true);
  assert.equal(rebuildRes.operation, "rebuildDailyStats");
  assert.equal(rebuildRes.rebuiltCount, 1);
  assert.equal(rebuildRes.removedOrphanCount, 1);
  assert.equal(rebuildRes.days[0].dayKey, "2026-12-29");
  assert.equal(rebuildRes.days[0].goalGroups, 3, "必须保留原 goalGroups=3 快照，不可被当前偏好 5 覆盖");
  assert.equal(rebuildRes.days[0].completedCount, 2);
  assert.equal(rebuildRes.days[0].partialCount, 1);

  // 核对查询接口返回已精准恢复且孤立日汇总已删除
  const monthRes = await env.callApi(
    {
      v: 1,
      action: "history.month",
      requestId: "req_t13_month_after",
      dataEpoch,
      data: { month: "2026-12" }
    },
    ctxA
  );
  assert.equal(monthRes.ok, true);
  assert.equal(monthRes.data.days.length, 1);
  assert.equal(monthRes.data.days[0].goalGroups, 3);
  assert.equal(monthRes.data.days[0].completedCount, 2);
  assert.equal(monthRes.data.days[0].partialCount, 1);

  // 验证事务内 accounts.revision 并发保护：模拟在读取明细后、事务执行前并发新写入推进 revision
  const wrappedDb = Object.create(env.db);
  let concurrentInjected = false;
  wrappedDb.runTransaction = async (fn) => {
    if (!concurrentInjected) {
      concurrentInjected = true;
      const concurrentSes = await env.callApi(
        {
          v: 1,
          action: "session.create",
          requestId: "req_t13_concurrent_s4",
          dataEpoch,
          data: {
            sessionId: "ses_t13_004",
            planId: "plan_quick",
            planVersion: 1,
            endedAtMs: Date.UTC(2026, 11, 29, 4, 30, 0),
            offsetMin: 480,
            completedReps: 8,
            durationSec: 90,
            finished: true
          }
        },
        ctxA
      );
      assert.equal(concurrentSes.ok, true);
    }
    return env.db.runTransaction(fn);
  };

  await assert.rejects(
    () => rebuildDailyStats({ db: wrappedDb, userId, dataEpoch }, { triggerSource: "internal_admin" }),
    (err) => err && err.code === "REVISION_CONFLICT"
  );

  // 确认并发新写入未被重建逻辑覆盖（completedCount 应为 3 而非被回写成 2）
  const latestDay = await env.db.getDoc("daily_stats", targetDayDocId);
  assert.equal(latestDay.completedCount, 3);
  assert.equal(latestDay.partialCount, 1);
  assert.equal(latestDay.goalGroups, 3);
});

test("T13：备份恢复演练先重放 deletion_jobs 清单，彻底清除复活数据且不影响有效用户", async () => {
  const env = createTestEnv({
    initialNowMs: Date.UTC(2026, 11, 29, 6, 0, 0)
  });
  const ctxA = makeWxContext("syn_openid_t13_user_a");
  const ctxB = makeWxContext("syn_openid_t13_user_b");

  // 1. 用户 A 与用户 B 各自开户并写入训练记录
  const openA = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t13_open_a",
      data: { consented: true, consentVersion: "2026-12-v1", offsetMin: 480 }
    },
    ctxA
  );
  const openB = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t13_open_b",
      data: { consented: true, consentVersion: "2026-12-v1", offsetMin: 480 }
    },
    ctxB
  );
  assert.equal(openA.ok, true);
  assert.equal(openB.ok, true);

  for (let i = 1; i <= 2; i += 1) {
    const rA = await env.callApi(
      {
        v: 1,
        action: "session.create",
        requestId: `req_t13_a_s_${i}`,
        dataEpoch: openA.data.dataEpoch,
        data: {
          sessionId: `ses_t13_a_${i}`,
          planId: "plan_beginner",
          planVersion: 1,
          endedAtMs: Date.UTC(2026, 11, 29, 2, i * 10, 0),
          offsetMin: 480,
          completedReps: 10,
          durationSec: 120,
          finished: true
        }
      },
      ctxA
    );
    assert.equal(rA.ok, true);
  }

  const rB = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t13_b_s_1",
      dataEpoch: openB.data.dataEpoch,
      data: {
        sessionId: "ses_t13_b_1",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 3, 0, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 80,
        finished: true
      }
    },
    ctxB
  );
  assert.equal(rB.ok, true);

  // 在用户 A 删除前，拍下备份快照（仅保留用户 A 的 5 类文档用于模拟备份回滚复活）
  const backupSnapshotA = {
    identities: env.db.allDocs("identities").filter((d) => d.userId === openA.data.accountId),
    accounts: env.db.allDocs("accounts").filter((d) => d.userId === openA.data.accountId),
    preferences: env.db.allDocs("preferences").filter((d) => d.userId === openA.data.accountId),
    sessions: env.db.allDocs("sessions").filter((d) => d.userId === openA.data.accountId),
    daily_stats: env.db.allDocs("daily_stats").filter((d) => d.userId === openA.data.accountId)
  };
  assert.equal(backupSnapshotA.identities.length, 1);
  assert.equal(backupSnapshotA.accounts.length, 1);
  assert.equal(backupSnapshotA.preferences.length, 1);
  assert.equal(backupSnapshotA.sessions.length, 2);
  assert.equal(backupSnapshotA.daily_stats.length, 1);

  // 2. 用户 A 发起删除并完成后台清理，同时导出有效删除清单 manifest
  const delA = await env.callApi(
    {
      v: 1,
      action: "account.delete",
      requestId: "req_t13_del_a",
      dataEpoch: openA.data.dataEpoch,
      data: { confirmed: true, operationId: "op_t13_del_a" }
    },
    ctxA
  );
  assert.equal(delA.ok, true);

  const cleanupRes = await env.runCleanup({}, { triggerSource: "timer" });
  assert.equal(cleanupRes.ok, true);
  assert.equal(cleanupRes.processed[0].state, "completed");

  const deletionManifest = env.db.allDocs("deletion_jobs");
  assert.equal(deletionManifest.length, 1);

  // 3. 模拟隔离环境备份回滚：清掉 deletion_jobs 并将用户 A 删除前的快照写回，制造“已删除数据复活”
  await env.db.deleteDoc("deletion_jobs", deletionManifest[0]._id);
  for (const [col, docs] of Object.entries(backupSnapshotA)) {
    for (const doc of docs) {
      await env.db.setDoc(col, doc._id, doc);
    }
  }
  assert.equal(env.db.count("identities"), 2, "模拟备份回滚后用户 A 的身份记录已复活");
  assert.equal(env.db.count("sessions"), 3, "模拟备份回滚后用户 A 的明细记录已复活");

  // 严禁客户端直调、wx_http 或 timer 触发 replayDeletionManifest
  for (const forbiddenCtx of [
    { OPENID: "syn_openid_t13_user_a", SOURCE: "wx_client" },
    { SOURCE: "wx_http", triggerSource: "internal_admin" },
    { triggerSource: "timer" },
    { SOURCE: "wx_timer" }
  ]) {
    await assert.rejects(
      () => replayDeletionManifest({ db: env.db, manifest: deletionManifest }, forbiddenCtx),
      (err) => err && err.code === "FORBIDDEN"
    );
    await assert.rejects(
      () =>
        env.runCleanup(
          {
            operation: "replayDeletionManifest",
            manifest: deletionManifest
          },
          forbiddenCtx
        ),
      (err) => err && err.code === "FORBIDDEN"
    );
  }

  // 4. 在开放查询前先执行 replayDeletionManifest 重放有效删除清单，并验证 preferences/accounts 直接按确定性 ID 删除
  const queriedCollections = [];
  const deleteByFilterCollections = [];
  const directDeleteCalls = [];
  const origQuery = env.db.query.bind(env.db);
  const origDeleteByFilter = env.db.deleteByFilter.bind(env.db);
  const origDeleteDoc = env.db.deleteDoc.bind(env.db);
  const proxyDb = new Proxy(env.db, {
    get(target, prop) {
      if (prop === "query") {
        return (col, opts) => {
          queriedCollections.push(col);
          return origQuery(col, opts);
        };
      }
      if (prop === "deleteByFilter") {
        return (col, where, limit) => {
          deleteByFilterCollections.push(col);
          return origDeleteByFilter(col, where, limit);
        };
      }
      if (prop === "deleteDoc") {
        return (col, id) => {
          directDeleteCalls.push({ col, id });
          return origDeleteDoc(col, id);
        };
      }
      return target[prop];
    }
  });

  const replayRes = await replayDeletionManifest(
    {
      db: proxyDb,
      manifest: deletionManifest,
      nowFn: env.getNow
    },
    { triggerSource: "internal_admin" }
  );
  assert.equal(replayRes.ok, true);
  assert.equal(replayRes.operation, "replayDeletionManifest");
  assert.equal(replayRes.replayedCount, 1);
  assert.equal(replayRes.results[0].state, "completed");
  assert.equal(replayRes.results[0].removed.sessions, 2);
  assert.equal(replayRes.results[0].removed.dailyStats, 1);
  assert.equal(replayRes.results[0].removed.preferences, 1);
  assert.equal(replayRes.results[0].removed.identities, 1);
  assert.equal(replayRes.results[0].removed.accounts, 1);

  assert.ok(!queriedCollections.includes("preferences"), "preferences 应使用直接删除与批量过滤兜底而不先查询");
  assert.ok(!queriedCollections.includes("accounts"), "accounts 应使用直接删除与批量过滤兜底而不先查询");
  assert.ok(deleteByFilterCollections.includes("preferences"), "preferences 应保留按所有权字段兜底批量清理");
  assert.ok(deleteByFilterCollections.includes("accounts"), "accounts 应保留按所有权字段兜底批量清理");
  assert.deepEqual(directDeleteCalls, [
    { col: "preferences", id: `pref:${openA.data.accountId}:${openA.data.dataEpoch}` },
    { col: "accounts", id: `acc:${openA.data.accountId}` }
  ]);

  // 幂等二次重放：已清除的 preferences/accounts 返回 removed 0
  const replayAgain = await env.runCleanup(
    {
      operation: "replayDeletionManifest",
      manifest: deletionManifest
    },
    { triggerSource: "internal_admin" }
  );
  assert.equal(replayAgain.ok, true);
  assert.equal(replayAgain.results[0].removed.preferences, 0);
  assert.equal(replayAgain.results[0].removed.accounts, 0);

  // 非规范 ID 的恢复/历史 preferences 与 accounts 文档也应被兜底彻底清理，不得残留
  await env.db.setDoc("preferences", `legacy_pref_noncanonical_${openA.data.accountId}`, {
    userId: openA.data.accountId,
    dataEpoch: openA.data.dataEpoch,
    dailyGoalGroups: 3
  });
  await env.db.setDoc("accounts", `legacy_acc_noncanonical_${openA.data.accountId}`, {
    userId: openA.data.accountId,
    dataEpoch: openA.data.dataEpoch,
    status: "active"
  });
  const replayNonCanonical = await env.runCleanup(
    {
      operation: "replayDeletionManifest",
      manifest: deletionManifest
    },
    { triggerSource: "internal_admin" }
  );
  assert.equal(replayNonCanonical.ok, true);
  assert.equal(replayNonCanonical.results[0].removed.preferences, 1);
  assert.equal(replayNonCanonical.results[0].removed.accounts, 1);

  // 5. 核对用户 A 已彻底清除（含 identities 零残留），且用户 B 数据 100% 完好
  for (const col of ["identities", "accounts", "preferences", "sessions", "daily_stats"]) {
    const leftoverA = env.db.allDocs(col).filter((d) => d.userId === openA.data.accountId);
    assert.equal(leftoverA.length, 0, `集合 ${col} 不得残留已删除用户 A 的数据`);
  }

  const resumeA = await env.callApi(
    {
      v: 1,
      action: "account.resume",
      requestId: "req_t13_resume_a_after",
      data: { offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(resumeA.ok, false);
  assert.equal(resumeA.error.code, "CONSENT_REQUIRED");

  const resumeB = await env.callApi(
    {
      v: 1,
      action: "account.resume",
      requestId: "req_t13_resume_b_after",
      data: { offsetMin: 480 }
    },
    ctxB
  );
  assert.equal(resumeB.ok, true);
  assert.equal(resumeB.data.accountId, openB.data.accountId);
  assert.equal(resumeB.data.summary.today.completedCount, 1);

  const dayB = await env.callApi(
    {
      v: 1,
      action: "history.day",
      requestId: "req_t13_day_b_after",
      dataEpoch: openB.data.dataEpoch,
      data: { dayKey: "2026-12-29", limit: 30 }
    },
    ctxB
  );
  assert.equal(dayB.ok, true);
  assert.equal(dayB.data.items.length, 1);
  assert.equal(dayB.data.items[0].sessionId, "ses_t13_b_1");
});
