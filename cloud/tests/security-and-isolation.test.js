"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTestEnv, makeWxContext, OTHER_APP_ID } = require("./helpers");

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
