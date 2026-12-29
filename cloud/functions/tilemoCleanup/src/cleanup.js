"use strict";

/**
 * 受限清理任务核心逻辑（tilemoCleanup）：
 * 1. 严禁小程序客户端直接调用（存在客户端 OPENID 或非定时/内部管理触发即拒绝）。
 * 2. 按 (userId, dataEpoch) 分页、可重入清理：
 *    sessions -> daily_stats -> preferences -> identities -> accounts
 * 3. 推进 deletion_jobs 状态（pending -> running -> completed / retry_needed），
 *    并支持清理已过期的已完成删除任务回执。
 */

const COLLECTIONS = Object.freeze({
  IDENTITIES: "identities",
  ACCOUNTS: "accounts",
  PREFERENCES: "preferences",
  SESSIONS: "sessions",
  DAILY_STATS: "daily_stats",
  DELETION_JOBS: "deletion_jobs"
});

const DELETION_STATE = Object.freeze({
  PENDING: "pending",
  RUNNING: "running",
  COMPLETED: "completed",
  RETRY_NEEDED: "retry_needed"
});

function assertInternalCaller(triggerContext) {
  if (!triggerContext || typeof triggerContext !== "object") {
    const err = new Error("拒绝未授权调用：缺少内部触发上下文");
    err.code = "FORBIDDEN";
    throw err;
  }
  // 任何携带小程序客户端 OPENID 的请求均视为客户端直调，一律拒绝
  if (triggerContext.OPENID || triggerContext.openId) {
    const err = new Error("禁止客户端直接调用清理云函数");
    err.code = "FORBIDDEN";
    throw err;
  }
  const source = triggerContext.triggerSource || triggerContext.SOURCE || "";
  if (source !== "timer" && source !== "internal_admin") {
    const err = new Error("仅允许定时触发器或受限内部运维触发清理任务");
    err.code = "FORBIDDEN";
    throw err;
  }
}

async function deleteCollectionByFilterInBatches(db, collection, where, batchSize) {
  let deleted = 0;
  while (true) {
    const docs = await db.query(collection, {
      where,
      limit: batchSize
    });
    if (!docs || docs.length === 0) break;
    for (const doc of docs) {
      await db.deleteDoc(collection, doc._id);
      deleted += 1;
    }
    if (docs.length < batchSize) break;
  }
  return deleted;
}

async function processSingleDeletionJob(db, job, options) {
  const now = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
  const batchSize = Number.isInteger(options.batchSize) && options.batchSize > 0 ? options.batchSize : 50;
  const { userId, dataEpoch } = job;
  const progress = Object.assign(
    {
      sessionsDeleted: 0,
      dailyStatsDeleted: 0,
      preferencesDeleted: false,
      identityDeleted: false,
      accountDeleted: false
    },
    job.progress || {}
  );

  // 标记进入 running 状态
  const runningJob = Object.assign({}, job, {
    state: DELETION_STATE.RUNNING,
    progress,
    updatedAt: now()
  });
  await db.setDoc(COLLECTIONS.DELETION_JOBS, job._id, runningJob);

  try {
    // 1. 分页清理 sessions
    const removedSessions = await deleteCollectionByFilterInBatches(
      db,
      COLLECTIONS.SESSIONS,
      { userId, dataEpoch },
      batchSize
    );
    progress.sessionsDeleted += removedSessions;

    // 2. 分页清理 daily_stats
    const removedDailyStats = await deleteCollectionByFilterInBatches(
      db,
      COLLECTIONS.DAILY_STATS,
      { userId, dataEpoch },
      batchSize
    );
    progress.dailyStatsDeleted += removedDailyStats;

    // 3. 清理 preferences
    if (!progress.preferencesDeleted) {
      await db.deleteDoc(COLLECTIONS.PREFERENCES, `pref:${userId}:${dataEpoch}`);
      progress.preferencesDeleted = true;
    }

    // 4. 清理 identities（按 userId 查找并删除，保证可重入）
    if (!progress.identityDeleted) {
      await deleteCollectionByFilterInBatches(
        db,
        COLLECTIONS.IDENTITIES,
        { userId },
        batchSize
      );
      progress.identityDeleted = true;
    }

    // 5. 清理 accounts
    if (!progress.accountDeleted) {
      await db.deleteDoc(COLLECTIONS.ACCOUNTS, `acc:${userId}`);
      progress.accountDeleted = true;
    }

    const completedJob = Object.assign({}, runningJob, {
      state: DELETION_STATE.COMPLETED,
      progress,
      updatedAt: now()
    });
    await db.setDoc(COLLECTIONS.DELETION_JOBS, job._id, completedJob);
    return completedJob;
  } catch (_err) {
    const retryJob = Object.assign({}, runningJob, {
      state: DELETION_STATE.RETRY_NEEDED,
      progress,
      updatedAt: now()
    });
    await db.setDoc(COLLECTIONS.DELETION_JOBS, job._id, retryJob);
    return retryJob;
  }
}

function createCleanupRunner({ db, batchSize, nowFn }) {
  const now = typeof nowFn === "function" ? nowFn : () => Date.now();
  const limitBatch = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : 50;

  return async function runCleanup(event, triggerContext) {
    assertInternalCaller(triggerContext);

    const maxJobs = event && Number.isInteger(event.maxJobs) && event.maxJobs > 0 ? event.maxJobs : 20;
    const jobs = await db.query(COLLECTIONS.DELETION_JOBS, {
      where: {
        state: { $in: [DELETION_STATE.PENDING, DELETION_STATE.RUNNING, DELETION_STATE.RETRY_NEEDED] }
      },
      orderBy: [["requestedAt", "asc"]],
      limit: maxJobs
    });

    const processed = [];
    for (const job of jobs) {
      const result = await processSingleDeletionJob(db, job, {
        batchSize: limitBatch,
        nowFn: now
      });
      processed.push({
        jobId: result.jobId,
        state: result.state,
        progress: result.progress
      });
    }

    // 清理已过期的已完成删除回执
    const nowMs = now();
    const expiredCompleted = await db.query(COLLECTIONS.DELETION_JOBS, {
      where: {
        state: DELETION_STATE.COMPLETED,
        expiresAt: { $lte: nowMs }
      },
      limit: limitBatch
    });
    let expiredReceiptsPurged = 0;
    for (const expJob of expiredCompleted) {
      await db.deleteDoc(COLLECTIONS.DELETION_JOBS, expJob._id);
      expiredReceiptsPurged += 1;
    }

    return {
      ok: true,
      processedCount: processed.length,
      processed,
      expiredReceiptsPurged
    };
  };
}

module.exports = {
  assertInternalCaller,
  createCleanupRunner
};
