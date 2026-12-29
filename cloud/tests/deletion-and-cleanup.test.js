"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTestEnv, makeWxContext } = require("./helpers");

test("T11：account.delete 立即冻结读写，旧代次永久失效，tilemoCleanup 分页可重入清理与失败重试，重开获得新 userId 与新 dataEpoch", async () => {
  const env = createTestEnv({
    initialNowMs: Date.UTC(2026, 11, 29, 4, 0, 0),
    cleanupBatchSize: 2
  });
  const ctxA = makeWxContext("oid_syn_t11_a");

  // 1. 开户并写入 5 条跨 2 天训练记录（大于 cleanupBatchSize=2，验证分页清理）
  const open1 = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t11_open1",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctxA
  );
  const oldUserId = open1.data.accountId;
  const oldEpoch = open1.data.dataEpoch;

  for (let i = 1; i <= 5; i += 1) {
    const dayOffset = i <= 3 ? 28 : 29;
    const res = await env.callApi(
      {
        v: 1,
        action: "session.create",
        requestId: `req_t11_s${i}`,
        dataEpoch: oldEpoch,
        data: {
          sessionId: `ses_t11_0${i}`,
          planId: "plan_quick",
          planVersion: 1,
          endedAtMs: Date.UTC(2026, 11, dayOffset, 2, i * 5, 0),
          offsetMin: 480,
          completedReps: 8,
          durationSec: 40,
          finished: true
        }
      },
      ctxA
    );
    assert.equal(res.ok, true);
  }
  assert.equal(env.db.count("sessions"), 5);
  assert.equal(env.db.count("daily_stats"), 2);

  // 2. 发起删除（幂等重放应返回同一 jobId）
  const del1 = await env.callApi(
    {
      v: 1,
      action: "account.delete",
      requestId: "req_t11_del1",
      dataEpoch: oldEpoch,
      data: { confirmed: true, operationId: "op_t11_del_01" }
    },
    ctxA
  );
  assert.equal(del1.ok, true);
  assert.equal(del1.data.state, "pending");

  const delRepeat = await env.callApi(
    {
      v: 1,
      action: "account.delete",
      requestId: "req_t11_del2",
      dataEpoch: oldEpoch,
      data: { confirmed: true, operationId: "op_t11_del_01" }
    },
    ctxA
  );
  assert.equal(delRepeat.ok, true);
  assert.equal(delRepeat.data.jobId, del1.data.jobId);

  // 3. 删除冻结后：读写与重新开户立即拒绝（ACCOUNT_DELETING）
  const writeWhileDeleting = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t11_write_frozen",
      dataEpoch: oldEpoch,
      data: {
        sessionId: "ses_t11_frozen",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 3, 0, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 40,
        finished: true
      }
    },
    ctxA
  );
  assert.equal(writeWhileDeleting.ok, false);
  assert.equal(writeWhileDeleting.error.code, "ACCOUNT_DELETING");

  const readWhileDeleting = await env.callApi(
    {
      v: 1,
      action: "history.month",
      requestId: "req_t11_read_frozen",
      dataEpoch: oldEpoch,
      data: { month: "2026-12" }
    },
    ctxA
  );
  assert.equal(readWhileDeleting.ok, false);
  assert.equal(readWhileDeleting.error.code, "ACCOUNT_DELETING");

  const reopenWhileDeleting = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t11_reopen_frozen",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(reopenWhileDeleting.ok, false);
  assert.equal(reopenWhileDeleting.error.code, "ACCOUNT_DELETING");

  // 4. 模拟清理中途发生一次瞬时故障 -> 任务转入 retry_needed，再次运行可重入完成
  const origDeleteDoc = env.db.deleteDoc.bind(env.db);
  let failOnce = true;
  env.db.deleteDoc = async (col, id) => {
    if (failOnce && col === "daily_stats") {
      failOnce = false;
      throw new Error("模拟清理中途网络抖动");
    }
    return origDeleteDoc(col, id);
  };

  const cleanupRun1 = await env.runCleanup({}, { triggerSource: "timer" });
  assert.equal(cleanupRun1.ok, true);
  assert.equal(cleanupRun1.processed[0].state, "retry_needed");

  // 恢复后再次触发清理，可重入完成全部清理
  env.db.deleteDoc = origDeleteDoc;
  const cleanupRun2 = await env.runCleanup({}, { triggerSource: "timer" });
  assert.equal(cleanupRun2.ok, true);
  assert.equal(cleanupRun2.processed[0].state, "completed");

  assert.equal(env.db.count("sessions"), 0);
  assert.equal(env.db.count("daily_stats"), 0);
  assert.equal(env.db.count("preferences"), 0);
  assert.equal(env.db.count("identities"), 0);
  assert.equal(env.db.count("accounts"), 0);

  // 5. 清理完成后原用户凭回执仍可查到 completed 状态
  const statusAfterCleanup = await env.callApi(
    {
      v: 1,
      action: "deletion.status",
      requestId: "req_t11_status_done",
      data: { jobId: del1.data.jobId, receiptToken: del1.data.receiptToken }
    },
    ctxA
  );
  assert.equal(statusAfterCleanup.ok, true);
  assert.equal(statusAfterCleanup.data.state, "completed");
  assert.equal(statusAfterCleanup.data.progress.accountDeleted, true);
  assert.equal(statusAfterCleanup.data.progress.identityDeleted, true);

  // 6. 重新开启必须获得全新的 userId 与 dataEpoch，且为空库
  const open2 = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t11_open2",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(open2.ok, true);
  assert.equal(open2.data.created, true);
  assert.notEqual(open2.data.accountId, oldUserId);
  assert.notEqual(open2.data.dataEpoch, oldEpoch);
  assert.equal(open2.data.summary.totals.completedSessions, 0);

  // 7. 另一台离线旧设备携带旧 dataEpoch 重连提交，永久被 STALE_EPOCH 拒绝
  const staleWrite = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t11_stale_old_dev",
      dataEpoch: oldEpoch,
      data: {
        sessionId: "ses_t11_stale_old",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 3, 10, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 40,
        finished: true
      }
    },
    ctxA
  );
  assert.equal(staleWrite.ok, false);
  assert.equal(staleWrite.error.code, "STALE_EPOCH");

  // 8. 超过回执有效期后，tilemoCleanup 自动清除过期回执
  env.advanceNow(env.config.deletionReceiptTtlMs + 1000);
  const cleanupExpire = await env.runCleanup({}, { triggerSource: "timer" });
  assert.equal(cleanupExpire.expiredReceiptsPurged, 1);
  assert.equal(env.db.count("deletion_jobs"), 0);
});

test("tilemoCleanup 批量删除回归：1,000 条 sessions 与 365 条 daily_stats 总数据库往返小于 50 次", async () => {
  const { MemoryDb } = require("../functions/tilemoApi/src/repository/memory-db");
  const { createCleanupRunner } = require("../functions/tilemoCleanup/src/cleanup");

  const db = new MemoryDb();
  const userId = "u_scale_cleanup_001";
  const dataEpoch = "ep_scale_cleanup_001";
  const nowMs = Date.UTC(2026, 11, 29, 4, 0, 0);

  await db.setDoc("identities", "id:wx_mini:app:oid_scale_cleanup", {
    provider: "wx_mini",
    appId: "app",
    subject: "oid_scale_cleanup",
    userId,
    createdAt: nowMs
  });
  await db.setDoc("accounts", `acc:${userId}`, {
    userId,
    dataEpoch,
    status: "deleting",
    consentVersion: "2026-12-v1",
    consentedAt: nowMs,
    revision: 1000,
    createdAt: nowMs
  });
  await db.setDoc("preferences", `pref:${userId}:${dataEpoch}`, {
    userId,
    dataEpoch,
    dailyGoalGroups: 3,
    defaultPlanId: "plan_beginner",
    version: 1,
    updatedAt: nowMs
  });

  const baseMs = Date.UTC(2026, 0, 1, 1, 0, 0);
  const dayKeys = new Set();
  for (let i = 0; i < 1000; i += 1) {
    const dayIdx = i % 365;
    const endedAtMs = baseMs + dayIdx * 86400000 + i * 1000;
    const dayKey = new Date(endedAtMs + 480 * 60000).toISOString().slice(0, 10);
    dayKeys.add(dayKey);
    const sessionId = `ses_scale_${String(i).padStart(4, "0")}`;
    await db.setDoc("sessions", `ses:${userId}:${dataEpoch}:${sessionId}`, {
      userId,
      dataEpoch,
      sessionId,
      planId: "plan_beginner",
      planVersion: 1,
      endedAtMs,
      offsetMin: 480,
      dayKey,
      completedReps: 10,
      durationSec: 60,
      finished: true,
      receivedAt: endedAtMs,
      revision: i + 1
    });
  }
  for (const dayKey of dayKeys) {
    await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:${dayKey}`, {
      userId,
      dataEpoch,
      dayKey,
      goalGroups: 3,
      completedCount: 1,
      partialCount: 0,
      revision: 1000
    });
  }
  await db.setDoc("deletion_jobs", `del:${userId}:${dataEpoch}`, {
    jobId: "job_scale_cleanup_001",
    userId,
    dataEpoch,
    operationId: "op_scale_cleanup_001",
    state: "pending",
    progress: {
      sessionsDeleted: 0,
      dailyStatsDeleted: 0,
      preferencesDeleted: false,
      identityDeleted: false,
      accountDeleted: false
    },
    requestedAt: nowMs,
    updatedAt: nowMs,
    expiresAt: nowMs + 604800000
  });

  const counts = { getDoc: 0, setDoc: 0, deleteDoc: 0, query: 0, deleteByFilter: 0 };
  const deleteDocCollections = [];
  const proxyDb = new Proxy(db, {
    get(target, prop) {
      if (prop in counts && typeof target[prop] === "function") {
        return (...args) => {
          counts[prop] += 1;
          if (prop === "deleteDoc") {
            deleteDocCollections.push(args[0]);
          }
          return target[prop](...args);
        };
      }
      return target[prop];
    }
  });

  const runCleanup = createCleanupRunner({ db: proxyDb, batchSize: 50, nowFn: () => nowMs });
  const res = await runCleanup({}, { triggerSource: "timer" });

  const totalCalls = Object.values(counts).reduce((sum, n) => sum + n, 0);
  assert.equal(res.ok, true);
  assert.equal(res.processedCount, 1);
  assert.equal(res.processed[0].state, "completed");
  assert.equal(res.processed[0].progress.sessionsDeleted, 1000);
  assert.equal(res.processed[0].progress.dailyStatsDeleted, 365);
  assert.equal(res.processed[0].progress.preferencesDeleted, true);
  assert.equal(res.processed[0].progress.identityDeleted, true);
  assert.equal(res.processed[0].progress.accountDeleted, true);

  assert.ok(totalCalls < 50, `总数据库调用应小于 50 次，实际为 ${totalCalls}`);
  assert.equal(counts.deleteDoc, 2);
  assert.deepEqual(deleteDocCollections, ["preferences", "accounts"]);
  assert.ok(counts.deleteByFilter >= 30 && counts.deleteByFilter <= 32);
  assert.equal(counts.query, 1);
  assert.equal(counts.setDoc, 2);

  assert.equal(db.count("sessions"), 0);
  assert.equal(db.count("daily_stats"), 0);
  assert.equal(db.count("preferences"), 0);
  assert.equal(db.count("identities"), 0);
  assert.equal(db.count("accounts"), 0);
});

test("tilemoCleanup 在缺少 deleteByFilter 的自定义适配器上回退到有界并发 deleteDoc 分块删除", async () => {
  const { MemoryDb } = require("../functions/tilemoApi/src/repository/memory-db");
  const { createCleanupRunner } = require("../functions/tilemoCleanup/src/cleanup");

  const backingDb = new MemoryDb();
  const userId = "u_fallback_001";
  const dataEpoch = "ep_fallback_001";
  const nowMs = Date.UTC(2026, 11, 29, 4, 0, 0);

  await backingDb.setDoc("identities", "id:wx_mini:app:oid_fb", { userId });
  await backingDb.setDoc("accounts", `acc:${userId}`, { userId, dataEpoch, status: "deleting" });
  await backingDb.setDoc("preferences", `pref:${userId}:${dataEpoch}`, { userId, dataEpoch });
  for (let i = 0; i < 15; i += 1) {
    await backingDb.setDoc("sessions", `ses:${userId}:${dataEpoch}:s${i}`, { userId, dataEpoch });
  }
  await backingDb.setDoc("deletion_jobs", `del:${userId}:${dataEpoch}`, {
    jobId: "job_fb_001",
    userId,
    dataEpoch,
    operationId: "op_fb_001",
    state: "pending",
    progress: {},
    requestedAt: nowMs,
    updatedAt: nowMs,
    expiresAt: nowMs + 604800000
  });
  for (let i = 0; i < 4; i += 1) {
    await backingDb.setDoc("deletion_jobs", `del:expired:${i}`, {
      jobId: `job_exp_${i}`,
      userId: `u_exp_${i}`,
      dataEpoch: "ep_exp",
      state: "completed",
      requestedAt: nowMs - 20000,
      updatedAt: nowMs - 10000,
      expiresAt: nowMs - 1000
    });
  }

  let inFlight = 0;
  let maxInFlight = 0;
  const fallbackOnlyDb = {
    getDoc: (c, id) => backingDb.getDoc(c, id),
    setDoc: (c, id, data) => backingDb.setDoc(c, id, data),
    query: (c, opts) => backingDb.query(c, opts),
    deleteDoc: async (c, id) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((resolve) => setImmediate(resolve));
      try {
        return await backingDb.deleteDoc(c, id);
      } finally {
        inFlight -= 1;
      }
    }
  };

  const runCleanup = createCleanupRunner({ db: fallbackOnlyDb, batchSize: 20, nowFn: () => nowMs });
  const res = await runCleanup({}, { triggerSource: "timer" });

  assert.equal(res.ok, true);
  assert.equal(res.processed[0].state, "completed");
  assert.equal(res.processed[0].progress.sessionsDeleted, 15);
  assert.equal(res.expiredReceiptsPurged, 4);
  assert.ok(maxInFlight > 1 && maxInFlight <= 10, `并发度应在 (1, 10] 内，实际为 ${maxInFlight}`);
  assert.equal(backingDb.count("sessions"), 0);
  assert.equal(backingDb.count("identities"), 0);
  assert.equal(backingDb.count("accounts"), 0);
  assert.equal(backingDb.count("preferences"), 0);
  assert.equal(backingDb.count("deletion_jobs"), 1);
});

test("CloudBaseCleanupDb.deleteByFilter 与 deleteDoc 返回精确删除数量与存在标记，且 deletion_jobs 定义 (state, requestedAt) 索引", async () => {
  const { CloudBaseCleanupDb } = require("../functions/tilemoCleanup/index");
  const collectionsSchema = require("../schema/collections.json");

  const calls = [];
  const mockDb = {
    command: {
      in: (v) => ({ $in: v }),
      lte: (v) => ({ $lte: v }),
      and: (v) => ({ $and: v })
    },
    collection: (name) => ({
      where: (w) => {
        const rec = { collection: name, where: w, limit: null };
        const chain = {
          limit: (n) => {
            rec.limit = n;
            return chain;
          },
          remove: async () => {
            calls.push(rec);
            return { stats: { removed: 12 } };
          }
        };
        return chain;
      },
      doc: (id) => ({
        remove: async () => {
          if (id === "existing") return { stats: { removed: 1 } };
          if (id === "missing_zero") return { stats: { removed: 0 } };
          if (id === "missing_err") throw new Error("document does not exist");
          return {};
        }
      })
    })
  };

  const adapter = new CloudBaseCleanupDb(mockDb);
  const removed = await adapter.deleteByFilter(
    "deletion_jobs",
    { state: "completed", expiresAt: { $lte: 12345 } },
    50
  );
  assert.equal(removed, 12);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].collection, "deletion_jobs");
  assert.deepEqual(calls[0].where, { state: "completed", expiresAt: { $lte: 12345 } });
  assert.equal(calls[0].limit, 50);

  assert.equal(await adapter.deleteByFilter("sessions", { userId: "u1" }, 0), 0);
  assert.equal(await adapter.deleteDoc("accounts", "existing"), true);
  assert.equal(await adapter.deleteDoc("accounts", "missing_zero"), false);
  assert.equal(await adapter.deleteDoc("accounts", "missing_err"), false);
  assert.equal(await adapter.deleteDoc("accounts", "no_stats"), true);

  const deletionJobIndexes = collectionsSchema.collections.deletion_jobs.indexes;
  const stateRequestedAtIdx = deletionJobIndexes.find(
    (idx) => idx.name === "idx_deletion_jobs_state_requestedAt"
  );
  assert.ok(stateRequestedAtIdx, "deletion_jobs 必须包含 idx_deletion_jobs_state_requestedAt 索引");
  assert.equal(stateRequestedAtIdx.unique, false);
  assert.deepEqual(stateRequestedAtIdx.keys, [
    { field: "state", order: "asc" },
    { field: "requestedAt", order: "asc" }
  ]);
});
