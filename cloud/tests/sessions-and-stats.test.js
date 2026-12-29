"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTestEnv, makeWxContext } = require("./helpers");

async function openAccount(env, openId) {
  const ctx = makeWxContext(openId);
  const res = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_open_" + openId,
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctx
  );
  assert.equal(res.ok, true);
  return { ctx, accountId: res.data.accountId, dataEpoch: res.data.dataEpoch };
}

test("T03/T04：完整训练计 1 组、部分训练仅计 partialCount、无效次数/准备取消拒绝", async () => {
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 2, 10, 0) });
  const { ctx, dataEpoch } = await openAccount(env, "oid_syn_t03_t04");

  // T03：完成入门方案（10 次，finished=true）计 1 组
  const fullRes = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t03_full",
      dataEpoch,
      data: {
        sessionId: "ses_t03_full_1",
        planId: "plan_beginner",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 0, 0), // 北京时间 2026-12-29 10:00
        offsetMin: 480,
        completedReps: 10,
        durationSec: 60,
        finished: true
      }
    },
    ctx
  );
  assert.equal(fullRes.ok, true);
  assert.equal(fullRes.data.duplicate, false);
  assert.equal(fullRes.data.day.dayKey, "2026-12-29");
  assert.equal(fullRes.data.day.completedCount, 1);
  assert.equal(fullRes.data.day.partialCount, 0);

  // T04：提前结束且完成 3 次，仅计 partialCount，不增加 completedCount
  const partialRes = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t04_partial",
      dataEpoch,
      data: {
        sessionId: "ses_t04_part_1",
        planId: "plan_beginner",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 5, 0),
        offsetMin: 480,
        completedReps: 3,
        durationSec: 18,
        finished: false
      }
    },
    ctx
  );
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.data.day.completedCount, 1);
  assert.equal(partialRes.data.day.partialCount, 1);

  // T04：准备阶段取消（0 次）拒绝
  const zeroReps = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t04_zero",
      dataEpoch,
      data: {
        sessionId: "ses_t04_zero",
        planId: "plan_beginner",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 6, 0),
        offsetMin: 480,
        completedReps: 0,
        durationSec: 3,
        finished: false
      }
    },
    ctx
  );
  assert.equal(zeroReps.ok, false);
  assert.equal(zeroReps.error.code, "INVALID_INPUT");

  // 完整训练次数与方案不一致（plan_quick 应为 8 次，传 10 次）拒绝
  const mismatchReps = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t04_mismatch",
      dataEpoch,
      data: {
        sessionId: "ses_t04_mismatch",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 6, 0),
        offsetMin: 480,
        completedReps: 10,
        durationSec: 40,
        finished: true
      }
    },
    ctx
  );
  assert.equal(mismatchReps.ok, false);
  assert.equal(mismatchReps.error.code, "INVALID_INPUT");
});

test("T05：同 sessionId 重放 3 次幂等不重复计数；篡改同 ID 返回 ID_CONFLICT；双设备同日各 1 组共 2 组", async () => {
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 3, 0, 0) });
  const { ctx, dataEpoch } = await openAccount(env, "oid_syn_t05");

  const payload1 = {
    sessionId: "ses_t05_dev1_01",
    planId: "plan_steady",
    planVersion: 1,
    endedAtMs: Date.UTC(2026, 11, 29, 2, 0, 0),
    offsetMin: 480,
    completedReps: 12,
    durationSec: 120,
    finished: true
  };

  // 设备 1 首次写入
  const first = await env.callApi(
    { v: 1, action: "session.create", requestId: "req_t05_1", dataEpoch, data: payload1 },
    ctx
  );
  assert.equal(first.ok, true);
  assert.equal(first.data.duplicate, false);
  assert.equal(first.data.day.completedCount, 1);

  // 同 sessionId 重放 3 次（换不同 requestId），必须幂等返回 duplicate=true 且不递增计数
  for (let i = 1; i <= 3; i += 1) {
    const replay = await env.callApi(
      { v: 1, action: "session.create", requestId: `req_t05_replay_${i}`, dataEpoch, data: payload1 },
      ctx
    );
    assert.equal(replay.ok, true);
    assert.equal(replay.data.duplicate, true);
    assert.equal(replay.data.day.completedCount, 1);
    assert.equal(replay.data.revision, first.data.revision);
  }

  // 篡改同一 sessionId 的内容（例如改 durationSec）返回 ID_CONFLICT
  const tampered = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t05_tamper",
      dataEpoch,
      data: Object.assign({}, payload1, { durationSec: 99 })
    },
    ctx
  );
  assert.equal(tampered.ok, false);
  assert.equal(tampered.error.code, "ID_CONFLICT");

  // 设备 2 同日完成另 1 组，最终共 2 条、完成 2 组
  const dev2 = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t05_dev2",
      dataEpoch,
      data: {
        sessionId: "ses_t05_dev2_01",
        planId: "plan_advanced",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 29, 2, 30, 0),
        offsetMin: 480,
        completedReps: 15,
        durationSec: 180,
        finished: true
      }
    },
    ctx
  );
  assert.equal(dev2.ok, true);
  assert.equal(dev2.data.duplicate, false);
  assert.equal(dev2.data.day.completedCount, 2);
  assert.equal(env.db.count("sessions"), 2);
});

test("T07：跨午夜按 endedAtMs+offsetMin 计算 dayKey、拒异常未来时间、跨月连续天数与晚到补缺", async () => {
  // 当前时间：北京时间 2026-12-02 10:00（UTC 2026-12-02 02:00）
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 2, 2, 0, 0) });
  const { ctx, dataEpoch } = await openAccount(env, "oid_syn_t07");

  // 将每日目标设为 1 组，方便验证多日连续天数
  const prefRes = await env.callApi(
    {
      v: 1,
      action: "preferences.update",
      requestId: "req_t07_pref",
      dataEpoch,
      data: { expectedVersion: 1, dailyGoalGroups: 1 }
    },
    ctx
  );
  assert.equal(prefRes.ok, true);

  // 1. 异常未来时间（超前 1 小时）必须拒绝
  const futureRes = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t07_future",
      dataEpoch,
      data: {
        sessionId: "ses_t07_future",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 11, 2, 3, 0, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 40,
        finished: true
      }
    },
    ctx
  );
  assert.equal(futureRes.ok, false);
  assert.equal(futureRes.error.code, "INVALID_INPUT");

  // 2. 跨午夜：UTC 2026-11-30 16:01 + 480min = 北京时间 2026-12-01 00:01 -> 归入 2026-12-01
  const dec1 = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t07_dec1",
      dataEpoch,
      data: {
        sessionId: "ses_t07_dec1",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 10, 30, 16, 1, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 40,
        finished: true
      }
    },
    ctx
  );
  assert.equal(dec1.ok, true);
  assert.equal(dec1.data.day.dayKey, "2026-12-01");

  // 3. 11 月 29 日记录（中间 11-30 暂时缺失）
  await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t07_nov29",
      dataEpoch,
      data: {
        sessionId: "ses_t07_nov29",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 10, 29, 2, 0, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 40,
        finished: true
      }
    },
    ctx
  );

  // 今天（12-02）未练，昨天（12-01）达标 -> current=1, longest=1
  const resumeBeforeGapFill = await env.callApi(
    { v: 1, action: "account.resume", requestId: "req_t07_res1", data: { offsetMin: 480 } },
    ctx
  );
  assert.equal(resumeBeforeGapFill.data.summary.streak.current, 1);
  assert.equal(resumeBeforeGapFill.data.summary.streak.longest, 1);

  // 4. 晚到补交 11-30，跨月补齐 11-29 ~ 12-01（共 3 天连续）
  await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_t07_nov30",
      dataEpoch,
      data: {
        sessionId: "ses_t07_nov30",
        planId: "plan_quick",
        planVersion: 1,
        endedAtMs: Date.UTC(2026, 10, 30, 2, 0, 0),
        offsetMin: 480,
        completedReps: 8,
        durationSec: 40,
        finished: true
      }
    },
    ctx
  );

  const resumeAfterGapFill = await env.callApi(
    { v: 1, action: "account.resume", requestId: "req_t07_res2", data: { offsetMin: 480 } },
    ctx
  );
  assert.equal(resumeAfterGapFill.data.summary.streak.current, 3);
  assert.equal(resumeAfterGapFill.data.summary.streak.longest, 3);
});

test("session.create 拒绝原型属性名及非预期类型的 planVersion/planId", async () => {
  const nowMs = Date.UTC(2026, 11, 29, 2, 10, 0);
  const env = createTestEnv({ initialNowMs: nowMs });
  const { ctx, dataEpoch } = await openAccount(env, "oid_syn_proto_sess");

  const cases = [
    {
      name: "planId 为 Object.prototype.toString",
      requestId: "req_sess_proto_1",
      data: {
        sessionId: "ses_proto_1",
        planVersion: 1,
        planId: "toString",
        endedAtMs: nowMs - 60000,
        offsetMin: 480,
        completedReps: 999999,
        durationSec: 60,
        finished: false
      }
    },
    {
      name: "planVersion 为 toString 且 planId 为 call",
      requestId: "req_sess_proto_2",
      data: {
        sessionId: "ses_proto_2",
        planVersion: "toString",
        planId: "call",
        endedAtMs: nowMs - 60000,
        offsetMin: 480,
        completedReps: 888888,
        durationSec: 60,
        finished: false
      }
    },
    {
      name: "planVersion 为字符串 '1'",
      requestId: "req_sess_proto_3",
      data: {
        sessionId: "ses_proto_3",
        planVersion: "1",
        planId: "plan_beginner",
        endedAtMs: nowMs - 60000,
        offsetMin: 480,
        completedReps: 10,
        durationSec: 60,
        finished: true
      }
    },
    {
      name: "planId 为可隐式转字符串的数组",
      requestId: "req_sess_proto_4",
      data: {
        sessionId: "ses_proto_4",
        planVersion: 1,
        planId: ["plan_beginner"],
        endedAtMs: nowMs - 60000,
        offsetMin: 480,
        completedReps: 10,
        durationSec: 60,
        finished: true
      }
    }
  ];

  for (const tc of cases) {
    const res = await env.callApi(
      {
        v: 1,
        action: "session.create",
        requestId: tc.requestId,
        dataEpoch,
        data: tc.data
      },
      ctx
    );
    assert.equal(res.ok, false, `应拒绝: ${tc.name}`);
    assert.equal(res.error.code, "INVALID_INPUT", `错误码应为 INVALID_INPUT: ${tc.name}`);
  }

  assert.equal(env.db.count("sessions"), 0);
});

test("account.resume 键集分页回归：超过 200 天 daily_stats 绝不使用 skip 且统计精确", async () => {
  const { COLLECTIONS } = require("../functions/tilemoApi/src/constants");
  const { dailyStatDocId } = require("../functions/tilemoApi/src/crypto");
  const {
    dayKeyFromUtcDayNumber,
    parseDayKeyToUtcDayNumber
  } = require("../functions/tilemoApi/src/stats");

  const todayKey = "2026-12-29";
  const todayNum = parseDayKeyToUtcDayNumber(todayKey);
  const env = createTestEnv({ initialNowMs: Date.UTC(2026, 11, 29, 2, 0, 0) });
  const { ctx, accountId: userId, dataEpoch } = await openAccount(env, "oid_syn_keyset_250");

  // 写入 250 天 daily_stats（中间在第 10 天处留一天未达标，形成 current=10, longest=239）
  const totalSeededDays = 250;
  for (let i = totalSeededDays - 1; i >= 0; i -= 1) {
    const dayKey = dayKeyFromUtcDayNumber(todayNum - i);
    const isGap = i === 10;
    await env.db.setDoc(COLLECTIONS.DAILY_STATS, dailyStatDocId(userId, dataEpoch, dayKey), {
      userId,
      dataEpoch,
      dayKey,
      goalGroups: 3,
      completedCount: isGap ? 1 : 3,
      partialCount: isGap ? 1 : 0,
      revision: totalSeededDays - i
    });
  }

  const dailyStatsQueries = [];
  const origQuery = env.db.query.bind(env.db);
  env.db.query = async (collection, options) => {
    if (collection === COLLECTIONS.DAILY_STATS) {
      dailyStatsQueries.push(options);
    }
    return origQuery(collection, options);
  };

  const resumed = await env.callApi(
    {
      v: 1,
      action: "account.resume",
      requestId: "req_keyset_resume_250",
      data: { offsetMin: 480 }
    },
    ctx
  );

  assert.equal(resumed.ok, true);
  // 250 天 / 每页 100 条 => 3 次查询（100 + 100 + 50）
  assert.equal(dailyStatsQueries.length, 3);
  for (let i = 0; i < dailyStatsQueries.length; i += 1) {
    const opts = dailyStatsQueries[i];
    assert.equal(opts.skip, undefined, "fetchAllDailyStats 不得传入 skip");
    assert.equal(opts.limit, 100);
    assert.deepEqual(opts.orderBy, [["dayKey", "asc"]]);
    if (i === 0) {
      assert.equal(opts.where.dayKey, undefined);
    } else {
      assert.equal(typeof opts.where.dayKey.$gt, "string");
    }
  }

  assert.equal(resumed.data.summary.totals.totalDays, 250);
  assert.equal(resumed.data.summary.totals.metDays, 249);
  assert.equal(resumed.data.summary.streak.current, 10);
  assert.equal(resumed.data.summary.streak.longest, 239);
});

test("computeStreaks 对有序、乱序、重复、跨月与晚到补缺输入返回完全一致的 { current, longest }", () => {
  const { computeStreaks } = require("../functions/tilemoApi/src/stats");

  const mk = (dayKey, completedCount = 3, goalGroups = 3) => ({
    dayKey,
    goalGroups,
    completedCount,
    partialCount: 0
  });

  // 1. 空输入 / 无达标日
  assert.deepEqual(computeStreaks([], "2026-12-29"), { current: 0, longest: 0 });
  assert.deepEqual(computeStreaks(null, "2026-12-29"), { current: 0, longest: 0 });
  assert.deepEqual(computeStreaks([mk("2026-12-29", 1, 3)], "2026-12-29"), { current: 0, longest: 0 });

  // 2. 跨月（含闰年 2024-02-28 ~ 2024-03-01）与今天未达标从昨天倒数
  const leapSorted = [
    mk("2024-02-27"),
    mk("2024-02-28"),
    mk("2024-02-29"),
    mk("2024-03-01")
  ];
  assert.deepEqual(computeStreaks(leapSorted, "2024-03-01"), { current: 4, longest: 4 });
  assert.deepEqual(computeStreaks(leapSorted, "2024-03-02"), { current: 4, longest: 4 });
  assert.deepEqual(computeStreaks(leapSorted, "2024-03-03"), { current: 0, longest: 4 });

  // 3. 有序 vs 乱序 vs 重复（相邻与非相邻重复）
  const sorted = [
    mk("2026-11-28"),
    mk("2026-11-29"),
    mk("2026-11-30"),
    mk("2026-12-01"),
    mk("2026-12-02", 1, 3), // 未达标
    mk("2026-12-04"),
    mk("2026-12-05")
  ];
  const expected = { current: 2, longest: 4 };
  assert.deepEqual(computeStreaks(sorted, "2026-12-05"), expected);

  const unsorted = [
    mk("2026-12-05"),
    mk("2026-11-30"),
    mk("2026-11-28"),
    mk("2026-12-04"),
    mk("2026-12-01"),
    mk("2026-11-29"),
    mk("2026-12-02", 1, 3)
  ];
  assert.deepEqual(computeStreaks(unsorted, "2026-12-05"), expected);

  const withAdjacentDups = [
    mk("2026-11-28"),
    mk("2026-11-28"),
    mk("2026-11-29"),
    mk("2026-11-30"),
    mk("2026-12-01"),
    mk("2026-12-01"),
    mk("2026-12-04"),
    mk("2026-12-05"),
    mk("2026-12-05")
  ];
  assert.deepEqual(computeStreaks(withAdjacentDups, "2026-12-05"), expected);

  const withNonAdjacentDups = [
    mk("2026-11-28"),
    mk("2026-11-29"),
    mk("2026-11-30"),
    mk("2026-12-01"),
    mk("2026-11-29"),
    mk("2026-12-04"),
    mk("2026-12-05"),
    mk("2026-12-04")
  ];
  assert.deepEqual(computeStreaks(withNonAdjacentDups, "2026-12-05"), expected);

  // 4. 晚到补缺（12-02 与 12-03 补齐，打通 11-28 ~ 12-05 共 8 天）
  const gapFilledUnsorted = [...sorted, mk("2026-12-03"), mk("2026-12-02", 3, 3)];
  assert.deepEqual(computeStreaks(gapFilledUnsorted, "2026-12-05"), { current: 8, longest: 8 });
});
