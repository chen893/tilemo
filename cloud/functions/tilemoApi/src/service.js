"use strict";

const {
  COLLECTIONS,
  ERROR_CODES,
  ACCOUNT_STATUS,
  DELETION_STATE,
  DEFAULTS
} = require("./constants");
const { ApiError, isTxConflictError } = require("./errors");
const {
  randomId,
  identityDocId,
  accountDocId,
  preferenceDocId,
  sessionDocId,
  dailyStatDocId,
  deletionJobDocId,
  signToken,
  verifyToken
} = require("./crypto");
const { dayKeyFromMs, buildAccountSummary } = require("./stats");

function formatPreferences(pref) {
  return {
    dailyGoalGroups: pref.dailyGoalGroups,
    defaultPlanId: pref.defaultPlanId,
    version: pref.version,
    updatedAt: pref.updatedAt
  };
}

function formatDayStat(stat) {
  return {
    dayKey: stat.dayKey,
    goalGroups: stat.goalGroups,
    completedCount: stat.completedCount,
    partialCount: stat.partialCount,
    revision: stat.revision
  };
}

function formatSessionItem(doc) {
  return {
    sessionId: doc.sessionId,
    planId: doc.planId,
    planVersion: doc.planVersion,
    endedAtMs: doc.endedAtMs,
    offsetMin: doc.offsetMin,
    dayKey: doc.dayKey,
    completedReps: doc.completedReps,
    durationSec: doc.durationSec,
    finished: doc.finished,
    receivedAt: doc.receivedAt,
    revision: doc.revision
  };
}

function sameSessionPayload(existing, incoming) {
  return (
    existing.planId === incoming.planId &&
    existing.planVersion === incoming.planVersion &&
    existing.endedAtMs === incoming.endedAtMs &&
    existing.offsetMin === incoming.offsetMin &&
    existing.completedReps === incoming.completedReps &&
    existing.durationSec === incoming.durationSec &&
    existing.finished === incoming.finished
  );
}

async function runTxWithRetry(db, maxRetries, fn) {
  const attempts = Math.max(1, (maxRetries || 0) + 1);
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await db.runTransaction(fn);
    } catch (err) {
      if (err instanceof ApiError) {
        throw err;
      }
      if (isTxConflictError(err)) {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  throw new ApiError(ERROR_CODES.TEMPORARY, "服务端事务并发冲突，请稍后重试", {
    retryAfterMs: 1000,
    details: { reason: lastErr ? "tx_conflict" : "unknown" }
  });
}

async function fetchAllDailyStats(db, userId, dataEpoch) {
  const pageSize = 100;
  const all = [];
  let lastDayKey = null;
  while (true) {
    const where = { userId, dataEpoch };
    if (lastDayKey !== null) {
      where.dayKey = { $gt: lastDayKey };
    }
    const batch = await db.query(COLLECTIONS.DAILY_STATS, {
      where,
      orderBy: [["dayKey", "asc"]],
      limit: pageSize
    });
    all.push(...batch);
    if (batch.length < pageSize) break;
    lastDayKey = batch[batch.length - 1].dayKey;
  }
  return all;
}

function assertAccountAccessible(account, expectedEpoch, config) {
  if (!account) {
    throw new ApiError(ERROR_CODES.CONSENT_REQUIRED, "尚未开启云端记录，请先同意并开启账户");
  }
  if (account.status === ACCOUNT_STATUS.DELETING) {
    throw new ApiError(ERROR_CODES.ACCOUNT_DELETING, "账户正在删除中，已冻结读写");
  }
  if (config.consentVersion && account.consentVersion !== config.consentVersion) {
    throw new ApiError(ERROR_CODES.CONSENT_REQUIRED, "同意版本已更新，请重新确认");
  }
  if (expectedEpoch !== undefined && account.dataEpoch !== expectedEpoch) {
    throw new ApiError(ERROR_CODES.STALE_EPOCH, "数据代次已失效，请重新同步账户状态");
  }
}

const WRITE_ACTIONS = new Set(["account.open", "session.create", "preferences.update"]);
const READ_AND_EXPORT_ACTIONS = new Set(["account.resume", "history.month", "history.day", "data.export"]);

function assertDegradationAllowed(action, config) {
  const cfg = config || {};
  if (cfg.writesDisabled && WRITE_ACTIONS.has(action)) {
    throw new ApiError(ERROR_CODES.TEMPORARY, "系统维护中，当前已暂停写入，只读查询与账户删除仍可正常使用", {
      retryAfterMs: 30000,
      details: {
        degraded: "writes_disabled",
        action
      }
    });
  }
  if (cfg.readsAndExportDisabled && READ_AND_EXPORT_ACTIONS.has(action)) {
    throw new ApiError(ERROR_CODES.TEMPORARY, "系统正在应急隔离维护，已暂停读取与导出，请稍后重试", {
      retryAfterMs: 60000,
      details: {
        degraded: "reads_and_export_disabled",
        action
      }
    });
  }
}

class TilemoService {
  constructor({ db, config, nowFn }) {
    this.db = db;
    this.config = config;
    this.now = typeof nowFn === "function" ? nowFn : () => Date.now();
  }

  assertDegradationAllowed(action) {
    assertDegradationAllowed(action, this.config);
  }

  async _resolveIdentityAndAccount(identity) {
    const idDocId = identityDocId(identity.provider, identity.appId, identity.subject);
    const idDoc = await this.db.getDoc(COLLECTIONS.IDENTITIES, idDocId);
    if (!idDoc) {
      return { idDoc: null, account: null };
    }
    const account = await this.db.getDoc(COLLECTIONS.ACCOUNTS, accountDocId(idDoc.userId));
    return { idDoc, account };
  }

  async accountOpen(identity, payload) {
    this.assertDegradationAllowed("account.open");
    const nowMs = this.now();
    const idDocId = identityDocId(identity.provider, identity.appId, identity.subject);

    const txRes = await runTxWithRetry(this.db, this.config.txMaxRetries, async (tx) => {
      const existingIdentity = await tx.getDoc(COLLECTIONS.IDENTITIES, idDocId);
      if (existingIdentity) {
        const account = await tx.getDoc(COLLECTIONS.ACCOUNTS, accountDocId(existingIdentity.userId));
        if (!account) {
          throw new ApiError(ERROR_CODES.TEMPORARY, "账户状态异常，请稍后重试");
        }
        if (account.status === ACCOUNT_STATUS.DELETING) {
          throw new ApiError(ERROR_CODES.ACCOUNT_DELETING, "账户正在删除处理中，暂不可重新开启");
        }
        // 已存在活跃账户：若同意版本升级则更新同意记录
        if (account.consentVersion !== payload.consentVersion) {
          account.consentVersion = payload.consentVersion;
          account.consentedAt = nowMs;
          await tx.setDoc(COLLECTIONS.ACCOUNTS, accountDocId(account.userId), account);
        }
        let pref = await tx.getDoc(COLLECTIONS.PREFERENCES, preferenceDocId(account.userId, account.dataEpoch));
        if (!pref) {
          pref = {
            userId: account.userId,
            dataEpoch: account.dataEpoch,
            dailyGoalGroups: DEFAULTS.dailyGoalGroups,
            defaultPlanId: DEFAULTS.defaultPlanId,
            version: 1,
            updatedAt: nowMs
          };
          await tx.setDoc(COLLECTIONS.PREFERENCES, preferenceDocId(account.userId, account.dataEpoch), pref);
        }
        return { account, pref, created: false };
      }

      const userId = randomId("usr");
      const dataEpoch = randomId("ep");

      const newIdentity = {
        provider: identity.provider,
        appId: identity.appId,
        subject: identity.subject,
        userId,
        createdAt: nowMs
      };
      const newAccount = {
        userId,
        dataEpoch,
        status: ACCOUNT_STATUS.ACTIVE,
        consentVersion: payload.consentVersion,
        consentedAt: nowMs,
        revision: 0,
        createdAt: nowMs
      };
      const newPref = {
        userId,
        dataEpoch,
        dailyGoalGroups: DEFAULTS.dailyGoalGroups,
        defaultPlanId: DEFAULTS.defaultPlanId,
        version: 1,
        updatedAt: nowMs
      };

      await tx.setDoc(COLLECTIONS.IDENTITIES, idDocId, newIdentity);
      await tx.setDoc(COLLECTIONS.ACCOUNTS, accountDocId(userId), newAccount);
      await tx.setDoc(COLLECTIONS.PREFERENCES, preferenceDocId(userId, dataEpoch), newPref);

      return { account: newAccount, pref: newPref, created: true };
    });

    const todayKey = dayKeyFromMs(nowMs, payload.offsetMin);
    const dailyStats = txRes.created
      ? []
      : await fetchAllDailyStats(this.db, txRes.account.userId, txRes.account.dataEpoch);
    const summary = buildAccountSummary(dailyStats, todayKey, txRes.pref.dailyGoalGroups);

    return {
      accountId: txRes.account.userId,
      dataEpoch: txRes.account.dataEpoch,
      status: txRes.account.status,
      consentVersion: txRes.account.consentVersion,
      revision: txRes.account.revision,
      created: txRes.created,
      preferences: formatPreferences(txRes.pref),
      summary
    };
  }

  async accountResume(identity, payload) {
    this.assertDegradationAllowed("account.resume");
    const nowMs = this.now();
    const { account } = await this._resolveIdentityAndAccount(identity);
    assertAccountAccessible(account, undefined, this.config);

    const [pref, dailyStats] = await Promise.all([
      this.db.getDoc(COLLECTIONS.PREFERENCES, preferenceDocId(account.userId, account.dataEpoch)),
      fetchAllDailyStats(this.db, account.userId, account.dataEpoch)
    ]);
    if (!pref) {
      throw new ApiError(ERROR_CODES.TEMPORARY, "账户偏好缺失，请稍后重试");
    }

    const todayKey = dayKeyFromMs(nowMs, payload.offsetMin);
    const summary = buildAccountSummary(dailyStats, todayKey, pref.dailyGoalGroups);

    return {
      accountId: account.userId,
      dataEpoch: account.dataEpoch,
      epochChanged: Boolean(payload.lastDataEpoch && payload.lastDataEpoch !== account.dataEpoch),
      status: account.status,
      consentVersion: account.consentVersion,
      revision: account.revision,
      preferences: formatPreferences(pref),
      summary
    };
  }

  async sessionCreate(identity, dataEpoch, payload) {
    this.assertDegradationAllowed("session.create");
    const nowMs = this.now();
    const idDocId = identityDocId(identity.provider, identity.appId, identity.subject);
    const dayKey = dayKeyFromMs(payload.endedAtMs, payload.offsetMin);

    return runTxWithRetry(this.db, this.config.txMaxRetries, async (tx) => {
      const idDoc = await tx.getDoc(COLLECTIONS.IDENTITIES, idDocId);
      if (!idDoc) {
        throw new ApiError(ERROR_CODES.CONSENT_REQUIRED, "尚未开启云端记录");
      }
      const userId = idDoc.userId;
      const account = await tx.getDoc(COLLECTIONS.ACCOUNTS, accountDocId(userId));
      assertAccountAccessible(account, dataEpoch, this.config);

      const sesDocId = sessionDocId(userId, dataEpoch, payload.sessionId);
      const existingSession = await tx.getDoc(COLLECTIONS.SESSIONS, sesDocId);
      const dayDocId = dailyStatDocId(userId, dataEpoch, dayKey);

      if (existingSession) {
        if (!sameSessionPayload(existingSession, payload)) {
          throw new ApiError(ERROR_CODES.ID_CONFLICT, "同一 sessionId 的训练内容不一致");
        }
        const currentDay = await tx.getDoc(COLLECTIONS.DAILY_STATS, dayDocId);
        return {
          sessionId: existingSession.sessionId,
          duplicate: true,
          revision: account.revision,
          day: currentDay
            ? formatDayStat(currentDay)
            : {
                dayKey,
                goalGroups: DEFAULTS.dailyGoalGroups,
                completedCount: 0,
                partialCount: 0,
                revision: account.revision
              }
        };
      }

      const nextRevision = account.revision + 1;
      const existingDay = await tx.getDoc(COLLECTIONS.DAILY_STATS, dayDocId);

      let lockedGoalGroups;
      if (existingDay) {
        lockedGoalGroups = existingDay.goalGroups;
      } else {
        const pref = await tx.getDoc(COLLECTIONS.PREFERENCES, preferenceDocId(userId, dataEpoch));
        lockedGoalGroups = pref ? pref.dailyGoalGroups : DEFAULTS.dailyGoalGroups;
      }

      const nextDay = {
        userId,
        dataEpoch,
        dayKey,
        goalGroups: lockedGoalGroups,
        completedCount: (existingDay ? existingDay.completedCount : 0) + (payload.finished ? 1 : 0),
        partialCount: (existingDay ? existingDay.partialCount : 0) + (payload.finished ? 0 : 1),
        revision: nextRevision
      };

      const newSession = {
        userId,
        dataEpoch,
        sessionId: payload.sessionId,
        planId: payload.planId,
        planVersion: payload.planVersion,
        endedAtMs: payload.endedAtMs,
        offsetMin: payload.offsetMin,
        dayKey,
        completedReps: payload.completedReps,
        durationSec: payload.durationSec,
        finished: payload.finished,
        receivedAt: nowMs,
        revision: nextRevision
      };

      const updatedAccount = Object.assign({}, account, { revision: nextRevision });

      await tx.setDoc(COLLECTIONS.SESSIONS, sesDocId, newSession);
      await tx.setDoc(COLLECTIONS.DAILY_STATS, dayDocId, nextDay);
      await tx.setDoc(COLLECTIONS.ACCOUNTS, accountDocId(userId), updatedAccount);

      return {
        sessionId: newSession.sessionId,
        duplicate: false,
        revision: nextRevision,
        day: formatDayStat(nextDay)
      };
    });
  }

  async preferencesUpdate(identity, dataEpoch, payload) {
    this.assertDegradationAllowed("preferences.update");
    const nowMs = this.now();
    const idDocId = identityDocId(identity.provider, identity.appId, identity.subject);

    return runTxWithRetry(this.db, this.config.txMaxRetries, async (tx) => {
      const idDoc = await tx.getDoc(COLLECTIONS.IDENTITIES, idDocId);
      if (!idDoc) {
        throw new ApiError(ERROR_CODES.CONSENT_REQUIRED, "尚未开启云端记录");
      }
      const userId = idDoc.userId;
      const account = await tx.getDoc(COLLECTIONS.ACCOUNTS, accountDocId(userId));
      assertAccountAccessible(account, dataEpoch, this.config);

      const prefDocId = preferenceDocId(userId, dataEpoch);
      const pref = await tx.getDoc(COLLECTIONS.PREFERENCES, prefDocId);
      if (!pref) {
        throw new ApiError(ERROR_CODES.TEMPORARY, "账户偏好缺失，请稍后重试");
      }

      if (pref.version !== payload.expectedVersion) {
        throw new ApiError(ERROR_CODES.VERSION_CONFLICT, "偏好设置已在其他设备更新，请核对最新值后重试", {
          details: {
            currentPreferences: formatPreferences(pref)
          }
        });
      }

      const nextRevision = account.revision + 1;
      const updatedPref = {
        userId,
        dataEpoch,
        dailyGoalGroups: payload.dailyGoalGroups !== undefined ? payload.dailyGoalGroups : pref.dailyGoalGroups,
        defaultPlanId: payload.defaultPlanId !== undefined ? payload.defaultPlanId : pref.defaultPlanId,
        version: pref.version + 1,
        updatedAt: nowMs
      };
      const updatedAccount = Object.assign({}, account, { revision: nextRevision });

      await tx.setDoc(COLLECTIONS.PREFERENCES, prefDocId, updatedPref);
      await tx.setDoc(COLLECTIONS.ACCOUNTS, accountDocId(userId), updatedAccount);

      return {
        revision: nextRevision,
        preferences: formatPreferences(updatedPref)
      };
    });
  }

  async historyMonth(identity, dataEpoch, payload) {
    this.assertDegradationAllowed("history.month");
    const { account } = await this._resolveIdentityAndAccount(identity);
    assertAccountAccessible(account, dataEpoch, this.config);

    const startKey = `${payload.month}-01`;
    const endKey = `${payload.month}-31`;

    const stats = await this.db.query(COLLECTIONS.DAILY_STATS, {
      where: {
        userId: account.userId,
        dataEpoch,
        dayKey: { $gte: startKey, $lte: endKey }
      },
      orderBy: [["dayKey", "asc"]],
      limit: 31
    });

    return {
      month: payload.month,
      revision: account.revision,
      days: stats.map(formatDayStat)
    };
  }

  async historyDay(identity, dataEpoch, payload) {
    this.assertDegradationAllowed("history.day");
    const { account } = await this._resolveIdentityAndAccount(identity);
    assertAccountAccessible(account, dataEpoch, this.config);

    let afterEndedAtMs = null;
    let afterSessionId = null;

    if (payload.cursor) {
      const cursorData = verifyToken(payload.cursor, this.config.tokenHmacSecret, "history.day");
      if (
        cursorData.userId !== account.userId ||
        cursorData.dataEpoch !== dataEpoch ||
        cursorData.dayKey !== payload.dayKey
      ) {
        throw new ApiError(ERROR_CODES.FORBIDDEN, "分页游标不属于当前账号或查询范围");
      }
      afterEndedAtMs = cursorData.endedAtMs;
      afterSessionId = cursorData.sessionId;
    }

    const dayDoc = await this.db.getDoc(COLLECTIONS.DAILY_STATS, dailyStatDocId(account.userId, dataEpoch, payload.dayKey));
    const pref = dayDoc ? null : await this.db.getDoc(COLLECTIONS.PREFERENCES, preferenceDocId(account.userId, dataEpoch));

    // 按 endedAtMs、sessionId 稳定升序分页
    const allDaySessions = await this.db.query(COLLECTIONS.SESSIONS, {
      where: {
        userId: account.userId,
        dataEpoch,
        dayKey: payload.dayKey
      },
      orderBy: [
        ["endedAtMs", "asc"],
        ["sessionId", "asc"]
      ]
    });

    const filtered =
      afterEndedAtMs === null
        ? allDaySessions
        : allDaySessions.filter(
            (s) => s.endedAtMs > afterEndedAtMs || (s.endedAtMs === afterEndedAtMs && s.sessionId > afterSessionId)
          );

    const limit = payload.limit;
    const hasMore = filtered.length > limit;
    const pageItems = hasMore ? filtered.slice(0, limit) : filtered;
    const lastItem = pageItems.length > 0 ? pageItems[pageItems.length - 1] : null;

    const nextCursor =
      hasMore && lastItem
        ? signToken(
            {
              userId: account.userId,
              dataEpoch,
              dayKey: payload.dayKey,
              endedAtMs: lastItem.endedAtMs,
              sessionId: lastItem.sessionId
            },
            this.config.tokenHmacSecret,
            "history.day"
          )
        : null;

    return {
      day: dayDoc
        ? formatDayStat(dayDoc)
        : {
            dayKey: payload.dayKey,
            goalGroups: pref ? pref.dailyGoalGroups : DEFAULTS.dailyGoalGroups,
            completedCount: 0,
            partialCount: 0
          },
      items: pageItems.map(formatSessionItem),
      nextCursor
    };
  }

  async dataExport(identity, dataEpoch, payload) {
    this.assertDegradationAllowed("data.export");
    const { account } = await this._resolveIdentityAndAccount(identity);
    assertAccountAccessible(account, dataEpoch, this.config);

    let snapshotRevision = account.revision;
    let afterRevision = 0;
    let afterSessionId = "";
    let preferencesSnapshot = null;

    if (payload.cursor) {
      const cursorData = verifyToken(payload.cursor, this.config.tokenHmacSecret, "data.export");
      if (cursorData.userId !== account.userId || cursorData.dataEpoch !== dataEpoch) {
        throw new ApiError(ERROR_CODES.FORBIDDEN, "导出游标不属于当前账号或数据代次");
      }
      snapshotRevision = cursorData.snapshotRevision;
      afterRevision = cursorData.afterRevision;
      afterSessionId = cursorData.afterSessionId;
      preferencesSnapshot = cursorData.preferences;
    } else {
      const pref = await this.db.getDoc(COLLECTIONS.PREFERENCES, preferenceDocId(account.userId, dataEpoch));
      if (!pref) {
        throw new ApiError(ERROR_CODES.TEMPORARY, "账户偏好缺失，无法导出");
      }
      preferencesSnapshot = formatPreferences(pref);
    }

    let snapshotDailyGoals = [];
    if (!payload.cursor) {
      const dailyStats = await fetchAllDailyStats(this.db, account.userId, dataEpoch);
      snapshotDailyGoals = dailyStats
        .filter((d) => d.revision <= snapshotRevision)
        .map(formatDayStat);
    }

    const limit = payload.limit;
    const sessionWhere = {
      userId: account.userId,
      dataEpoch,
      revision: { $lte: snapshotRevision }
    };
    if (payload.cursor) {
      sessionWhere.$or = [
        { revision: { $gt: afterRevision } },
        { revision: afterRevision, sessionId: { $gt: afterSessionId } }
      ];
    }

    const pageBatch = await this.db.query(COLLECTIONS.SESSIONS, {
      where: sessionWhere,
      orderBy: [
        ["revision", "asc"],
        ["sessionId", "asc"]
      ],
      limit: limit + 1
    });

    const hasMore = pageBatch.length > limit;
    const pageItems = hasMore ? pageBatch.slice(0, limit) : pageBatch;
    const lastItem = pageItems.length > 0 ? pageItems[pageItems.length - 1] : null;

    const nextCursor =
      hasMore && lastItem
        ? signToken(
            {
              userId: account.userId,
              dataEpoch,
              snapshotRevision,
              afterRevision: lastItem.revision,
              afterSessionId: lastItem.sessionId,
              preferences: preferencesSnapshot
            },
            this.config.tokenHmacSecret,
            "data.export"
          )
        : null;

    return {
      formatVersion: 1,
      snapshotRevision,
      preferences: preferencesSnapshot,
      dailyGoals: snapshotDailyGoals,
      items: pageItems.map(formatSessionItem),
      nextCursor,
      done: !hasMore
    };
  }

  async accountDelete(identity, dataEpoch, payload) {
    const nowMs = this.now();
    const idDocId = identityDocId(identity.provider, identity.appId, identity.subject);

    const job = await runTxWithRetry(this.db, this.config.txMaxRetries, async (tx) => {
      const idDoc = await tx.getDoc(COLLECTIONS.IDENTITIES, idDocId);
      if (!idDoc) {
        throw new ApiError(ERROR_CODES.NOT_FOUND, "未找到可删除的云端账户");
      }
      const userId = idDoc.userId;
      const account = await tx.getDoc(COLLECTIONS.ACCOUNTS, accountDocId(userId));
      if (!account) {
        throw new ApiError(ERROR_CODES.NOT_FOUND, "未找到可删除的云端账户");
      }
      if (account.dataEpoch !== dataEpoch) {
        throw new ApiError(ERROR_CODES.STALE_EPOCH, "数据代次已失效，拒绝删除旧代次");
      }

      const jobDocId = deletionJobDocId(userId, dataEpoch);
      const existingJob = await tx.getDoc(COLLECTIONS.DELETION_JOBS, jobDocId);

      if (account.status === ACCOUNT_STATUS.DELETING && existingJob) {
        return existingJob;
      }

      const frozenAccount = Object.assign({}, account, {
        status: ACCOUNT_STATUS.DELETING,
        revision: account.revision + 1
      });
      const newJob = {
        jobId: randomId("deljob"),
        userId,
        dataEpoch,
        operationId: payload.operationId,
        state: DELETION_STATE.PENDING,
        progress: {
          sessionsDeleted: 0,
          dailyStatsDeleted: 0,
          preferencesDeleted: false,
          identityDeleted: false,
          accountDeleted: false
        },
        requestedAt: nowMs,
        updatedAt: nowMs,
        expiresAt: nowMs + this.config.deletionReceiptTtlMs
      };

      await tx.setDoc(COLLECTIONS.ACCOUNTS, accountDocId(userId), frozenAccount);
      await tx.setDoc(COLLECTIONS.DELETION_JOBS, jobDocId, newJob);
      return newJob;
    });

    const receiptToken = signToken(
      {
        jobId: job.jobId,
        userId: job.userId,
        dataEpoch: job.dataEpoch,
        provider: identity.provider,
        appId: identity.appId,
        subject: identity.subject,
        expiresAt: job.expiresAt
      },
      this.config.tokenHmacSecret,
      "deletion.receipt"
    );

    return {
      jobId: job.jobId,
      state: job.state,
      receiptToken,
      expiresAt: job.expiresAt
    };
  }

  async deletionStatus(identity, payload) {
    const nowMs = this.now();
    const tokenData = verifyToken(payload.receiptToken, this.config.tokenHmacSecret, "deletion.receipt");

    if (
      tokenData.jobId !== payload.jobId ||
      tokenData.provider !== identity.provider ||
      tokenData.appId !== identity.appId ||
      tokenData.subject !== identity.subject
    ) {
      throw new ApiError(ERROR_CODES.FORBIDDEN, "删除回执凭证与当前身份或任务号不匹配");
    }

    if (nowMs > tokenData.expiresAt) {
      throw new ApiError(ERROR_CODES.NOT_FOUND, "删除回执已过期");
    }

    const jobDocId = deletionJobDocId(tokenData.userId, tokenData.dataEpoch);
    const job = await this.db.getDoc(COLLECTIONS.DELETION_JOBS, jobDocId);
    if (!job || job.jobId !== payload.jobId || nowMs > job.expiresAt) {
      throw new ApiError(ERROR_CODES.NOT_FOUND, "删除任务不存在或回执已过期");
    }

    return {
      jobId: job.jobId,
      state: job.state,
      progress: job.progress,
      requestedAt: job.requestedAt,
      expiresAt: job.expiresAt
    };
  }
}

module.exports = {
  TilemoService
};
