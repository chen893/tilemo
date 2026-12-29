"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTestEnv, makeWxContext } = require("./helpers");
const { COLLECTIONS } = require("../functions/tilemoApi/src/constants");
const { CloudBaseDb } = require("../functions/tilemoApi/src/repository/cloudbase-db");

test("T08：首条训练后改目标当日 goalGroups 保持原值；旧版本 preferences.update 返回 VERSION_CONFLICT", async () => {
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 3, 0, 0) });
  const ctx = makeWxContext("oid_syn_t08");

  const opened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t08_open",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctx
  );
  const { dataEpoch } = opened.data;
  assert.equal(opened.data.preferences.dailyGoalGroups, 3);
  assert.equal(opened.data.preferences.version, 1);

  // 1. 当日首条训练写入，锁定当日 goalGroups = 3
  const ses1 = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t08_s1",
      dataEpoch,
      data: {
        sessionId: "ses_t08_day1_1",
        planId: "plan_beginner",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 0, 0),
        offsetMin: 480,
        completedReps: 10,
        durationSec: 60,
        finished: true
      }
    },
    ctx
  );
  assert.equal(ses1.ok, true);
  assert.equal(ses1.data.day.goalGroups, 3);

  // 2. 设备 A 将目标从 3 改为 5（expectedVersion=1）
  const prefUpd = await env.callApi(
    {
      v: 1,
      action: "preferences.update",
      requestId: "req_t08_pref_ok",
      dataEpoch,
      data: { expectedVersion: 1, dailyGoalGroups: 5, defaultPlanId: "plan_steady" }
    },
    ctx
  );
  assert.equal(prefUpd.ok, true);
  assert.equal(prefUpd.data.preferences.dailyGoalGroups, 5);
  assert.equal(prefUpd.data.preferences.version, 2);

  // 3. 当日第二条训练仍保持当日快照 goalGroups = 3
  const ses2 = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t08_s2",
      dataEpoch,
      data: {
        sessionId: "ses_t08_day1_2",
        planId: "plan_beginner",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 10, 0),
        offsetMin: 480,
        completedReps: 10,
        durationSec: 60,
        finished: true
      }
    },
    ctx
  );
  assert.equal(ses2.ok, true);
  assert.equal(ses2.data.day.goalGroups, 3);
  assert.equal(ses2.data.day.completedCount, 2);

  // 4. 次日（2026-12-30）首条训练采用新目标 5
  env.setNow(Date.UTC(2026, 11, 30, 3, 0, 0));
  const nextDaySes = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t08_s3",
      dataEpoch,
      data: {
        sessionId: "ses_t08_day2_1",
        planId: "plan_steady",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 30, 2, 0, 0),
        offsetMin: 480,
        completedReps: 12,
        durationSec: 120,
        finished: true
      }
    },
    ctx
  );
  assert.equal(nextDaySes.ok, true);
  assert.equal(nextDaySes.data.day.goalGroups, 5);

  // 5. 设备 B 提交旧版本 expectedVersion=1，必须返回 VERSION_CONFLICT 且带最新偏好
  const stalePref = await env.callApi(
    {
      v: 1,
      action: "preferences.update",
      requestId: "req_t08_pref_stale",
      dataEpoch,
      data: { expectedVersion: 1, dailyGoalGroups: 2 }
    },
    ctx
  );
  assert.equal(stalePref.ok, false);
  assert.equal(stalePref.error.code, "VERSION_CONFLICT");
  assert.equal(stalePref.error.details.currentPreferences.dailyGoalGroups, 5);
  assert.equal(stalePref.error.details.currentPreferences.version, 2);
});

test("T10：分页导出 data.export 保持快照一致，中途新增训练不污染导出且不含身份/密钥", async () => {
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 5, 0, 0) });
  const ctx = makeWxContext("oid_syn_t10");

  const opened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_t10_open",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctx
  );
  const { dataEpoch } = opened.data;

  // 先写入 3 条训练
  for (let i = 1; i <= 3; i += 1) {
    const res = await env.callApi(
      {
        v: 1,
        action: "session.create",
        requestId: `req_t10_s${i}`,
        dataEpoch,
        data: {
          sessionId: `ses_t10_0${i}`,
          planId: "plan_quick",
          planVersion: 1,
          endedAtMs: Date.UTC(2026, 11, 29, 1, i * 10, 0),
          offsetMin: 480,
          completedReps: 8,
          durationSec: 40,
          finished: true
        }
      },
      ctx
    );
    assert.equal(res.ok, true);
  }

  // 第 1 页（limit=2）捕获 snapshotRevision = 3
  const page1 = await env.callApi(
    {
      v: 1,
      action: "data.export",
      requestId: "req_t10_exp1",
      dataEpoch,
      data: { limit: 2 }
    },
    ctx
  );
  assert.equal(page1.ok, true);
  assert.equal(page1.data.items.length, 2);
  assert.equal(page1.data.done, false);
  assert.ok(page1.data.nextCursor);
  const snapshotRevision = page1.data.snapshotRevision;

  // 导出中途新增第 4 条训练（revision = 4 > snapshotRevision）
  const midNew = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t10_s4",
      dataEpoch,
      data: {
        sessionId: "ses_t10_04_mid",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 0, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 40,
        finished: true
      }
    },
    ctx
  );
  assert.equal(midNew.ok, true);
  assert.ok(midNew.data.revision > snapshotRevision);

  // 第 2 页必须只返回快照内的第 3 条，不含第 4 条
  const page2 = await env.callApi(
    {
      v: 1,
      action: "data.export",
      requestId: "req_t10_exp2",
      dataEpoch,
      data: { cursor: page1.data.nextCursor, limit: 2 }
    },
    ctx
  );
  assert.equal(page2.ok, true);
  assert.equal(page2.data.items.length, 1);
  assert.equal(page2.data.done, true);
  assert.equal(page2.data.nextCursor, null);

  const exportedIds = [...page1.data.items, ...page2.data.items].map((x) => x.sessionId);
  assert.deepEqual(exportedIds, ["ses_t10_01", "ses_t10_02", "ses_t10_03"]);

  // 导出 JSON 不得包含 openId、userId、appId 或密钥
  const serialized = JSON.stringify({ page1: page1.data, page2: page2.data });
  assert.equal(serialized.includes("oid_syn_t10"), false);
  assert.equal(serialized.includes(opened.data.accountId), false);
  assert.equal(serialized.includes("hmac"), false);
});

test("data.export 键集分页扩展性回归：1,000 条训练跨 365 天保持有界查询、显式 limit 且仅首页拉取 daily_stats", async () => {
  const baseMs = Date.UTC(2026, 0, 1, 4, 0, 0);
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 31, 4, 0, 0) });
  const ctx = makeWxContext("oid_syn_export_scale");

  const opened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_scale_open",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctx
  );
  assert.equal(opened.ok, true);
  const { accountId: userId, dataEpoch } = opened.data;

  const expectedSessionIds = [];
  const dayCounts = new Map();
  for (let i = 0; i < 1000; i += 1) {
    const dayIdx = i % 365;
    const endedAtMs = baseMs + dayIdx * 86400000 + i * 1000;
    const dayKey = new Date(endedAtMs + 480 * 60000).toISOString().slice(0, 10);
    const revision = i + 1;
    const sessionId = `ses_scale_${String(i).padStart(4, "0")}`;
    expectedSessionIds.push(sessionId);

    await env.db.setDoc(COLLECTIONS.SESSIONS, `ses:${userId}:${dataEpoch}:${sessionId}`, {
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
      revision
    });

    const prev = dayCounts.get(dayKey) || { completedCount: 0, partialCount: 0, revision: 0 };
    prev.completedCount += 1;
    prev.revision = revision;
    dayCounts.set(dayKey, prev);
  }

  for (const [dayKey, stat] of dayCounts.entries()) {
    await env.db.setDoc(COLLECTIONS.DAILY_STATS, `day:${userId}:${dataEpoch}:${dayKey}`, {
      userId,
      dataEpoch,
      dayKey,
      goalGroups: 3,
      completedCount: stat.completedCount,
      partialCount: stat.partialCount,
      revision: stat.revision
    });
  }

  const acc = await env.db.getDoc(COLLECTIONS.ACCOUNTS, `acc:${userId}`);
  acc.revision = 1000;
  await env.db.setDoc(COLLECTIONS.ACCOUNTS, `acc:${userId}`, acc);

  const recordedQueries = [];
  const origQuery = env.db.query.bind(env.db);
  env.db.query = async (collection, options) => {
    const res = await origQuery(collection, options);
    recordedQueries.push({
      collection,
      options: options || {},
      returnedCount: res.length
    });
    return res;
  };

  const exportedSessions = [];
  const exportedDailyGoals = [];
  const pageDailyGoalCounts = [];
  let cursor = undefined;
  let pages = 0;

  while (true) {
    const res = await env.callApi(
      {
        v: 1,
        action: "data.export",
        requestId: `req_scale_exp_${pages + 1}`,
        dataEpoch,
        data: cursor ? { cursor, limit: 100 } : { limit: 100 }
      },
      ctx
    );
    assert.equal(res.ok, true);
    pages += 1;
    pageDailyGoalCounts.push(res.data.dailyGoals.length);
    exportedDailyGoals.push(...res.data.dailyGoals);
    exportedSessions.push(...res.data.items);
    if (res.data.done) {
      assert.equal(res.data.nextCursor, null);
      break;
    }
    assert.ok(res.data.nextCursor);
    cursor = res.data.nextCursor;
  }

  const totalDocsReturned = recordedQueries.reduce((sum, q) => sum + q.returnedCount, 0);

  assert.equal(pages, 10);
  assert.equal(recordedQueries.length, 14);
  assert.equal(totalDocsReturned, 1374);

  // 每次查询必须带显式 limit 且不使用 skip
  for (const q of recordedQueries) {
    assert.equal(typeof q.options.limit, "number");
    assert.equal(q.options.skip, undefined);
    if (q.collection === COLLECTIONS.SESSIONS) {
      assert.ok(q.options.limit >= 1 && q.options.limit <= 101);
    } else if (q.collection === COLLECTIONS.DAILY_STATS) {
      assert.ok(q.options.limit >= 1 && q.options.limit <= 100);
    }
  }

  // 仅第 1 页返回全量 dailyGoals，第 2~10 页返回空数组
  assert.equal(pageDailyGoalCounts[0], 365);
  assert.deepEqual(pageDailyGoalCounts.slice(1), Array(9).fill(0));

  // 导出集合与顺序完全一致
  assert.deepEqual(
    exportedSessions.map((s) => s.sessionId),
    expectedSessionIds
  );
  const expectedDayKeys = Array.from(dayCounts.keys()).sort();
  assert.deepEqual(
    exportedDailyGoals.map((d) => d.dayKey),
    expectedDayKeys
  );
});

test("data.export 同 revision 复合游标按 sessionId 稳定排序，无重复无遗漏", async () => {
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 5, 0, 0) });
  const ctx = makeWxContext("oid_syn_tie_rev");

  const opened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_tie_open",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctx
  );
  const { accountId: userId, dataEpoch } = opened.data;

  // 构造两条共享同一 revision=5 的训练记录，外加前后各一条记录
  const seeded = [
    { sessionId: "ses_tie_01", revision: 2 },
    { sessionId: "ses_tie_02_b", revision: 5 },
    { sessionId: "ses_tie_02_a", revision: 5 },
    { sessionId: "ses_tie_03", revision: 7 }
  ];
  for (let i = 0; i < seeded.length; i += 1) {
    const item = seeded[i];
    await env.db.setDoc(COLLECTIONS.SESSIONS, `ses:${userId}:${dataEpoch}:${item.sessionId}`, {
      userId,
      dataEpoch,
      sessionId: item.sessionId,
      planId: "plan_quick",
      planVersion: 1,
      endedAtMs: Date.UTC(2026, 11, 29, 1, i * 10, 0),
      offsetMin: 480,
      dayKey: "2026-12-29",
      completedReps: 8,
      durationSec: 40,
      finished: true,
      receivedAt: Date.UTC(2026, 11, 29, 1, i * 10, 0),
      revision: item.revision
    });
  }
  const acc = await env.db.getDoc(COLLECTIONS.ACCOUNTS, `acc:${userId}`);
  acc.revision = 5;
  await env.db.setDoc(COLLECTIONS.ACCOUNTS, `acc:${userId}`, acc);

  // snapshotRevision = 5，limit = 1，必须按 (revision, sessionId) 导出 ses_tie_01 -> ses_tie_02_a -> ses_tie_02_b，且忽略 revision=7
  const collected = [];
  let cursor = undefined;
  while (true) {
    const res = await env.callApi(
      {
        v: 1,
        action: "data.export",
        requestId: `req_tie_exp_${collected.length}`,
        dataEpoch,
        data: cursor ? { cursor, limit: 1 } : { limit: 1 }
      },
      ctx
    );
    assert.equal(res.ok, true);
    collected.push(...res.data.items.map((x) => x.sessionId));
    if (res.data.done) break;
    cursor = res.data.nextCursor;
  }

  assert.deepEqual(collected, ["ses_tie_01", "ses_tie_02_a", "ses_tie_02_b"]);
});

test("CloudBaseDb._buildWhere 正确转换复合 $or 条件", () => {
  const mockCommand = {
    gte: (v) => ({ $gte: v }),
    gt: (v) => ({ $gt: v }),
    lte: (v) => ({ $lte: v }),
    lt: (v) => ({ $lt: v }),
    in: (v) => ({ $in: v }),
    and: (arr) => ({ $and: arr }),
    or: (arr) => ({ $or: arr })
  };
  const cbDb = new CloudBaseDb({ command: mockCommand });

  const built = cbDb._buildWhere({
    userId: "usr_1",
    dataEpoch: "ep_1",
    revision: { $lte: 10 },
    $or: [
      { revision: { $gt: 3 } },
      { revision: 3, sessionId: { $gt: "ses_03" } }
    ]
  });

  assert.deepEqual(built, {
    $and: [
      { userId: "usr_1", dataEpoch: "ep_1", revision: { $lte: 10 } },
      {
        $or: [
          { revision: { $gt: 3 } },
          { revision: 3, sessionId: { $gt: "ses_03" } }
        ]
      }
    ]
  });

  const orOnly = cbDb._buildWhere({
    $or: [{ revision: { $gt: 1 } }, { revision: 1, sessionId: { $gt: "a" } }]
  });
  assert.deepEqual(orOnly, {
    $or: [{ revision: { $gt: 1 } }, { revision: 1, sessionId: { $gt: "a" } }]
  });
});

test("preferences.update 拒绝原型属性名及非字符串 defaultPlanId", async () => {
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 3, 0, 0) });
  const ctx = makeWxContext("oid_syn_proto_pref");

  const opened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_proto_pref_open",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctx
  );
  assert.equal(opened.ok, true);
  const { dataEpoch } = opened.data;

  for (const [idx, badPlanId] of ["toString", "constructor", ["plan_beginner"]].entries()) {
    const res = await env.callApi(
      {
        v: 1,
        action: "preferences.update",
        requestId: `req_pref_proto_${idx + 1}`,
        dataEpoch,
        data: { expectedVersion: 1, defaultPlanId: badPlanId }
      },
      ctx
    );
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "INVALID_INPUT");
  }

  const resumed = await env.callApi(
    { v: 1, action: "account.resume", requestId: "req_proto_pref_resume", data: { offsetMin: 480 } },
    ctx
  );
  assert.equal(resumed.ok, true);
  assert.equal(resumed.data.preferences.defaultPlanId, "plan_beginner");
  assert.equal(resumed.data.preferences.version, 1);
});
