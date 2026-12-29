"use strict";

const {
  PROTOCOL_VERSION,
  ACTIONS,
  ACTIONS_REQUIRING_EPOCH,
  ERROR_CODES,
  LIMITS,
  PLANS_BY_VERSION
} = require("./constants");
const { ApiError } = require("./errors");

const ID_RE = /^[A-Za-z0-9_.-]+$/;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_RE = /^\d{4}-\d{2}$/;

const FORBIDDEN_CLIENT_KEYS = new Set([
  "userId",
  "accountId",
  "openId",
  "openid",
  "OPENID",
  "unionId",
  "unionid",
  "UNIONID",
  "nickname",
  "nickName",
  "appId",
  "appid",
  "APPID",
  "goalGroups",
  "stats",
  "points",
  "score",
  "completedCount",
  "partialCount",
  "dayKeyServer",
  "receivedAt",
  "revision",
  "status"
]);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getPlanTable(planVersion) {
  if (!Number.isInteger(planVersion) || !hasOwn(PLANS_BY_VERSION, planVersion)) {
    return null;
  }
  return PLANS_BY_VERSION[planVersion];
}

function getPlan(planTable, planId) {
  if (!planTable || typeof planId !== "string" || !hasOwn(planTable, planId)) {
    return null;
  }
  return planTable[planId];
}

function assertAllowedKeys(obj, allowed, label) {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_CLIENT_KEYS.has(key)) {
      throw new ApiError(ERROR_CODES.INVALID_INPUT, `${label} 禁止客户端传入受限字段: ${key}`);
    }
    if (!allowedSet.has(key)) {
      throw new ApiError(ERROR_CODES.INVALID_INPUT, `${label} 包含未允许的字段: ${key}`);
    }
  }
}

function isValidCalendarDate(dayKey) {
  if (typeof dayKey !== "string" || !DAY_KEY_RE.test(dayKey)) return false;
  const [y, m, d] = dayKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isValidMonth(month) {
  if (typeof month !== "string" || !MONTH_KEY_RE.test(month)) return false;
  const [y, m] = month.split("-").map(Number);
  return y >= 2020 && y <= 2100 && m >= 1 && m <= 12;
}

function validateEnvelope(event) {
  if (!isPlainObject(event)) {
    throw new ApiError(ERROR_CODES.INVALID_INPUT, "请求体必须为 JSON 对象");
  }
  assertAllowedKeys(event, ["v", "action", "requestId", "dataEpoch", "data"], "请求信封");

  if (event.v !== PROTOCOL_VERSION) {
    throw new ApiError(ERROR_CODES.INVALID_INPUT, "不支持的协议版本");
  }
  if (typeof event.action !== "string" || !ACTIONS.includes(event.action)) {
    throw new ApiError(ERROR_CODES.INVALID_INPUT, "不支持的业务动作");
  }
  if (
    typeof event.requestId !== "string" ||
    event.requestId.length < 4 ||
    event.requestId.length > 128 ||
    !ID_RE.test(event.requestId)
  ) {
    throw new ApiError(ERROR_CODES.INVALID_INPUT, "requestId 格式无效");
  }

  const requiresEpoch = ACTIONS_REQUIRING_EPOCH.has(event.action);
  if (requiresEpoch) {
    if (
      typeof event.dataEpoch !== "string" ||
      event.dataEpoch.length < 4 ||
      event.dataEpoch.length > 128 ||
      !ID_RE.test(event.dataEpoch)
    ) {
      throw new ApiError(ERROR_CODES.INVALID_INPUT, "缺少有效的数据代次 dataEpoch");
    }
  } else if (event.dataEpoch !== undefined) {
    if (
      typeof event.dataEpoch !== "string" ||
      event.dataEpoch.length < 4 ||
      event.dataEpoch.length > 128 ||
      !ID_RE.test(event.dataEpoch)
    ) {
      throw new ApiError(ERROR_CODES.INVALID_INPUT, "dataEpoch 格式无效");
    }
  }

  if (!isPlainObject(event.data)) {
    throw new ApiError(ERROR_CODES.INVALID_INPUT, "请求数据 data 必须为对象");
  }

  return {
    v: event.v,
    action: event.action,
    requestId: event.requestId,
    dataEpoch: event.dataEpoch,
    data: event.data
  };
}

function validateOffsetMin(offsetMin) {
  if (!Number.isInteger(offsetMin) || offsetMin < LIMITS.offsetMinMin || offsetMin > LIMITS.offsetMinMax) {
    throw new ApiError(ERROR_CODES.INVALID_INPUT, "时区偏移 offsetMin 超出允许范围");
  }
  return offsetMin;
}

function validatePageLimit(limit, config) {
  const defaultLimit = (config && config.defaultPageLimit) || 30;
  const maxLimit = (config && config.maxPageLimit) || 100;
  if (limit === undefined) return defaultLimit;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new ApiError(ERROR_CODES.INVALID_INPUT, `分页大小 limit 必须在 1 到 ${maxLimit} 之间`);
  }
  return limit;
}

function validateActionPayload(action, data, options) {
  const opts = options || {};
  const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
  const config = opts.config || {};
  const maxFutureSkewMs = Number.isInteger(config.maxFutureSkewMs)
    ? config.maxFutureSkewMs
    : LIMITS.maxFutureSkewMs;

  switch (action) {
    case "account.open": {
      assertAllowedKeys(data, ["consentVersion", "consented", "offsetMin"], "account.open");
      if (data.consented !== true) {
        throw new ApiError(ERROR_CODES.CONSENT_REQUIRED, "未明确同意保存协议，禁止创建账户");
      }
      if (typeof data.consentVersion !== "string" || data.consentVersion.length < 1 || data.consentVersion.length > 64) {
        throw new ApiError(ERROR_CODES.CONSENT_REQUIRED, "缺少有效的同意版本号");
      }
      if (config.consentVersion && data.consentVersion !== config.consentVersion) {
        throw new ApiError(ERROR_CODES.CONSENT_REQUIRED, "同意版本已更新，请重新确认");
      }
      return {
        consentVersion: data.consentVersion,
        consented: true,
        offsetMin: validateOffsetMin(data.offsetMin)
      };
    }

    case "account.resume": {
      assertAllowedKeys(data, ["offsetMin", "lastDataEpoch"], "account.resume");
      const offsetMin = validateOffsetMin(data.offsetMin);
      if (data.lastDataEpoch !== undefined) {
        if (typeof data.lastDataEpoch !== "string" || data.lastDataEpoch.length < 4 || !ID_RE.test(data.lastDataEpoch)) {
          throw new ApiError(ERROR_CODES.INVALID_INPUT, "lastDataEpoch 格式无效");
        }
      }
      return {
        offsetMin,
        lastDataEpoch: data.lastDataEpoch
      };
    }

    case "session.create": {
      assertAllowedKeys(
        data,
        ["sessionId", "planId", "planVersion", "endedAtMs", "offsetMin", "completedReps", "durationSec", "finished"],
        "session.create"
      );
      if (
        typeof data.sessionId !== "string" ||
        data.sessionId.length < 4 ||
        data.sessionId.length > 128 ||
        !ID_RE.test(data.sessionId)
      ) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "sessionId 格式无效");
      }
      const planTable = getPlanTable(data.planVersion);
      if (!planTable) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "不支持的方案版本");
      }
      const plan = getPlan(planTable, data.planId);
      if (!plan) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "不支持的训练方案");
      }
      if (typeof data.finished !== "boolean") {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "finished 必须为布尔值");
      }
      if (!Number.isInteger(data.completedReps)) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "completedReps 必须为整数");
      }
      if (data.finished === true) {
        if (data.completedReps !== plan.totalReps) {
          throw new ApiError(ERROR_CODES.INVALID_INPUT, `完整训练次数必须等于方案次数 (${plan.totalReps})`);
        }
      } else {
        if (data.completedReps < 1 || data.completedReps >= plan.totalReps) {
          throw new ApiError(ERROR_CODES.INVALID_INPUT, `部分训练次数必须为正整数且小于方案次数 (${plan.totalReps})`);
        }
      }
      if (!Number.isInteger(data.durationSec) || data.durationSec < LIMITS.durationSecMin || data.durationSec > LIMITS.durationSecMax) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "durationSec 超出有效范围");
      }
      if (!Number.isInteger(data.endedAtMs) || data.endedAtMs < LIMITS.minEndedAtMs) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "endedAtMs 时间戳无效");
      }
      if (data.endedAtMs > nowMs + maxFutureSkewMs) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "训练结束时间明显超前，请校准设备时间后重试");
      }
      const offsetMin = validateOffsetMin(data.offsetMin);

      return {
        sessionId: data.sessionId,
        planId: data.planId,
        planVersion: data.planVersion,
        endedAtMs: data.endedAtMs,
        offsetMin,
        completedReps: data.completedReps,
        durationSec: data.durationSec,
        finished: data.finished
      };
    }

    case "history.month": {
      assertAllowedKeys(data, ["month"], "history.month");
      if (!isValidMonth(data.month)) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "月份格式必须为 YYYY-MM");
      }
      return { month: data.month };
    }

    case "history.day": {
      assertAllowedKeys(data, ["dayKey", "cursor", "limit"], "history.day");
      if (!isValidCalendarDate(data.dayKey)) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "日期格式必须为有效 YYYY-MM-DD");
      }
      if (data.cursor !== undefined && (typeof data.cursor !== "string" || data.cursor.length < 1 || data.cursor.length > 1024)) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "cursor 格式无效");
      }
      return {
        dayKey: data.dayKey,
        cursor: data.cursor,
        limit: validatePageLimit(data.limit, config)
      };
    }

    case "preferences.update": {
      assertAllowedKeys(data, ["expectedVersion", "dailyGoalGroups", "defaultPlanId"], "preferences.update");
      if (!Number.isInteger(data.expectedVersion) || data.expectedVersion < 1) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "expectedVersion 必须为正整数");
      }
      if (data.dailyGoalGroups === undefined && data.defaultPlanId === undefined) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "至少提供一个要修改的偏好字段");
      }
      const out = { expectedVersion: data.expectedVersion };
      if (data.dailyGoalGroups !== undefined) {
        if (
          !Number.isInteger(data.dailyGoalGroups) ||
          data.dailyGoalGroups < LIMITS.dailyGoalMin ||
          data.dailyGoalGroups > LIMITS.dailyGoalMax
        ) {
          throw new ApiError(ERROR_CODES.INVALID_INPUT, "dailyGoalGroups 必须在 1 到 8 之间");
        }
        out.dailyGoalGroups = data.dailyGoalGroups;
      }
      if (data.defaultPlanId !== undefined) {
        if (!getPlan(PLANS_BY_VERSION[1], data.defaultPlanId)) {
          throw new ApiError(ERROR_CODES.INVALID_INPUT, "defaultPlanId 不是有效的内置方案");
        }
        out.defaultPlanId = data.defaultPlanId;
      }
      return out;
    }

    case "data.export": {
      assertAllowedKeys(data, ["cursor", "limit"], "data.export");
      if (data.cursor !== undefined && (typeof data.cursor !== "string" || data.cursor.length < 1 || data.cursor.length > 1024)) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "cursor 格式无效");
      }
      return {
        cursor: data.cursor,
        limit: validatePageLimit(data.limit, config)
      };
    }

    case "account.delete": {
      assertAllowedKeys(data, ["confirmed", "operationId"], "account.delete");
      if (data.confirmed !== true) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "必须明确确认删除操作");
      }
      if (
        typeof data.operationId !== "string" ||
        data.operationId.length < 4 ||
        data.operationId.length > 128 ||
        !ID_RE.test(data.operationId)
      ) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "operationId 格式无效");
      }
      return {
        confirmed: true,
        operationId: data.operationId
      };
    }

    case "deletion.status": {
      assertAllowedKeys(data, ["jobId", "receiptToken"], "deletion.status");
      if (typeof data.jobId !== "string" || data.jobId.length < 4 || data.jobId.length > 128) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "jobId 格式无效");
      }
      if (typeof data.receiptToken !== "string" || data.receiptToken.length < 16 || data.receiptToken.length > 1024) {
        throw new ApiError(ERROR_CODES.INVALID_INPUT, "receiptToken 格式无效");
      }
      return {
        jobId: data.jobId,
        receiptToken: data.receiptToken
      };
    }

    default:
      throw new ApiError(ERROR_CODES.INVALID_INPUT, "不支持的业务动作");
  }
}

module.exports = {
  validateEnvelope,
  validateActionPayload,
  isValidCalendarDate,
  isValidMonth
};
