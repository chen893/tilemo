"use strict";

/**
 * tilemoApi 自包含 v1 契约常量（与 contracts/v1/constants.json 保持严格一致，
 * 由自动化契约测试校验同步性，避免运行期跨目录软链）。
 */

const PROTOCOL_VERSION = 1;
const STORAGE_NAMESPACE = "tilemo:wx:v1";

const COLLECTIONS = Object.freeze({
  IDENTITIES: "identities",
  ACCOUNTS: "accounts",
  PREFERENCES: "preferences",
  SESSIONS: "sessions",
  DAILY_STATS: "daily_stats",
  DELETION_JOBS: "deletion_jobs"
});

const ACTIONS = Object.freeze([
  "account.open",
  "account.resume",
  "session.create",
  "history.month",
  "history.day",
  "preferences.update",
  "data.export",
  "account.delete",
  "deletion.status"
]);

const ACTIONS_REQUIRING_EPOCH = new Set([
  "session.create",
  "history.month",
  "history.day",
  "preferences.update",
  "data.export",
  "account.delete"
]);

const ERROR_CODES = Object.freeze({
  AUTH_REQUIRED: "AUTH_REQUIRED",
  CONSENT_REQUIRED: "CONSENT_REQUIRED",
  INVALID_INPUT: "INVALID_INPUT",
  ID_CONFLICT: "ID_CONFLICT",
  STALE_EPOCH: "STALE_EPOCH",
  ACCOUNT_DELETING: "ACCOUNT_DELETING",
  VERSION_CONFLICT: "VERSION_CONFLICT",
  RATE_LIMITED: "RATE_LIMITED",
  TEMPORARY: "TEMPORARY",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND"
});

const ACCOUNT_STATUS = Object.freeze({
  ACTIVE: "active",
  DELETING: "deleting"
});

const DELETION_STATE = Object.freeze({
  PENDING: "pending",
  RUNNING: "running",
  COMPLETED: "completed",
  RETRY_NEEDED: "retry_needed"
});

const DEFAULTS = Object.freeze({
  dailyGoalGroups: 3,
  defaultPlanId: "plan_beginner",
  pageLimit: 30,
  maxPageLimit: 100
});

const LIMITS = Object.freeze({
  dailyGoalMin: 1,
  dailyGoalMax: 8,
  offsetMinMin: -720,
  offsetMinMax: 840,
  durationSecMin: 1,
  durationSecMax: 7200,
  maxFutureSkewMs: 300000,
  minEndedAtMs: 1577836800000
});

const PLANS_V1 = Object.freeze(
  Object.assign(Object.create(null), {
    plan_beginner: Object.freeze({ planId: "plan_beginner", planVersion: 1, name: "入门", totalReps: 10 }),
    plan_steady: Object.freeze({ planId: "plan_steady", planVersion: 1, name: "巩固", totalReps: 12 }),
    plan_advanced: Object.freeze({ planId: "plan_advanced", planVersion: 1, name: "进阶", totalReps: 15 }),
    plan_quick: Object.freeze({ planId: "plan_quick", planVersion: 1, name: "快速一组", totalReps: 8 })
  })
);

const PLANS_BY_VERSION = Object.freeze(
  Object.assign(Object.create(null), {
    1: PLANS_V1
  })
);

module.exports = {
  PROTOCOL_VERSION,
  STORAGE_NAMESPACE,
  COLLECTIONS,
  ACTIONS,
  ACTIONS_REQUIRING_EPOCH,
  ERROR_CODES,
  ACCOUNT_STATUS,
  DELETION_STATE,
  DEFAULTS,
  LIMITS,
  PLANS_V1,
  PLANS_BY_VERSION
};
