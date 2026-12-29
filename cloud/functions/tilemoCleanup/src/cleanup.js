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

const TRUSTED_TIMER_SOURCES = new Set(["timer", "wx_timer"]);
const TRUSTED_ADMIN_SOURCES = new Set(["internal_admin"]);

function normalizeSource(value) {
  return typeof value === "string" ? value.trim() : "";
}

function assertInternalCaller(triggerContext, requiredRole) {
  if (!triggerContext || typeof triggerContext !== "object") {
    const err = new Error("拒绝未授权调用：缺少内部触发上下文");
    err.code = "FORBIDDEN";
    throw err;
  }
  // 任何携带小程序客户端 OPENID 的请求均视为客户端直调，一律拒绝
  if (triggerContext.OPENID || triggerContext.openId || triggerContext.FROM_OPENID) {
    const err = new Error("禁止客户端直接调用清理云函数");
    err.code = "FORBIDDEN";
    throw err;
  }

  const platformSource = normalizeSource(
    triggerContext.SOURCE !== undefined ? triggerContext.SOURCE : triggerContext.source
  );
  const normalizedPlatformLower = platformSource.toLowerCase();
  const triggerSource = normalizeSource(triggerContext.triggerSource);

  // 严禁公网 HTTP（wx_http*）及客户端来源（wx_client）调用，即使携带 triggerSource 也不得绕过
  if (
    normalizedPlatformLower &&
    (normalizedPlatformLower.startsWith("wx_http") || normalizedPlatformLower === "wx_client")
  ) {
    const err = new Error("禁止通过公网 HTTP 或客户端来源调用清理云函数");
    err.code = "FORBIDDEN";
    throw err;
  }

  let role = "";
  if (platformSource) {
    if (TRUSTED_TIMER_SOURCES.has(platformSource)) {
      if (triggerSource && triggerSource !== "timer") {
        const err = new Error("定时触发上下文不得伪装为其他内部角色");
        err.code = "FORBIDDEN";
        throw err;
      }
      role = "timer";
    } else if (TRUSTED_ADMIN_SOURCES.has(platformSource)) {
      if (triggerSource && triggerSource !== "internal_admin") {
        const err = new Error("内部运维上下文不得伪装为其他内部角色");
        err.code = "FORBIDDEN";
        throw err;
      }
      role = "internal_admin";
    } else {
      const err = new Error("未识别的清理触发来源，拒绝调用");
      err.code = "FORBIDDEN";
      throw err;
    }
  } else if (triggerSource === "internal_admin") {
    role = "internal_admin";
  } else if (triggerSource === "timer") {
    role = "timer";
  }

  if (role !== "timer" && role !== "internal_admin") {
    const err = new Error("仅允许定时触发器或受限内部运维触发清理任务");
    err.code = "FORBIDDEN";
    throw err;
  }

  if (requiredRole && role !== requiredRole) {
    const err = new Error("当前调用身份无权执行该受限运维操作");
    err.code = "FORBIDDEN";
    throw err;
  }

  return role;
}

const DEFAULT_DELETE_CONCURRENCY = 10;

async function deleteCollectionByFilterInBatches(db, collection, where, batchSize, onDeleted) {
  let deleted = 0;
  const reportDeleted = (count) => {
    if (!count || count <= 0) return;
    deleted += count;
    if (typeof onDeleted === "function") {
      onDeleted(count);
    }
  };

  if (typeof db.deleteByFilter === "function") {
    while (true) {
      let removed;
      try {
        removed = await db.deleteByFilter(collection, where, batchSize);
      } catch (err) {
        const partial =
          err && typeof err === "object" && Number.isInteger(err.deletedCount) && err.deletedCount > 0
            ? err.deletedCount
            : 0;
        reportDeleted(partial);
        if (err && typeof err === "object") {
          err.deletedCount = deleted;
        }
        throw err;
      }
      if (!removed || removed <= 0) break;
      reportDeleted(removed);
      if (removed < batchSize) break;
    }
    return deleted;
  }

  const concurrency = Math.max(1, Math.min(batchSize, DEFAULT_DELETE_CONCURRENCY));
  while (true) {
    const docs = await db.query(collection, {
      where,
      limit: batchSize
    });
    if (!docs || docs.length === 0) break;
    for (let i = 0; i < docs.length; i += concurrency) {
      const chunk = docs.slice(i, i + concurrency);
      const outcomes = await Promise.allSettled(
        chunk.map((doc) => db.deleteDoc(collection, doc._id))
      );
      let chunkDeleted = 0;
      let firstError = null;
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") {
          if (outcome.value !== false) {
            chunkDeleted += 1;
          }
        } else if (!firstError) {
          firstError = outcome.reason;
        }
      }
      reportDeleted(chunkDeleted);
      if (firstError) {
        if (firstError && typeof firstError === "object") {
          firstError.deletedCount = deleted;
        }
        throw firstError;
      }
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
    await deleteCollectionByFilterInBatches(
      db,
      COLLECTIONS.SESSIONS,
      { userId, dataEpoch },
      batchSize,
      (count) => {
        progress.sessionsDeleted += count;
      }
    );

    // 2. 分页清理 daily_stats
    await deleteCollectionByFilterInBatches(
      db,
      COLLECTIONS.DAILY_STATS,
      { userId, dataEpoch },
      batchSize,
      (count) => {
        progress.dailyStatsDeleted += count;
      }
    );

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

const MIN_GOAL_GROUPS = 1;
const MAX_GOAL_GROUPS = 8;
const DEFAULT_GOAL_GROUPS = 3;
const DEFAULT_REBUILD_TX_CHUNK_SIZE = 20;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidGoalGroups(value) {
  return Number.isInteger(value) && value >= MIN_GOAL_GROUPS && value <= MAX_GOAL_GROUPS;
}

function isValidStatRevision(revision, expectedRevision) {
  return (
    typeof revision === "number" &&
    Number.isInteger(revision) &&
    revision >= 0 &&
    revision <= expectedRevision
  );
}

function createOpsError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function queryAllByFilter(db, collection, where, batchSize) {
  const pageSize = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : 50;
  const all = [];
  let lastId = null;
  while (true) {
    const pageWhere =
      lastId !== null ? Object.assign({}, where, { _id: { $gt: lastId } }) : where;
    const docs = await db.query(collection, {
      where: pageWhere,
      orderBy: [["_id", "asc"]],
      limit: pageSize
    });
    if (!docs || docs.length === 0) break;
    all.push(...docs);
    if (docs.length < pageSize) break;
    const nextLastId = docs[docs.length - 1]._id;
    if (nextLastId === undefined || nextLastId === null || nextLastId === lastId) {
      break;
    }
    lastId = nextLastId;
  }
  return all;
}

/**
 * 仅服务端受限运维能力：按 sessions 明细重建指定 (userId, dataEpoch) 的 daily_stats。
 * - 严格保留原有 daily_stats.goalGroups 快照，绝不用当前偏好覆盖历史日目标；
 * - 事务外并行读取并计算差异，仅对脏日与孤立日分块提交，且每个事务内均校验 accounts.revision 防并发覆盖。
 */
async function rebuildDailyStats({ db, userId, dataEpoch, dayKey, batchSize, txChunkSize }, triggerContext) {
  assertInternalCaller(triggerContext, "internal_admin");

  if (!db || typeof db.runTransaction !== "function" || typeof db.getDoc !== "function") {
    throw createOpsError("INVALID_INPUT", "重建汇总需要支持事务与单文档读取的仓储实例");
  }
  if (!userId || typeof userId !== "string" || !dataEpoch || typeof dataEpoch !== "string") {
    throw createOpsError("INVALID_INPUT", "缺少有效的 userId 或 dataEpoch");
  }
  if (dayKey !== undefined && (typeof dayKey !== "string" || !DAY_KEY_RE.test(dayKey))) {
    throw createOpsError("INVALID_INPUT", "dayKey 格式须为 YYYY-MM-DD");
  }

  const accDocId = `acc:${userId}`;
  const account = await db.getDoc(COLLECTIONS.ACCOUNTS, accDocId);
  if (!account) {
    throw createOpsError("NOT_FOUND", "目标账户不存在");
  }
  if (account.dataEpoch !== dataEpoch) {
    throw createOpsError("STALE_EPOCH", "目标 dataEpoch 与账户当前代次不一致");
  }
  if (account.status === "deleting") {
    throw createOpsError("ACCOUNT_DELETING", "账户处于删除冻结状态，拒绝重建汇总");
  }

  const expectedRevision = account.revision;
  const pref = await db.getDoc(COLLECTIONS.PREFERENCES, `pref:${userId}:${dataEpoch}`);
  const fallbackGoalGroups =
    pref && isValidGoalGroups(pref.dailyGoalGroups) ? pref.dailyGoalGroups : DEFAULT_GOAL_GROUPS;

  const filter = dayKey ? { userId, dataEpoch, dayKey } : { userId, dataEpoch };
  const [sessions, existingStats] = await Promise.all([
    queryAllByFilter(db, COLLECTIONS.SESSIONS, filter, batchSize),
    queryAllByFilter(db, COLLECTIONS.DAILY_STATS, filter, batchSize)
  ]);

  // 按 sessions 明细聚合每日完成数与部分训练数
  const aggregated = new Map();
  for (const ses of sessions) {
    if (!ses || !ses.dayKey) continue;
    let entry = aggregated.get(ses.dayKey);
    if (!entry) {
      entry = { completedCount: 0, partialCount: 0 };
      aggregated.set(ses.dayKey, entry);
    }
    if (ses.finished) {
      entry.completedCount += 1;
    } else {
      entry.partialCount += 1;
    }
  }

  // 仅当文档 _id 等于规范每日摘要 ID 时才视为当日规范记录；其余非规范或无会话文档纳入孤立清理
  const canonicalByDay = new Map();
  const nonCanonicalByDay = new Map();
  const orphanDocIdSet = new Set();
  for (const stat of existingStats) {
    if (!stat) continue;
    const canonicalDocId = stat.dayKey ? `day:${userId}:${dataEpoch}:${stat.dayKey}` : null;
    const isCanonical = Boolean(canonicalDocId && stat._id === canonicalDocId);
    if (isCanonical) {
      if (aggregated.has(stat.dayKey)) {
        canonicalByDay.set(stat.dayKey, stat);
      } else {
        orphanDocIdSet.add(stat._id);
      }
    } else {
      if (
        stat.dayKey &&
        aggregated.has(stat.dayKey) &&
        !nonCanonicalByDay.has(stat.dayKey) &&
        isValidGoalGroups(stat.goalGroups)
      ) {
        nonCanonicalByDay.set(stat.dayKey, stat);
      }
      if (stat._id !== undefined && stat._id !== null) {
        orphanDocIdSet.add(stat._id);
      }
    }
  }
  const orphanDocIds = Array.from(orphanDocIdSet).sort();

  const sortedDayKeys = Array.from(aggregated.keys()).sort();
  const rebuiltDays = [];
  const mutations = [];

  for (const dk of sortedDayKeys) {
    const counts = aggregated.get(dk);
    const dayDocId = `day:${userId}:${dataEpoch}:${dk}`;
    const canonicalDay = canonicalByDay.get(dk);
    const goalSource =
      canonicalDay && isValidGoalGroups(canonicalDay.goalGroups)
        ? canonicalDay
        : !canonicalDay
          ? nonCanonicalByDay.get(dk)
          : null;
    const preservedGoalGroups =
      goalSource && isValidGoalGroups(goalSource.goalGroups)
        ? goalSource.goalGroups
        : fallbackGoalGroups;

    const isDirty =
      !canonicalDay ||
      canonicalDay.goalGroups !== preservedGoalGroups ||
      canonicalDay.completedCount !== counts.completedCount ||
      canonicalDay.partialCount !== counts.partialCount ||
      !isValidStatRevision(canonicalDay.revision, expectedRevision);

    const effectiveRevision = isDirty ? expectedRevision : canonicalDay.revision;

    if (isDirty) {
      mutations.push({
        type: "set",
        docId: dayDocId,
        doc: {
          userId,
          dataEpoch,
          dayKey: dk,
          goalGroups: preservedGoalGroups,
          completedCount: counts.completedCount,
          partialCount: counts.partialCount,
          revision: expectedRevision
        }
      });
    }

    rebuiltDays.push({
      dayKey: dk,
      goalGroups: preservedGoalGroups,
      completedCount: counts.completedCount,
      partialCount: counts.partialCount,
      revision: effectiveRevision
    });
  }

  for (const orphanDocId of orphanDocIds) {
    mutations.push({
      type: "delete",
      docId: orphanDocId
    });
  }

  const verifyTxAccount = async (tx) => {
    const txAccount = await tx.getDoc(COLLECTIONS.ACCOUNTS, accDocId);
    if (!txAccount || txAccount.dataEpoch !== dataEpoch || txAccount.status === "deleting") {
      throw createOpsError("ACCOUNT_STATE_CHANGED", "账户状态在重建期间发生变化，已中止写入");
    }
    if (txAccount.revision !== expectedRevision) {
      throw createOpsError(
        "REVISION_CONFLICT",
        "账户 revision 在重建期间发生变化，已中止写入以防止覆盖并发新写入"
      );
    }
  };

  const chunkSize =
    Number.isInteger(txChunkSize) && txChunkSize > 0 ? txChunkSize : DEFAULT_REBUILD_TX_CHUNK_SIZE;

  if (mutations.length === 0) {
    await db.runTransaction(async (tx) => {
      await verifyTxAccount(tx);
    });
  } else {
    for (let i = 0; i < mutations.length; i += chunkSize) {
      const chunk = mutations.slice(i, i + chunkSize);
      await db.runTransaction(async (tx) => {
        await verifyTxAccount(tx);
        await Promise.all(
          chunk.map((item) =>
            item.type === "set"
              ? tx.setDoc(COLLECTIONS.DAILY_STATS, item.docId, item.doc)
              : tx.deleteDoc(COLLECTIONS.DAILY_STATS, item.docId)
          )
        );
      });
    }
  }

  return {
    ok: true,
    operation: "rebuildDailyStats",
    userId,
    dataEpoch,
    checkedRevision: expectedRevision,
    rebuiltCount: rebuiltDays.length,
    removedOrphanCount: orphanDocIds.length,
    days: rebuiltDays
  };
}

/**
 * 仅服务端受限运维能力：隔离环境备份恢复后重放有效删除清单（T13）。
 * - 汇总外部传入的 deletion_jobs 清单（manifest）与库内现存 deletion_jobs；
 * - 对每个待重放的 (userId, dataEpoch) 幂等清理 sessions / daily_stats / preferences / identities / accounts；
 * - 确保已删除账户绝不会因备份回滚而“复活”，且不影响其他有效用户数据。
 */
async function replayDeletionManifest({ db, manifest, batchSize, nowFn }, triggerContext) {
  assertInternalCaller(triggerContext, "internal_admin");

  const now = typeof nowFn === "function" ? nowFn : () => Date.now();
  const limitBatch = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : 50;

  if (manifest !== undefined && !Array.isArray(manifest)) {
    throw createOpsError("INVALID_INPUT", "manifest 必须为删除任务数组");
  }

  const targetMap = new Map();
  const registerTarget = (job) => {
    if (!job || typeof job !== "object") return;
    if (!job.userId || typeof job.userId !== "string" || !job.dataEpoch || typeof job.dataEpoch !== "string") {
      return;
    }
    const key = `${job.userId}::${job.dataEpoch}`;
    if (!targetMap.has(key)) {
      targetMap.set(key, job);
    }
  };

  // 1. 注册外部备份恢复清单中的有效删除任务
  for (const item of manifest || []) {
    registerTarget(item);
  }

  // 2. 扫描库内现存所有 deletion_jobs（含 pending/running/retry_needed/completed）
  const dbJobs = await queryAllByFilter(
    db,
    COLLECTIONS.DELETION_JOBS,
    {
      state: {
        $in: [
          DELETION_STATE.PENDING,
          DELETION_STATE.RUNNING,
          DELETION_STATE.RETRY_NEEDED,
          DELETION_STATE.COMPLETED
        ]
      }
    },
    limitBatch
  );
  for (const job of dbJobs) {
    registerTarget(job);
  }

  const results = [];
  for (const job of targetMap.values()) {
    const { userId, dataEpoch } = job;
    const jobDocId = job._id || `deljob:${userId}:${dataEpoch}`;

    const removedSessions = await deleteCollectionByFilterInBatches(
      db,
      COLLECTIONS.SESSIONS,
      { userId, dataEpoch },
      limitBatch
    );
    const removedDailyStats = await deleteCollectionByFilterInBatches(
      db,
      COLLECTIONS.DAILY_STATS,
      { userId, dataEpoch },
      limitBatch
    );
    const prefDeleted = await db.deleteDoc(COLLECTIONS.PREFERENCES, `pref:${userId}:${dataEpoch}`);
    const fallbackPrefsRemoved = await deleteCollectionByFilterInBatches(
      db,
      COLLECTIONS.PREFERENCES,
      { userId, dataEpoch },
      limitBatch
    );
    const removedPrefs = (prefDeleted ? 1 : 0) + fallbackPrefsRemoved;

    const removedIdentities = await deleteCollectionByFilterInBatches(
      db,
      COLLECTIONS.IDENTITIES,
      { userId },
      limitBatch
    );

    const accountDeleted = await db.deleteDoc(COLLECTIONS.ACCOUNTS, `acc:${userId}`);
    const fallbackAccountsRemoved = await deleteCollectionByFilterInBatches(
      db,
      COLLECTIONS.ACCOUNTS,
      { userId },
      limitBatch
    );
    const removedAccounts = (accountDeleted ? 1 : 0) + fallbackAccountsRemoved;

    const nowMs = now();
    const existingProgress = job.progress || {};
    const finalJob = Object.assign({}, job, {
      _id: jobDocId,
      jobId: job.jobId || `replay_${userId}_${dataEpoch}`,
      userId,
      dataEpoch,
      state: DELETION_STATE.COMPLETED,
      progress: {
        sessionsDeleted: (existingProgress.sessionsDeleted || 0) + removedSessions,
        dailyStatsDeleted: (existingProgress.dailyStatsDeleted || 0) + removedDailyStats,
        preferencesDeleted: true,
        identityDeleted: true,
        accountDeleted: true
      },
      replayedAt: nowMs,
      updatedAt: nowMs,
      requestedAt: job.requestedAt || nowMs,
      expiresAt: job.expiresAt || nowMs + 604800000
    });
    await db.setDoc(COLLECTIONS.DELETION_JOBS, jobDocId, finalJob);

    results.push({
      jobId: finalJob.jobId,
      userId,
      dataEpoch,
      state: finalJob.state,
      removed: {
        sessions: removedSessions,
        dailyStats: removedDailyStats,
        preferences: removedPrefs,
        identities: removedIdentities,
        accounts: removedAccounts
      }
    });
  }

  return {
    ok: true,
    operation: "replayDeletionManifest",
    replayedCount: results.length,
    results
  };
}

function createCleanupRunner({ db, batchSize, nowFn }) {
  const now = typeof nowFn === "function" ? nowFn : () => Date.now();
  const limitBatch = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : 50;

  return async function runCleanup(event, triggerContext) {
    assertInternalCaller(triggerContext);

    if (event && event.operation === "rebuildDailyStats") {
      assertInternalCaller(triggerContext, "internal_admin");
      return rebuildDailyStats(
        {
          db,
          userId: event.userId,
          dataEpoch: event.dataEpoch,
          dayKey: event.dayKey,
          batchSize: limitBatch
        },
        triggerContext
      );
    }

    if (event && event.operation === "replayDeletionManifest") {
      assertInternalCaller(triggerContext, "internal_admin");
      return replayDeletionManifest(
        {
          db,
          manifest: event.manifest,
          batchSize: limitBatch,
          nowFn: now
        },
        triggerContext
      );
    }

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
    const expiredWhere = {
      state: DELETION_STATE.COMPLETED,
      expiresAt: { $lte: nowMs }
    };
    let expiredReceiptsPurged = 0;
    if (typeof db.deleteByFilter === "function") {
      expiredReceiptsPurged = await db.deleteByFilter(
        COLLECTIONS.DELETION_JOBS,
        expiredWhere,
        limitBatch
      );
    } else {
      const expiredCompleted = await db.query(COLLECTIONS.DELETION_JOBS, {
        where: expiredWhere,
        limit: limitBatch
      });
      const concurrency = Math.max(1, Math.min(limitBatch, DEFAULT_DELETE_CONCURRENCY));
      for (let i = 0; i < expiredCompleted.length; i += concurrency) {
        const chunk = expiredCompleted.slice(i, i + concurrency);
        const outcomes = await Promise.allSettled(
          chunk.map((expJob) => db.deleteDoc(COLLECTIONS.DELETION_JOBS, expJob._id))
        );
        let firstError = null;
        for (const outcome of outcomes) {
          if (outcome.status === "fulfilled") {
            if (outcome.value !== false) {
              expiredReceiptsPurged += 1;
            }
          } else if (!firstError) {
            firstError = outcome.reason;
          }
        }
        if (firstError) {
          throw firstError;
        }
      }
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
  TRUSTED_TIMER_SOURCES,
  TRUSTED_ADMIN_SOURCES,
  assertInternalCaller,
  rebuildDailyStats,
  replayDeletionManifest,
  createCleanupRunner
};
