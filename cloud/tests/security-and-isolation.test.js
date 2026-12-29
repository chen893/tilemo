"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const { createTestEnv, makeWxContext, OTHER_APP_ID } = require("./helpers");
const { MemoryDb } = require("../functions/tilemoApi/src/repository/memory-db");

test("T09：伪造身份/越权字段、非白名单 AppID、缺失身份、HTTP 来源全部拒绝", async () => {
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 4, 0, 0) });
  const ctxA = makeWxContext("oid_syn_t09_a");

  // 1. 缺失可信上下文
  const noAuth = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t09_noauth",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    {}
  );
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.error.code, "AUTH_REQUIRED");

  // 2. 非白名单 AppID 拒绝
  const badApp = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t09_badapp",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    makeWxContext("oid_syn_t09_a", OTHER_APP_ID)
  );
  assert.equal(badApp.ok, false);
  assert.equal(badApp.error.code, "FORBIDDEN");

  // 3. 公网 HTTP 来源拒绝
  const httpSource = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t09_http",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    { APPID: env.config.allowedAppIds[0], OPENID: "oid_syn_t09_a", SOURCE: "wx_http" }
  );
  assert.equal(httpSource.ok, false);
  assert.equal(httpSource.error.code, "FORBIDDEN");

  // 先正常开户 A
  const openA = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t09_open_a",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(openA.ok, true);

  // 4. 客户端在请求体中伪造 userId / openId / goalGroups / stats 全部拒绝
  const forgedUser = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t09_forged_uid",
      dataEpoch: openA.data.dataEpoch,
      data: {
        userId: "usr_forged_other",
        sessionId: "ses_t09_forged",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 0, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 40,
        finished: true
      }
    },
    ctxA
  );
  assert.equal(forgedUser.ok, false);
  assert.equal(forgedUser.error.code, "INVALID_INPUT");

  const forgedOpenId = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t09_forged_oid",
      data: {
        openId: "oid_syn_victim",
        consentVersion: "2026-12-v1",
        consented: true,
        offsetMin: 480
      }
    },
    ctxA
  );
  assert.equal(forgedOpenId.ok, false);
  assert.equal(forgedOpenId.error.code, "INVALID_INPUT");

  const forgedGoal = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t09_forged_goal",
      dataEpoch: openA.data.dataEpoch,
      data: {
        goalGroups: 1,
        sessionId: "ses_t09_forged_goal",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 0, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 40,
        finished: true
      }
    },
    ctxA
  );
  assert.equal(forgedGoal.ok, false);
  assert.equal(forgedGoal.error.code, "INVALID_INPUT");
});

test("T09：跨账号重放分页游标、导出游标与删除回执凭证全部拒绝；清理函数禁止客户端直调", async () => {
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 4, 0, 0) });
  const ctxA = makeWxContext("oid_syn_t09_iso_a");
  const ctxB = makeWxContext("oid_syn_t09_iso_b");

  const openA = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_iso_open_a",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctxA
  );
  const openB = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_iso_open_b",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctxB
  );

  // A 写入 2 条记录
  for (let i = 1; i <= 2; i += 1) {
    await env.callApi(
      {
        v: 1,
        action: "session.create",
        requestId: `req_iso_a_s${i}`,
        dataEpoch: openA.data.dataEpoch,
        data: {
          sessionId: `ses_iso_a_${i}`,
          planId: "plan_quick",
          planVersion: 1,
          endedAtMs: Date.UTC(2026, 11, 29, 1, i * 10, 0),
          offsetMin: 480,
          completedReps: 8,
          durationSec: 40,
          finished: true
        }
      },
      ctxA
    );
  }

  // B 查询当月汇总看不到 A 的任何记录
  const monthB = await env.callApi(
    {
      v: 1,
      action: "history.month",
      requestId: "req_iso_b_month",
      dataEpoch: openB.data.dataEpoch,
      data: { month: "2026-12" }
    },
    ctxB
  );
  assert.equal(monthB.ok, true);
  assert.equal(monthB.data.days.length, 0);

  // 获取 A 的 history.day 游标与 data.export 游标
  const dayPageA = await env.callApi(
    {
      v: 1,
      action: "history.day",
      requestId: "req_iso_a_day",
      dataEpoch: openA.data.dataEpoch,
      data: { dayKey: "2026-12-29", limit: 1 }
    },
    ctxA
  );
  assert.equal(dayPageA.ok, true);
  assert.ok(dayPageA.data.nextCursor);

  const exportPageA = await env.callApi(
    {
      v: 1,
      action: "data.export",
      requestId: "req_iso_a_exp",
      dataEpoch: openA.data.dataEpoch,
      data: { limit: 1 }
    },
    ctxA
  );
  assert.equal(exportPageA.ok, true);
  assert.ok(exportPageA.data.nextCursor);

  // B 重放 A 的 history.day 游标 -> FORBIDDEN
  const replayDayB = await env.callApi(
    {
      v: 1,
      action: "history.day",
      requestId: "req_iso_b_replay_day",
      dataEpoch: openB.data.dataEpoch,
      data: { dayKey: "2026-12-29", cursor: dayPageA.data.nextCursor, limit: 1 }
    },
    ctxB
  );
  assert.equal(replayDayB.ok, false);
  assert.equal(replayDayB.error.code, "FORBIDDEN");

  // B 重放 A 的 data.export 游标 -> FORBIDDEN
  const replayExpB = await env.callApi(
    {
      v: 1,
      action: "data.export",
      requestId: "req_iso_b_replay_exp",
      dataEpoch: openB.data.dataEpoch,
      data: { cursor: exportPageA.data.nextCursor, limit: 1 }
    },
    ctxB
  );
  assert.equal(replayExpB.ok, false);
  assert.equal(replayExpB.error.code, "FORBIDDEN");

  // A 发起删除拿到回执凭证，B 尝试用 A 的 jobId + receiptToken 查询 -> FORBIDDEN
  const delA = await env.callApi(
    {
      v: 1,
      action: "account.delete",
      requestId: "req_iso_a_del",
      dataEpoch: openA.data.dataEpoch,
      data: { confirmed: true, operationId: "op_iso_a_del" }
    },
    ctxA
  );
  assert.equal(delA.ok, true);

  const replayDelStatusB = await env.callApi(
    {
      v: 1,
      action: "deletion.status",
      requestId: "req_iso_b_replay_del",
      data: { jobId: delA.data.jobId, receiptToken: delA.data.receiptToken }
    },
    ctxB
  );
  assert.equal(replayDelStatusB.ok, false);
  assert.equal(replayDelStatusB.error.code, "FORBIDDEN");

  // 小程序客户端尝试直接调用 tilemoCleanup -> 拒绝
  await assert.rejects(
    () => env.runCleanup({}, { OPENID: "oid_syn_t09_iso_b", triggerSource: "timer" }),
    (err) => err.code === "FORBIDDEN"
  );

  // 验证日志脱敏：所有日志条目不得泄露 openId、userId、sessionId 或完整请求体
  const logText = JSON.stringify(env.logs);
  assert.equal(logText.includes("oid_syn_t09"), false);
  assert.equal(logText.includes(openA.data.accountId), false);
  assert.equal(logText.includes("ses_iso_a_1"), false);
  for (const entry of env.logs) {
    assert.deepEqual(Object.keys(entry).sort(), ["action", "durationMs", "errorCode", "ok", "requestId"]);
  }
});

function createMockCloudSdk(memoryDb, getWxContextFn) {
  const makeCollection = (name) => ({
    doc(id) {
      return {
        async get() {
          const data = await memoryDb.getDoc(name, id);
          if (!data) {
            throw new Error(`document ${id} does not exist`);
          }
          return { data };
        },
        async set({ data }) {
          await memoryDb.setDoc(name, id, data);
          return { stats: { updated: 1 } };
        },
        async remove() {
          const existed = await memoryDb.deleteDoc(name, id);
          return { stats: { removed: existed ? 1 : 0 } };
        }
      };
    },
    where(filter) {
      const opts = { where: filter, orderBy: [], skip: 0, limit: 0 };
      const builder = {
        orderBy(field, dir) {
          opts.orderBy.push([field, dir]);
          return builder;
        },
        skip(n) {
          opts.skip = n;
          return builder;
        },
        limit(n) {
          opts.limit = n;
          return builder;
        },
        async get() {
          const docs = await memoryDb.query(name, opts);
          return { data: docs };
        },
        async remove() {
          const removed = await memoryDb.deleteByFilter(
            name,
            opts.where,
            opts.limit > 0 ? opts.limit : undefined
          );
          return { stats: { removed } };
        }
      };
      return builder;
    }
  });

  const db = {
    command: {
      in: (vals) => ({ $in: vals }),
      lte: (val) => ({ $lte: val }),
      and: (parts) => Object.assign({}, ...parts)
    },
    collection: makeCollection,
    async startTransaction() {
      return {
        collection: makeCollection,
        async commit() {},
        async rollback() {}
      };
    }
  };

  return {
    DYNAMIC_CURRENT_ENV: "syn_test_env",
    init() {},
    getWXContext: () => getWxContextFn(),
    database: () => db
  };
}

async function withMockedCleanupEntry(memoryDb, getWxContextFn, fn) {
  const cleanupIndexPath = path.resolve(__dirname, "../functions/tilemoCleanup/index.js");
  const mockSdk = createMockCloudSdk(memoryDb, getWxContextFn);
  const originalLoad = Module._load;
  delete require.cache[cleanupIndexPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "wx-server-sdk") {
      return mockSdk;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const cleanupEntry = require(cleanupIndexPath);
    return await fn(cleanupEntry);
  } finally {
    Module._load = originalLoad;
    delete require.cache[cleanupIndexPath];
  }
}

test("T09：tilemoCleanup exports.main 拒绝伪造 Timer/TriggerName、wx_http/空/未知来源与短密钥，且禁止 timer 执行管理操作", async () => {
  const db = new MemoryDb();
  const userId = "inert-test-user-0000";
  const dataEpoch = "inert-test-epoch-0000";

  // 预置 5 个核心集合的合成测试数据
  await db.setDoc("identities", "id:wx_mini:inert:0000", { userId, provider: "wx_mini", subject: "inert_oid" });
  await db.setDoc("accounts", `acc:${userId}`, { userId, dataEpoch, status: "active", revision: 1 });
  await db.setDoc("preferences", `pref:${userId}:${dataEpoch}`, { userId, dataEpoch, dailyGoalGroups: 3, version: 1 });
  await db.setDoc("sessions", `ses:${userId}:${dataEpoch}:s1`, {
    userId,
    dataEpoch,
    sessionId: "s1",
    dayKey: "2026-12-29",
    finished: true
  });
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-12-29`, {
    userId,
    dataEpoch,
    dayKey: "2026-12-29",
    goalGroups: 3,
    completedCount: 1,
    partialCount: 0,
    revision: 1
  });

  let currentWxContext = { APPID: "", OPENID: "", SOURCE: "wx_http" };
  const prevAdminSecret = process.env.TILEMO_CLEANUP_ADMIN_SECRET;
  const validAdminSecret = "syn_test_cleanup_admin_secret_32bytes_min";

  const assertAllFiveCollectionsIntact = () => {
    assert.equal(db.count("identities"), 1);
    assert.equal(db.count("accounts"), 1);
    assert.equal(db.count("preferences"), 1);
    assert.equal(db.count("sessions"), 1);
    assert.equal(db.count("daily_stats"), 1);
  };

  try {
    await withMockedCleanupEntry(db, () => currentWxContext, async (cleanupEntry) => {
      const replayPayload = {
        Type: "Timer",
        operation: "replayDeletionManifest",
        manifest: [{ userId, dataEpoch }]
      };

      // 1. 复现校验：SOURCE=wx_http + Type="Timer" 必须返回 FORBIDDEN 且 5 个集合零改动
      delete process.env.TILEMO_CLEANUP_ADMIN_SECRET;
      currentWxContext = { APPID: "", OPENID: "", SOURCE: "wx_http" };
      await assert.rejects(
        () => cleanupEntry.main(replayPayload),
        (err) => err && err.code === "FORBIDDEN"
      );
      assertAllFiveCollectionsIntact();

      // 2. wx_http_custom 与空 SOURCE 携带 TriggerName 同样拒绝
      currentWxContext = { APPID: "", OPENID: "", SOURCE: "wx_http_gateway" };
      await assert.rejects(
        () => cleanupEntry.main({ TriggerName: "cleanupTimer", operation: "replayDeletionManifest", manifest: [{ userId, dataEpoch }] }),
        (err) => err && err.code === "FORBIDDEN"
      );
      assertAllFiveCollectionsIntact();

      currentWxContext = { APPID: "", OPENID: "", SOURCE: "" };
      await assert.rejects(
        () => cleanupEntry.main({ Type: "Timer", TriggerName: "cleanupTimer" }),
        (err) => err && err.code === "FORBIDDEN"
      );
      await assert.rejects(
        () => cleanupEntry.main({ TriggerName: "cleanupTimer", operation: "rebuildDailyStats", userId, dataEpoch }),
        (err) => err && err.code === "FORBIDDEN"
      );
      assertAllFiveCollectionsIntact();

      // 3. 未知平台 SOURCE 拒绝
      currentWxContext = { APPID: "", OPENID: "", SOURCE: "wx_unknown_entry" };
      await assert.rejects(
        () => cleanupEntry.main({ Type: "Timer" }),
        (err) => err && err.code === "FORBIDDEN"
      );

      // 4. 缺失或过短的管理员密钥必须 fail closed（不得回退为 timer）
      process.env.TILEMO_CLEANUP_ADMIN_SECRET = "too_short_secret";
      currentWxContext = { APPID: "", OPENID: "", SOURCE: "" };
      await assert.rejects(
        () =>
          cleanupEntry.main({
            Type: "Timer",
            adminSecret: "too_short_secret",
            operation: "replayDeletionManifest",
            manifest: [{ userId, dataEpoch }]
          }),
        (err) => err && err.code === "FORBIDDEN"
      );
      assertAllFiveCollectionsIntact();

      // 5. 即使配置了有效管理员密钥，wx_http / wx_client / 携带 OPENID / 未知非空 SOURCE 仍全部拒绝
      process.env.TILEMO_CLEANUP_ADMIN_SECRET = validAdminSecret;
      for (const blockedCtx of [
        { APPID: "", OPENID: "", SOURCE: "wx_http" },
        { APPID: "", OPENID: "", SOURCE: "wx_client" },
        { APPID: "wx_app", OPENID: "oid_client_1", SOURCE: "" },
        { APPID: "", OPENID: "", SOURCE: "wx_unknown_entry" }
      ]) {
        currentWxContext = blockedCtx;
        await assert.rejects(
          () =>
            cleanupEntry.main({
              adminSecret: validAdminSecret,
              operation: "replayDeletionManifest",
              manifest: [{ userId, dataEpoch }]
            }),
          (err) => err && err.code === "FORBIDDEN"
        );
      }
      assertAllFiveCollectionsIntact();

      // 6. 合法 CloudBase 定时触发上下文（SOURCE="wx_timer"）可执行常规队列清理，但严禁执行管理操作
      currentWxContext = { APPID: "", OPENID: "", SOURCE: "wx_timer" };
      const timerRun = await cleanupEntry.main({ Type: "Timer", TriggerName: "cleanupTimer" });
      assert.equal(timerRun.ok, true);
      assert.equal(timerRun.processedCount, 0);
      assertAllFiveCollectionsIntact();

      await assert.rejects(
        () => cleanupEntry.main({ operation: "replayDeletionManifest", manifest: [{ userId, dataEpoch }] }),
        (err) => err && err.code === "FORBIDDEN"
      );
      await assert.rejects(
        () => cleanupEntry.main({ operation: "rebuildDailyStats", userId, dataEpoch }),
        (err) => err && err.code === "FORBIDDEN"
      );
      assertAllFiveCollectionsIntact();

      // 7. 授权 internal_admin（有效 32+ 字节密钥，非 HTTP/非客户端来源）可执行 rebuildDailyStats 与 replayDeletionManifest
      currentWxContext = { APPID: "", OPENID: "", SOURCE: "" };
      const rebuildRes = await cleanupEntry.main({
        adminSecret: validAdminSecret,
        operation: "rebuildDailyStats",
        userId,
        dataEpoch
      });
      assert.equal(rebuildRes.ok, true);
      assert.equal(rebuildRes.operation, "rebuildDailyStats");

      const replayRes = await cleanupEntry.main({
        adminSecret: validAdminSecret,
        operation: "replayDeletionManifest",
        manifest: [{ userId, dataEpoch }]
      });
      assert.equal(replayRes.ok, true);
      assert.equal(replayRes.operation, "replayDeletionManifest");
      assert.equal(replayRes.replayedCount, 1);
      assert.equal(db.count("identities"), 0);
      assert.equal(db.count("accounts"), 0);
      assert.equal(db.count("preferences"), 0);
      assert.equal(db.count("sessions"), 0);
      assert.equal(db.count("daily_stats"), 0);
    });
  } finally {
    if (prevAdminSecret === undefined) delete process.env.TILEMO_CLEANUP_ADMIN_SECRET;
    else process.env.TILEMO_CLEANUP_ADMIN_SECRET = prevAdminSecret;
  }
});

test("T09：常规清理队列拒绝 wx_http 伪造 Type/TriggerName，不处理待删任务与过期回执", async () => {
  const db = new MemoryDb();
  const userId = "inert-queue-user-0001";
  const dataEpoch = "inert-queue-epoch-0001";
  const pendingJobId = `deljob:${userId}:${dataEpoch}`;
  const expiredReceiptId = "deljob:expired-user-0002:epoch-0002";

  // 预置待处理 deletion_jobs 与关联业务数据，以及一条已过期的已完成回执
  await db.setDoc("identities", "id:wx_mini:inert:0001", { userId, provider: "wx_mini", subject: "inert_oid_1" });
  await db.setDoc("accounts", `acc:${userId}`, { userId, dataEpoch, status: "deleting", revision: 1 });
  await db.setDoc("preferences", `pref:${userId}:${dataEpoch}`, { userId, dataEpoch, dailyGoalGroups: 3, version: 1 });
  await db.setDoc("sessions", `ses:${userId}:${dataEpoch}:s1`, {
    userId,
    dataEpoch,
    sessionId: "s1",
    dayKey: "2026-12-29",
    finished: true
  });
  await db.setDoc("daily_stats", `day:${userId}:${dataEpoch}:2026-12-29`, {
    userId,
    dataEpoch,
    dayKey: "2026-12-29",
    goalGroups: 3,
    completedCount: 1,
    partialCount: 0,
    revision: 1
  });
  await db.setDoc("deletion_jobs", pendingJobId, {
    jobId: "job_pending_0001",
    userId,
    dataEpoch,
    state: "pending",
    requestedAt: 1000,
    updatedAt: 1000,
    expiresAt: Date.now() + 604800000
  });
  await db.setDoc("deletion_jobs", expiredReceiptId, {
    jobId: "job_expired_0002",
    userId: "expired-user-0002",
    dataEpoch: "epoch-0002",
    state: "completed",
    requestedAt: 100,
    updatedAt: 200,
    expiresAt: 1000
  });

  let currentWxContext = { APPID: "", OPENID: "", SOURCE: "wx_http" };
  await withMockedCleanupEntry(db, () => currentWxContext, async (cleanupEntry) => {
    // 1. wx_http + 伪造 Type="Timer" 与 TriggerName 调用常规清理队列，必须返回 FORBIDDEN
    for (const spoofedEvent of [
      { Type: "Timer" },
      { TriggerName: "cleanupTimer" },
      { Type: "Timer", TriggerName: "cleanupTimer" }
    ]) {
      await assert.rejects(
        () => cleanupEntry.main(spoofedEvent),
        (err) => err && err.code === "FORBIDDEN"
      );
    }

    // 2. 待删任务、关联业务数据与已过期回执均保持原样，未被处理或清除
    const pendingJobAfterSpoof = await db.getDoc("deletion_jobs", pendingJobId);
    assert.ok(pendingJobAfterSpoof);
    assert.equal(pendingJobAfterSpoof.state, "pending");
    const expiredReceiptAfterSpoof = await db.getDoc("deletion_jobs", expiredReceiptId);
    assert.ok(expiredReceiptAfterSpoof);
    assert.equal(expiredReceiptAfterSpoof.state, "completed");
    assert.equal(db.count("identities"), 1);
    assert.equal(db.count("accounts"), 1);
    assert.equal(db.count("preferences"), 1);
    assert.equal(db.count("sessions"), 1);
    assert.equal(db.count("daily_stats"), 1);

    // 3. 对照验证：合法平台定时器（SOURCE="wx_timer"）可正常处理待删任务并清理过期回执
    currentWxContext = { APPID: "", OPENID: "", SOURCE: "wx_timer" };
    const timerRes = await cleanupEntry.main({ Type: "Timer", TriggerName: "cleanupTimer" });
    assert.equal(timerRes.ok, true);
    assert.equal(timerRes.processedCount, 1);
    assert.equal(timerRes.expiredReceiptsPurged, 1);

    const completedJob = await db.getDoc("deletion_jobs", pendingJobId);
    assert.ok(completedJob);
    assert.equal(completedJob.state, "completed");
    assert.equal(await db.getDoc("deletion_jobs", expiredReceiptId), null);
    assert.equal(db.count("identities"), 0);
    assert.equal(db.count("accounts"), 0);
    assert.equal(db.count("preferences"), 0);
    assert.equal(db.count("sessions"), 0);
    assert.equal(db.count("daily_stats"), 0);
  });
});
