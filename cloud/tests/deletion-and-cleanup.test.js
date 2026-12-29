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
