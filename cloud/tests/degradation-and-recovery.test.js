"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { loadConfig } = require("../functions/tilemoApi/config");
const { MemoryDb } = require("../functions/tilemoApi/src/repository/memory-db");
const { CloudBaseCleanupDb } = require("../functions/tilemoCleanup/index");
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

test("T13：rebuildDailyStats 365 天差异计算与分块提交回归（零 skip、零逐日 tx.getDoc、有界事务操作数）", async () => {
  const userId = "u_rebuild_365";
  const dataEpoch = "ep_365";
  const startMs = Date.UTC(2026, 0, 1);

  const dayKeyAt = (index) => new Date(startMs + index * 86400000).toISOString().slice(0, 10);

  async function seed365Days({ includePrefs = true, includeStats = true } = {}) {
    const db = new MemoryDb();
    await db.setDoc("accounts", `acc:${userId}`, {
      userId,
      dataEpoch,
      status: "active",
      revision: 1000
    });
    if (includePrefs) {
      await db.setDoc("preferences", `pref:${userId}:${dataEpoch}`, {
        userId,
        dataEpoch,
        dailyGoalGroups: 5,
        version: 2
      });
    }
    for (let i = 0; i < 365; i += 1) {
      const dk = dayKeyAt(i);
      const finished = i % 5 !== 0;
      await db.setDoc("sessions", `ses:${userId}:${dataEpoch}:s_${String(i).padStart(3, "0")}`, {
        userId,
        dataEpoch,
        dayKey: dk,
        sessionId: `s_${String(i).padStart(3, "0")}`,
        finished
      });
      if (includeStats) {
        await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:${dk}`, {
          userId,
          dataEpoch,
          dayKey: dk,
          goalGroups: 3,
          completedCount: finished ? 1 : 0,
          partialCount: finished ? 0 : 1,
          revision: 900
        });
      }
    }
    return db;
  }

  function instrumentDb(db) {
    const metrics = {
      queryCount: 0,
      skipQueries: 0,
      queryOrderBys: [],
      inFlightCollections: new Set(),
      sawConcurrentSessionsAndStats: false,
      txCount: 0,
      txGetAccountCount: 0,
      txGetDailyStatsCount: 0,
      txSetCount: 0,
      txDeleteCount: 0,
      opsPerTx: [],
      maxOpsPerTx: 0
    };

    const wrapped = Object.create(db);
    wrapped.query = async (collection, options) => {
      metrics.queryCount += 1;
      if (options && options.skip !== undefined) {
        metrics.skipQueries += 1;
      }
      metrics.queryOrderBys.push(options ? options.orderBy : undefined);
      metrics.inFlightCollections.add(collection);
      if (metrics.inFlightCollections.has("sessions") && metrics.inFlightCollections.has("daily_stats")) {
        metrics.sawConcurrentSessionsAndStats = true;
      }
      await new Promise((resolve) => setImmediate(resolve));
      try {
        return await db.query(collection, options);
      } finally {
        metrics.inFlightCollections.delete(collection);
      }
    };

    wrapped.runTransaction = async (fn) => {
      metrics.txCount += 1;
      let ops = 0;
      return db.runTransaction(async (tx) => {
        const wtx = {
          getDoc: async (collection, id) => {
            ops += 1;
            if (collection === "accounts") metrics.txGetAccountCount += 1;
            if (collection === "daily_stats") metrics.txGetDailyStatsCount += 1;
            return tx.getDoc(collection, id);
          },
          setDoc: async (collection, id, data) => {
            ops += 1;
            metrics.txSetCount += 1;
            return tx.setDoc(collection, id, data);
          },
          deleteDoc: async (collection, id) => {
            ops += 1;
            metrics.txDeleteCount += 1;
            return tx.deleteDoc(collection, id);
          }
        };
        const res = await fn(wtx);
        metrics.opsPerTx.push(ops);
        if (ops > metrics.maxOpsPerTx) metrics.maxOpsPerTx = ops;
        return res;
      });
    };

    return { wrapped, metrics };
  }

  // 场景 1：0 脏日 + 0 孤立日 -> 1 次校验事务、共 1 次事务操作、0 次逐日 tx.getDoc、0 次 skip
  {
    const db = await seed365Days();
    const { wrapped, metrics } = instrumentDb(db);
    const res = await rebuildDailyStats(
      { db: wrapped, userId, dataEpoch },
      { triggerSource: "internal_admin" }
    );
    assert.equal(res.ok, true);
    assert.equal(res.rebuiltCount, 365);
    assert.equal(res.removedOrphanCount, 0);
    assert.equal(res.days.length, 365);
    assert.equal(metrics.skipQueries, 0);
    assert.equal(metrics.sawConcurrentSessionsAndStats, true, "应并发拉取 sessions 与 daily_stats");
    for (const orderBy of metrics.queryOrderBys) {
      assert.deepEqual(orderBy, [["_id", "asc"]]);
    }
    assert.equal(metrics.txCount, 1);
    assert.equal(metrics.txGetAccountCount, 1);
    assert.equal(metrics.txGetDailyStatsCount, 0);
    assert.equal(metrics.txSetCount, 0);
    assert.equal(metrics.txDeleteCount, 0);
    assert.equal(metrics.maxOpsPerTx, 1);
  }

  // 场景 2：5 脏日 + 2 孤立日 -> 1 次事务、共 8 次事务操作（1 读账户 + 5 写 + 2 删），保留合法快照并回退非法 goalGroups
  {
    const db = await seed365Days();
    for (let i = 0; i < 4; i += 1) {
      const dk = dayKeyAt(i);
      await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:${dk}`, {
        userId,
        dataEpoch,
        dayKey: dk,
        goalGroups: 3,
        completedCount: 99,
        partialCount: 0,
        revision: 900
      });
    }
    // 第 5 个脏日具有非法 goalGroups=0，应回退到偏好 dailyGoalGroups=5
    const invalidGoalDk = dayKeyAt(4);
    await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:${invalidGoalDk}`, {
      userId,
      dataEpoch,
      dayKey: invalidGoalDk,
      goalGroups: 0,
      completedCount: 1,
      partialCount: 0,
      revision: 900
    });
    // 2 个孤立日汇总
    await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2025-12-30`, {
      userId,
      dataEpoch,
      dayKey: "2025-12-30",
      goalGroups: 3,
      completedCount: 2,
      partialCount: 0,
      revision: 900
    });
    await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2025-12-31`, {
      userId,
      dataEpoch,
      dayKey: "2025-12-31",
      goalGroups: 3,
      completedCount: 1,
      partialCount: 0,
      revision: 900
    });

    const { wrapped, metrics } = instrumentDb(db);
    const res = await rebuildDailyStats(
      { db: wrapped, userId, dataEpoch },
      { triggerSource: "internal_admin" }
    );
    assert.equal(res.ok, true);
    assert.equal(res.rebuiltCount, 365);
    assert.equal(res.removedOrphanCount, 2);
    assert.equal(metrics.skipQueries, 0);
    assert.equal(metrics.txCount, 1);
    assert.equal(metrics.txGetAccountCount, 1);
    assert.equal(metrics.txGetDailyStatsCount, 0);
    assert.equal(metrics.txSetCount, 5);
    assert.equal(metrics.txDeleteCount, 2);
    assert.equal(metrics.maxOpsPerTx, 8);

    const fixedValidGoal = await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:${dayKeyAt(1)}`);
    assert.equal(fixedValidGoal.goalGroups, 3, "合法历史 goalGroups=3 快照不得被偏好 5 覆盖");
    assert.equal(fixedValidGoal.completedCount, 1);
    const fixedInvalidGoal = await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:${invalidGoalDk}`);
    assert.equal(fixedInvalidGoal.goalGroups, 5, "非法 goalGroups 应回退到偏好 dailyGoalGroups=5");
    assert.equal(await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2025-12-30`), null);
    assert.equal(await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2025-12-31`), null);
  }

  // 场景 3：365 脏日 + 0 孤立日（且缺少 preferences 时回退 DEFAULT_GOAL_GROUPS=3）-> 19 个分块事务，每块 <= 21 次操作
  {
    const db = await seed365Days({ includePrefs: false, includeStats: false });
    const { wrapped, metrics } = instrumentDb(db);
    const res = await rebuildDailyStats(
      { db: wrapped, userId, dataEpoch },
      { triggerSource: "internal_admin" }
    );
    assert.equal(res.ok, true);
    assert.equal(res.rebuiltCount, 365);
    assert.equal(res.removedOrphanCount, 0);
    assert.equal(metrics.skipQueries, 0);
    assert.equal(metrics.txCount, 19);
    assert.equal(metrics.txGetAccountCount, 19);
    assert.equal(metrics.txGetDailyStatsCount, 0);
    assert.equal(metrics.txSetCount, 365);
    assert.equal(metrics.txDeleteCount, 0);
    assert.equal(metrics.maxOpsPerTx, 21);
    for (const ops of metrics.opsPerTx) {
      assert.ok(ops <= 21, `单个分块事务操作数 ${ops} 不应超过 21`);
    }
    assert.equal(db.count("daily_stats"), 365);
    const sampleDay = await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:${dayKeyAt(10)}`);
    assert.equal(sampleDay.goalGroups, 3, "无偏好且无历史汇总时应回退 DEFAULT_GOAL_GROUPS=3");
  }
});

test("T13：rebuildDailyStats 分块事务间隙发生并发写入时抛出 REVISION_CONFLICT 且重跑幂等收敛", async () => {
  const db = new MemoryDb();
  const userId = "u_chunk_conflict";
  const dataEpoch = "ep_chunk";
  const startMs = Date.UTC(2026, 0, 1);
  const dayKeyAt = (index) => new Date(startMs + index * 86400000).toISOString().slice(0, 10);

  await db.setDoc("accounts", `acc:${userId}`, {
    userId,
    dataEpoch,
    status: "active",
    revision: 100
  });
  await db.setDoc("preferences", `pref:${userId}:${dataEpoch}`, {
    userId,
    dataEpoch,
    dailyGoalGroups: 4,
    version: 1
  });

  // 45 个缺失汇总的脏日 -> 按默认 20 分块需要 3 个事务（20 + 20 + 5）
  for (let i = 0; i < 45; i += 1) {
    const dk = dayKeyAt(i);
    await db.setDoc("sessions", `ses:${userId}:${dataEpoch}:s_${String(i).padStart(3, "0")}`, {
      userId,
      dataEpoch,
      dayKey: dk,
      sessionId: `s_${String(i).padStart(3, "0")}`,
      finished: true
    });
  }

  // 在第 1 块提交后、第 2 块执行前，模拟并发新写入推进 revision=101 并写入第 25 天的新计数
  const concurrentDk = dayKeyAt(25);
  let txCallIndex = 0;
  const conflictDb = Object.create(db);
  conflictDb.runTransaction = async (fn) => {
    txCallIndex += 1;
    if (txCallIndex === 2) {
      await db.setDoc("accounts", `acc:${userId}`, {
        userId,
        dataEpoch,
        status: "active",
        revision: 101
      });
      await db.setDoc("sessions", `ses:${userId}:${dataEpoch}:s_concurrent_extra`, {
        userId,
        dataEpoch,
        dayKey: concurrentDk,
        sessionId: "s_concurrent_extra",
        finished: true
      });
      await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:${concurrentDk}`, {
        userId,
        dataEpoch,
        dayKey: concurrentDk,
        goalGroups: 4,
        completedCount: 2,
        partialCount: 0,
        revision: 101
      });
    }
    return db.runTransaction(fn);
  };

  await assert.rejects(
    () => rebuildDailyStats({ db: conflictDb, userId, dataEpoch }, { triggerSource: "internal_admin" }),
    (err) => err && err.code === "REVISION_CONFLICT"
  );

  // 第 25 天并发新写入未被旧分块覆盖
  const afterConflictDay = await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:${concurrentDk}`);
  assert.equal(afterConflictDay.completedCount, 2);
  assert.equal(afterConflictDay.revision, 101);

  // 重新执行 rebuildDailyStats：跳过已干净的 20 天与第 25 天，仅补写剩余 24 天（2 个分块事务）
  let retryTxCount = 0;
  let retrySetCount = 0;
  const retryDb = Object.create(db);
  retryDb.runTransaction = async (fn) => {
    retryTxCount += 1;
    return db.runTransaction(async (tx) => {
      const wtx = {
        getDoc: (col, id) => tx.getDoc(col, id),
        setDoc: (col, id, data) => {
          retrySetCount += 1;
          return tx.setDoc(col, id, data);
        },
        deleteDoc: (col, id) => tx.deleteDoc(col, id)
      };
      return fn(wtx);
    });
  };

  const retryRes = await rebuildDailyStats(
    { db: retryDb, userId, dataEpoch },
    { triggerSource: "internal_admin" }
  );
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.checkedRevision, 101);
  assert.equal(retryRes.rebuiltCount, 45);
  assert.equal(retrySetCount, 24, "应跳过已提交的 20 天与已一致的并发写入日，仅写剩余 24 天");
  assert.equal(retryTxCount, 2);
  assert.equal(db.count("daily_stats"), 45);
  const finalConcurrentDay = await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:${concurrentDk}`);
  assert.equal(finalConcurrentDay.completedCount, 2);
});

test("CloudBaseCleanupDb._buildWhere 正确转换 $gt/$gte/$lt/$lte/$in 及复合条件", () => {
  const mockCommand = {
    gt: (v) => ({ op: "gt", v }),
    gte: (v) => ({ op: "gte", v }),
    lt: (v) => ({ op: "lt", v }),
    lte: (v) => ({ op: "lte", v }),
    in: (v) => ({ op: "in", v }),
    and: (parts) => ({ op: "and", parts })
  };
  const cleanupDb = new CloudBaseCleanupDb({ command: mockCommand });

  const where = cleanupDb._buildWhere({
    userId: "u_1",
    _id: { $gt: "doc_50" },
    state: { $in: ["pending", "running"] },
    expiresAt: { $lte: 2000 },
    range: { $gte: 10, $lt: 20 }
  });

  assert.deepEqual(where, {
    userId: "u_1",
    _id: { op: "gt", v: "doc_50" },
    state: { op: "in", v: ["pending", "running"] },
    expiresAt: { op: "lte", v: 2000 },
    range: {
      op: "and",
      parts: [
        { op: "gte", v: 10 },
        { op: "lt", v: 20 }
      ]
    }
  });
});

test("collections.json 声明与 queryAllByFilter 键集分页对齐的复合 _id 索引", () => {
  const collectionsSchema = require("../schema/collections.json");

  const assertIndex = (collectionName, indexName, expectedKeys) => {
    const indexes = collectionsSchema.collections[collectionName].indexes;
    const found = indexes.find((idx) => idx.name === indexName);
    assert.ok(found, `${collectionName} 必须包含索引 ${indexName}`);
    assert.equal(found.unique, false);
    assert.deepEqual(found.keys, expectedKeys);
  };

  assertIndex("sessions", "idx_sessions_user_epoch_id", [
    { field: "userId", order: "asc" },
    { field: "dataEpoch", order: "asc" },
    { field: "_id", order: "asc" }
  ]);
  assertIndex("sessions", "idx_sessions_user_epoch_dayKey_id", [
    { field: "userId", order: "asc" },
    { field: "dataEpoch", order: "asc" },
    { field: "dayKey", order: "asc" },
    { field: "_id", order: "asc" }
  ]);
  assertIndex("daily_stats", "idx_daily_stats_user_epoch_id", [
    { field: "userId", order: "asc" },
    { field: "dataEpoch", order: "asc" },
    { field: "_id", order: "asc" }
  ]);
  assertIndex("daily_stats", "idx_daily_stats_user_epoch_dayKey_id", [
    { field: "userId", order: "asc" },
    { field: "dataEpoch", order: "asc" },
    { field: "dayKey", order: "asc" },
    { field: "_id", order: "asc" }
  ]);
  assertIndex("deletion_jobs", "idx_deletion_jobs_state_id", [
    { field: "state", order: "asc" },
    { field: "_id", order: "asc" }
  ]);
});

test("T13：rebuildDailyStats 修复异常 revision、非规范 _id 摘要与超界 goalGroups（1..8）", async () => {
  const db = new MemoryDb();
  const userId = "u_rebuild_edge";
  const dataEpoch = "ep_edge";

  await db.setDoc("accounts", `acc:${userId}`, {
    userId,
    dataEpoch,
    status: "active",
    revision: 50
  });
  await db.setDoc("preferences", `pref:${userId}:${dataEpoch}`, {
    userId,
    dataEpoch,
    dailyGoalGroups: 4,
    version: 1
  });

  const activeDays = [
    "2026-06-01", // 合法干净日（goalGroups=1 边界值，revision=40 <= 50）-> 跳过写入
    "2026-06-02", // 合法干净日（goalGroups=8 边界值，revision=50 === 50）-> 跳过写入
    "2026-06-03", // revision 缺失 -> 视为 dirty 并重写为 50
    "2026-06-04", // revision 非合法数值（字符串）-> 视为 dirty 并重写为 50
    "2026-06-05", // revision > expectedRevision（99 > 50）-> 视为 dirty 并重写为 50
    "2026-06-06", // revision 为负数（-1）-> 视为 dirty 并重写为 50
    "2026-06-07", // 仅有非规范 _id 文档（含合法 goalGroups=6）-> 重写规范 _id 并清理非规范文档
    "2026-06-08", // 同时存在规范文档与同日非规范 _id 文档 -> 保留规范文档并清理非规范文档
    "2026-06-09", // goalGroups 超上限（9 > 8）-> 回退至 fallbackGoalGroups=4
    "2026-06-10", // goalGroups 非整数（2.5）-> 回退至 fallbackGoalGroups=4
    "2026-06-11"  // 仅有非规范 _id 文档且 goalGroups 超上限（12）-> 重写规范 _id 并回退至 4，清理非规范文档
  ];

  for (let i = 0; i < activeDays.length; i += 1) {
    const dk = activeDays[i];
    await db.setDoc("sessions", `ses:${userId}:${dataEpoch}:s_${i}`, {
      userId,
      dataEpoch,
      dayKey: dk,
      sessionId: `s_${i}`,
      finished: true
    });
  }

  // 2026-06-01：合法干净（goalGroups=1, revision=40）
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-01`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-01",
    goalGroups: 1,
    completedCount: 1,
    partialCount: 0,
    revision: 40
  });
  // 2026-06-02：合法干净（goalGroups=8, revision=50）
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-02`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-02",
    goalGroups: 8,
    completedCount: 1,
    partialCount: 0,
    revision: 50
  });
  // 2026-06-03：revision 缺失
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-03`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-03",
    goalGroups: 3,
    completedCount: 1,
    partialCount: 0
  });
  // 2026-06-04：revision 为非合法数值（字符串）
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-04`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-04",
    goalGroups: 3,
    completedCount: 1,
    partialCount: 0,
    revision: "45"
  });
  // 2026-06-05：revision > expectedRevision
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-05`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-05",
    goalGroups: 3,
    completedCount: 1,
    partialCount: 0,
    revision: 99
  });
  // 2026-06-06：revision 为负数
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-06`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-06",
    goalGroups: 3,
    completedCount: 1,
    partialCount: 0,
    revision: -1
  });
  // 2026-06-07：仅有非规范 _id 文档（含合法 goalGroups=6）
  await db.setDoc("daily_stats", `legacy_noncanonical_07`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-07",
    goalGroups: 6,
    completedCount: 1,
    partialCount: 0,
    revision: 45
  });
  // 2026-06-08：同时存在规范文档与非规范 _id 文档
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-08`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-08",
    goalGroups: 5,
    completedCount: 1,
    partialCount: 0,
    revision: 45
  });
  await db.setDoc("daily_stats", `legacy_duplicate_08`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-08",
    goalGroups: 7,
    completedCount: 1,
    partialCount: 0,
    revision: 45
  });
  // 2026-06-09：goalGroups > 8
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-09`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-09",
    goalGroups: 9,
    completedCount: 1,
    partialCount: 0,
    revision: 45
  });
  // 2026-06-10：goalGroups 非整数
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-10`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-10",
    goalGroups: 2.5,
    completedCount: 1,
    partialCount: 0,
    revision: 45
  });
  // 2026-06-11：仅有非规范 _id 文档且 goalGroups > 8
  await db.setDoc("daily_stats", `legacy_invalid_goal_11`, {
    userId,
    dataEpoch,
    dayKey: "2026-06-11",
    goalGroups: 12,
    completedCount: 1,
    partialCount: 0,
    revision: 45
  });

  const writtenDocIds = [];
  const deletedDocIds = [];
  const wrappedDb = Object.create(db);
  wrappedDb.runTransaction = async (fn) =>
    db.runTransaction(async (tx) => {
      const wtx = {
        getDoc: (col, id) => tx.getDoc(col, id),
        setDoc: (col, id, data) => {
          writtenDocIds.push(id);
          return tx.setDoc(col, id, data);
        },
        deleteDoc: (col, id) => {
          deletedDocIds.push(id);
          return tx.deleteDoc(col, id);
        }
      };
      return fn(wtx);
    });

  const res = await rebuildDailyStats(
    { db: wrappedDb, userId, dataEpoch },
    { triggerSource: "internal_admin" }
  );

  assert.equal(res.ok, true);
  assert.equal(res.rebuiltCount, activeDays.length);
  assert.equal(res.removedOrphanCount, 3, "3 条非规范 _id 文档应全部纳入孤立清理");

  // 2026-06-01、2026-06-02、2026-06-08 规范文档已干净，不应重写
  assert.deepEqual(writtenDocIds.sort(), [
    `day:${userId}:${dataEpoch}:2026-06-03`,
    `day:${userId}:${dataEpoch}:2026-06-04`,
    `day:${userId}:${dataEpoch}:2026-06-05`,
    `day:${userId}:${dataEpoch}:2026-06-06`,
    `day:${userId}:${dataEpoch}:2026-06-07`,
    `day:${userId}:${dataEpoch}:2026-06-09`,
    `day:${userId}:${dataEpoch}:2026-06-10`,
    `day:${userId}:${dataEpoch}:2026-06-11`
  ]);
  assert.deepEqual(deletedDocIds.sort(), [
    "legacy_duplicate_08",
    "legacy_invalid_goal_11",
    "legacy_noncanonical_07"
  ]);

  // 校验 revision 修复结果
  for (const dk of ["2026-06-03", "2026-06-04", "2026-06-05", "2026-06-06"]) {
    const doc = await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:${dk}`);
    assert.equal(doc.revision, 50, `${dk} 的异常 revision 应被修复为 expectedRevision=50`);
    assert.equal(doc.goalGroups, 3);
  }
  // 校验干净日保留边界 goalGroups=1 和 8 及原 revision
  assert.equal((await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-01`)).goalGroups, 1);
  assert.equal((await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-01`)).revision, 40);
  assert.equal((await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-02`)).goalGroups, 8);
  assert.equal((await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-02`)).revision, 50);

  // 校验非规范 _id 文档已清理且规范文档已生成
  assert.equal(await db.getDoc("daily_stats", "legacy_noncanonical_07"), null);
  const canonical07 = await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-07`);
  assert.ok(canonical07, "2026-06-07 应生成规范 _id 文档供 historyDay 读取");
  assert.equal(canonical07.goalGroups, 6);
  assert.equal(canonical07.revision, 50);

  assert.equal(await db.getDoc("daily_stats", "legacy_duplicate_08"), null);
  const canonical08 = await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-08`);
  assert.equal(canonical08.goalGroups, 5);

  // 校验超界/非法 goalGroups 回退到 fallbackGoalGroups=4
  assert.equal((await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-09`)).goalGroups, 4);
  assert.equal((await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-10`)).goalGroups, 4);
  assert.equal(await db.getDoc("daily_stats", "legacy_invalid_goal_11"), null);
  assert.equal((await db.getDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-06-11`)).goalGroups, 4);
  assert.equal(db.count("daily_stats"), activeDays.length);
});
