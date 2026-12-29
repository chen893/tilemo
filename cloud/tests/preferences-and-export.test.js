"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTestEnv, makeWxContext } = require("./helpers");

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
