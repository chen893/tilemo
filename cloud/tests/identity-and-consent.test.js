"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTestEnv, makeWxContext } = require("./helpers");

test("T01：未明确同意不得创建账户或写入任何持久化记录", async () => {
  const env = createTestEnv();
  const ctxA = makeWxContext("oid_syn_t01_a");

  // 1. consented = false 必须拒绝
  const resFalse = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t01_01",
      data: {
        consentVersion: "2026-12-v1",
        consented: false,
        offsetMin: 480
      }
    },
    ctxA
  );
  assert.equal(resFalse.ok, false);
  assert.equal(resFalse.error.code, "CONSENT_REQUIRED");

  // 2. 过期同意版本必须拒绝
  const resOldVer = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t01_02",
      data: {
        consentVersion: "2025-01-old",
        consented: true,
        offsetMin: 480
      }
    },
    ctxA
  );
  assert.equal(resOldVer.ok, false);
  assert.equal(resOldVer.error.code, "CONSENT_REQUIRED");

  // 3. account.resume 只查不建，未开户用户返回 CONSENT_REQUIRED
  const resResume = await env.callApi(
    {
      v: 1,
      action: "account.resume",
      requestId: "req_t01_03",
      data: { offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(resResume.ok, false);
  assert.equal(resResume.error.code, "CONSENT_REQUIRED");

  // 4. 数据库必须完全为空
  assert.equal(env.db.count("identities"), 0);
  assert.equal(env.db.count("accounts"), 0);
  assert.equal(env.db.count("preferences"), 0);
  assert.equal(env.db.count("sessions"), 0);
});

test("T02：同一微信并发首次 account.open 仅产生唯一身份绑定与唯一账户", async () => {
  const env = createTestEnv();
  // 开启提交前异步让出，触发真实并发冲突与事务重试路径
  env.db.yieldBeforeCommit = true;
  const ctxA = makeWxContext("oid_syn_t02_concurrent");

  const [r1, r2, r3] = await Promise.all([
    env.callApi(
      {
        v: 1,
        action: "account.open",
        requestId: "req_t02_01",
        data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
      },
      ctxA
    ),
    env.callApi(
      {
        v: 1,
        action: "account.open",
        requestId: "req_t02_02",
        data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
      },
      ctxA
    ),
    env.callApi(
      {
        v: 1,
        action: "account.open",
        requestId: "req_t02_03",
        data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
      },
      ctxA
    )
  ]);

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);

  // 三次并发均返回同一个随机 userId 和同一个 dataEpoch
  assert.equal(r1.data.accountId, r2.data.accountId);
  assert.equal(r2.data.accountId, r3.data.accountId);
  assert.equal(r1.data.dataEpoch, r2.data.dataEpoch);
  assert.equal(r2.data.dataEpoch, r3.data.dataEpoch);

  // 严格只有一个 created=true，其余为复用
  const createdFlags = [r1.data.created, r2.data.created, r3.data.created].filter(Boolean);
  assert.equal(createdFlags.length, 1);

  // 底层集合严格只有 1 条身份映射、1 条账户、1 条默认偏好（3 组 + plan_beginner）
  assert.equal(env.db.count("identities"), 1);
  assert.equal(env.db.count("accounts"), 1);
  assert.equal(env.db.count("preferences"), 1);
  assert.equal(r1.data.preferences.dailyGoalGroups, 3);
  assert.equal(r1.data.preferences.defaultPlanId, "plan_beginner");
  // accountId 必须是服务端随机 ID，绝不等于 openId
  assert.notEqual(r1.data.accountId, "oid_syn_t02_concurrent");
});

test("account.resume 核验已有账户并返回最新偏好、今日进度与累计统计", async () => {
  const env = createTestEnv();
  const ctxA = makeWxContext("oid_syn_resume_a");

  const opened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_resume_open",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(opened.ok, true);

  const resumed = await env.callApi(
    {
      v: 1,
      action: "account.resume",
      requestId: "req_resume_check",
      data: { offsetMin: 480, lastDataEpoch: opened.data.dataEpoch }
    },
    ctxA
  );
  assert.equal(resumed.ok, true);
  assert.equal(resumed.data.accountId, opened.data.accountId);
  assert.equal(resumed.data.dataEpoch, opened.data.dataEpoch);
  assert.equal(resumed.data.epochChanged, false);
  assert.equal(resumed.data.summary.today.completedCount, 0);
  assert.equal(resumed.data.summary.totals.totalDays, 0);
});

test("account.open 首次建户（created=true）不查询 daily_stats 并返回默认摘要；复用已有账户仍查询 daily_stats", async () => {
  const { COLLECTIONS } = require("../functions/tilemoApi/src/constants");
  const { dailyStatDocId } = require("../functions/tilemoApi/src/crypto");
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 2, 0, 0) });
  const ctxA = makeWxContext("oid_syn_open_skip_stats");

  let dailyStatsQueryCount = 0;
  const origQuery = env.db.query.bind(env.db);
  env.db.query = async (collection, options) => {
    if (collection === COLLECTIONS.DAILY_STATS) {
      dailyStatsQueryCount += 1;
    }
    return origQuery(collection, options);
  };

  // 1. 首次建户：created === true，必须 0 次查询 daily_stats
  const opened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_open_new_0_queries",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(opened.ok, true);
  assert.equal(opened.data.created, true);
  assert.equal(dailyStatsQueryCount, 0);
  assert.deepEqual(opened.data.summary, {
    today: {
      dayKey: "2026-12-29",
      goalGroups: 3,
      completedCount: 0,
      partialCount: 0
    },
    streak: {
      current: 0,
      longest: 0
    },
    totals: {
      totalDays: 0,
      completedSessions: 0,
      partialSessions: 0,
      metDays: 0
    }
  });

  // 2. 写入一条 daily_stats 后再次调用 account.open（created === false），必须查询并返回真实统计
  await env.db.setDoc(
    COLLECTIONS.DAILY_STATS,
    dailyStatDocId(opened.data.accountId, opened.data.dataEpoch, "2026-12-29"),
    {
      userId: opened.data.accountId,
      dataEpoch: opened.data.dataEpoch,
      dayKey: "2026-12-29",
      goalGroups: 3,
      completedCount: 3,
      partialCount: 1,
      revision: 1
    }
  );

  const reopened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_open_existing_queries",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(reopened.ok, true);
  assert.equal(reopened.data.created, false);
  assert.equal(dailyStatsQueryCount, 1);
  assert.equal(reopened.data.summary.today.completedCount, 3);
  assert.equal(reopened.data.summary.streak.current, 1);
  assert.equal(reopened.data.summary.totals.metDays, 1);
});

test("account.resume 并发读取 preferences 与 daily_stats，且 preferences 缺失时仍返回 TEMPORARY", async () => {
  const { COLLECTIONS } = require("../functions/tilemoApi/src/constants");
  const { preferenceDocId } = require("../functions/tilemoApi/src/crypto");
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 2, 0, 0) });
  const ctxA = makeWxContext("oid_syn_resume_parallel");

  const opened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_parallel_open",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(opened.ok, true);

  let prefStarted = false;
  let prefResolved = false;
  let dailyStatsStartedBeforePrefResolved = false;

  const origGetDoc = env.db.getDoc.bind(env.db);
  const origQuery = env.db.query.bind(env.db);

  env.db.getDoc = async (collection, id) => {
    if (collection === COLLECTIONS.PREFERENCES) {
      prefStarted = true;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const res = await origGetDoc(collection, id);
      prefResolved = true;
      return res;
    }
    return origGetDoc(collection, id);
  };

  env.db.query = async (collection, options) => {
    if (collection === COLLECTIONS.DAILY_STATS && prefStarted && !prefResolved) {
      dailyStatsStartedBeforePrefResolved = true;
    }
    return origQuery(collection, options);
  };

  const resumed = await env.callApi(
    {
      v: 1,
      action: "account.resume",
      requestId: "req_parallel_resume",
      data: { offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(resumed.ok, true);
  assert.equal(dailyStatsStartedBeforePrefResolved, true);

  // 删除 preferences 后 account.resume 仍返回 TEMPORARY
  await env.db.deleteDoc(
    COLLECTIONS.PREFERENCES,
    preferenceDocId(opened.data.accountId, opened.data.dataEpoch)
  );
  const missingPrefRes = await env.callApi(
    {
      v: 1,
      action: "account.resume",
      requestId: "req_parallel_missing_pref",
      data: { offsetMin: 480 }
    },
    ctxA
  );
  assert.equal(missingPrefRes.ok, false);
  assert.equal(missingPrefRes.error.code, "TEMPORARY");
});
