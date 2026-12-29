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
