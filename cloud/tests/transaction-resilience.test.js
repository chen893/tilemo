"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTestEnv, makeWxContext } = require("./helpers");

test("事务冲突有限重试：前 2 次提交冲突后第 3 次成功，且不产生重复计数", async () => {
  const env = createTestEnv({
    initialNowMs: Date.UTC(2026, 11, 29, 3, 0, 0),
    config: { txMaxRetries: 3 }
  });
  const ctx = makeWxContext("oid_syn_tx_retry");

  const opened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_tx_open",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctx
  );
  const { dataEpoch } = opened.data;

  // 注入连续 2 次事务提交冲突（小于 txMaxRetries=3）
  env.db.failNextCommitCount = 2;

  const res = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_tx_s1",
      dataEpoch,
      data: {
        sessionId: "ses_tx_retry_01",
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

  assert.equal(res.ok, true);
  assert.equal(res.data.duplicate, false);
  assert.equal(res.data.day.completedCount, 1);
  assert.equal(res.data.revision, 1);
  assert.equal(env.db.count("sessions"), 1);
  assert.equal(env.db.count("daily_stats"), 1);
});

test("事务持续失败整体回滚：超过最大重试次数返回 TEMPORARY，且 sessions/daily_stats/accounts 均无半成品写入", async () => {
  const env = createTestEnv({
    initialNowMs: Date.UTC(2026, 11, 29, 3, 0, 0),
    config: { txMaxRetries: 2 }
  });
  const ctx = makeWxContext("oid_syn_tx_rollback");

  const opened = await env.callApi(
    {
      v: 1,
      action: "account.open",
      requestId: "req_tx_rb_open",
      data: { consentVersion: "2026-12-v1", consented: true, offsetMin: 480 }
    },
    ctx
  );
  const { accountId, dataEpoch } = opened.data;

  // 注入 5 次冲突（超过最大尝试次数 1+2=3）
  env.db.failNextCommitCount = 5;

  const failed = await env.callApi(
    {
      v: 1,
      action: "session.create",
      requestId: "req_tx_rb_fail",
      dataEpoch,
      data: {
        sessionId: "ses_tx_rb_01",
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

  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "TEMPORARY");
  assert.ok(failed.error.retryAfterMs > 0);

  // 验证整体回滚：无任何 session、daily_stats 残留，account.revision 仍为 0
  assert.equal(env.db.count("sessions"), 0);
  assert.equal(env.db.count("daily_stats"), 0);
  const acc = await env.db.getDoc("accounts", `acc:${accountId}`);
  assert.equal(acc.revision, 0);
});
