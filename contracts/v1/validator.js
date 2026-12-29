"use strict";

/**
 * Tilemo v1 契约与合成样例零依赖校验器。
 * 供自动化测试验证请求/响应信封、错误码、内置方案表与动作字段边界。
 */

const constants = require("./constants.json");
const actionsSchema = require("./actions.schema.json");

const ID_RE = /^[A-Za-z0-9_.-]+$/;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_RE = /^\d{4}-\d{2}$/;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isIntInRange(v, min, max) {
  return Number.isInteger(v) && v >= min && v <= max;
}

function hasOnlyKeys(obj, allowed) {
  const set = new Set(allowed);
  return Object.keys(obj).every((k) => set.has(k));
}

function validateRequestEnvelope(env) {
  const errors = [];
  if (!isPlainObject(env)) {
    return { valid: false, errors: ["请求信封必须为对象"] };
  }
  if (!hasOnlyKeys(env, ["v", "action", "requestId", "dataEpoch", "data"])) {
    errors.push("请求信封包含未允许的字段");
  }
  if (env.v !== constants.protocolVersion) {
    errors.push("协议版本 v 必须为 1");
  }
  if (!constants.actions.includes(env.action)) {
    errors.push("未知的动作 action: " + String(env.action));
  }
  if (typeof env.requestId !== "string" || env.requestId.length < 4 || env.requestId.length > 128 || !ID_RE.test(env.requestId)) {
    errors.push("requestId 格式非法");
  }
  const requiresEpoch = constants.actionsRequiringDataEpoch.includes(env.action);
  if (requiresEpoch) {
    if (typeof env.dataEpoch !== "string" || env.dataEpoch.length < 4 || env.dataEpoch.length > 128 || !ID_RE.test(env.dataEpoch)) {
      errors.push("当前动作必须携带合法的 dataEpoch");
    }
  } else if (env.dataEpoch !== undefined) {
    if (typeof env.dataEpoch !== "string" || env.dataEpoch.length < 4 || env.dataEpoch.length > 128 || !ID_RE.test(env.dataEpoch)) {
      errors.push("可选 dataEpoch 格式非法");
    }
  }
  if (!isPlainObject(env.data)) {
    errors.push("请求载荷 data 必须为对象");
  } else if (constants.actions.includes(env.action)) {
    errors.push(...validateActionRequest(env.action, env.data));
  }
  return { valid: errors.length === 0, errors };
}

function validateActionRequest(action, data) {
  const errors = [];
  const planTable = constants.plans["1"];
  const { limits } = constants;

  switch (action) {
    case "account.open":
      if (!hasOnlyKeys(data, ["consentVersion", "consented", "offsetMin"])) {
        errors.push("account.open 包含未允许字段");
      }
      if (typeof data.consentVersion !== "string" || data.consentVersion.length < 1 || data.consentVersion.length > 64) {
        errors.push("consentVersion 非法");
      }
      if (data.consented !== true) {
        errors.push("consented 必须为 true");
      }
      if (!isIntInRange(data.offsetMin, limits.offsetMinMin, limits.offsetMinMax)) {
        errors.push("offsetMin 越界");
      }
      break;

    case "account.resume":
      if (!hasOnlyKeys(data, ["offsetMin", "lastDataEpoch"])) {
        errors.push("account.resume 包含未允许字段");
      }
      if (!isIntInRange(data.offsetMin, limits.offsetMinMin, limits.offsetMinMax)) {
        errors.push("offsetMin 越界");
      }
      if (data.lastDataEpoch !== undefined && (typeof data.lastDataEpoch !== "string" || data.lastDataEpoch.length < 4)) {
        errors.push("lastDataEpoch 非法");
      }
      break;

    case "session.create": {
      if (!hasOnlyKeys(data, ["sessionId", "planId", "planVersion", "endedAtMs", "offsetMin", "completedReps", "durationSec", "finished"])) {
        errors.push("session.create 包含未允许字段");
      }
      if (typeof data.sessionId !== "string" || data.sessionId.length < 4 || data.sessionId.length > 128 || !ID_RE.test(data.sessionId)) {
        errors.push("sessionId 非法");
      }
      if (data.planVersion !== 1 || typeof data.planId !== "string" || !hasOwn(planTable, data.planId)) {
        errors.push("方案或方案版本非法");
      } else {
        const totalReps = planTable[data.planId].totalReps;
        if (typeof data.finished !== "boolean") {
          errors.push("finished 必须为布尔值");
        } else if (data.finished === true && data.completedReps !== totalReps) {
          errors.push("完整训练次数必须等于方案次数");
        } else if (data.finished === false && !isIntInRange(data.completedReps, 1, totalReps - 1)) {
          errors.push("部分训练次数必须为正且小于方案次数");
        }
      }
      if (!Number.isInteger(data.endedAtMs) || data.endedAtMs < limits.minEndedAtMs) {
        errors.push("endedAtMs 非法");
      }
      if (!isIntInRange(data.offsetMin, limits.offsetMinMin, limits.offsetMinMax)) {
        errors.push("offsetMin 越界");
      }
      if (!isIntInRange(data.durationSec, limits.durationSecMin, limits.durationSecMax)) {
        errors.push("durationSec 越界");
      }
      break;
    }

    case "history.month":
      if (!hasOnlyKeys(data, ["month"]) || typeof data.month !== "string" || !MONTH_KEY_RE.test(data.month)) {
        errors.push("history.month 参数非法");
      }
      break;

    case "history.day":
      if (!hasOnlyKeys(data, ["dayKey", "cursor", "limit"])) {
        errors.push("history.day 包含未允许字段");
      }
      if (typeof data.dayKey !== "string" || !DAY_KEY_RE.test(data.dayKey)) {
        errors.push("dayKey 格式非法");
      }
      if (data.limit !== undefined && !isIntInRange(data.limit, 1, constants.defaults.maxPageLimit)) {
        errors.push("limit 越界");
      }
      if (data.cursor !== undefined && (typeof data.cursor !== "string" || data.cursor.length < 1)) {
        errors.push("cursor 非法");
      }
      break;

    case "preferences.update":
      if (!hasOnlyKeys(data, ["expectedVersion", "dailyGoalGroups", "defaultPlanId"])) {
        errors.push("preferences.update 包含未允许字段");
      }
      if (!Number.isInteger(data.expectedVersion) || data.expectedVersion < 1) {
        errors.push("expectedVersion 非法");
      }
      if (data.dailyGoalGroups === undefined && data.defaultPlanId === undefined) {
        errors.push("至少需要提供一个可修改偏好字段");
      }
      if (data.dailyGoalGroups !== undefined && !isIntInRange(data.dailyGoalGroups, limits.dailyGoalMin, limits.dailyGoalMax)) {
        errors.push("dailyGoalGroups 越界");
      }
      if (data.defaultPlanId !== undefined && (typeof data.defaultPlanId !== "string" || !hasOwn(planTable, data.defaultPlanId))) {
        errors.push("defaultPlanId 非法");
      }
      break;

    case "data.export":
      if (!hasOnlyKeys(data, ["cursor", "limit"])) {
        errors.push("data.export 包含未允许字段");
      }
      if (data.limit !== undefined && !isIntInRange(data.limit, 1, constants.defaults.maxPageLimit)) {
        errors.push("limit 越界");
      }
      if (data.cursor !== undefined && (typeof data.cursor !== "string" || data.cursor.length < 1)) {
        errors.push("cursor 非法");
      }
      break;

    case "account.delete":
      if (!hasOnlyKeys(data, ["confirmed", "operationId"])) {
        errors.push("account.delete 包含未允许字段");
      }
      if (data.confirmed !== true) {
        errors.push("confirmed 必须为 true");
      }
      if (typeof data.operationId !== "string" || data.operationId.length < 4 || !ID_RE.test(data.operationId)) {
        errors.push("operationId 非法");
      }
      break;

    case "deletion.status":
      if (!hasOnlyKeys(data, ["jobId", "receiptToken"])) {
        errors.push("deletion.status 包含未允许字段");
      }
      if (typeof data.jobId !== "string" || data.jobId.length < 4) {
        errors.push("jobId 非法");
      }
      if (typeof data.receiptToken !== "string" || data.receiptToken.length < 16) {
        errors.push("receiptToken 非法");
      }
      break;

    default:
      errors.push("未支持的动作: " + String(action));
  }

  return errors;
}

function validateResponseEnvelope(res, action) {
  const errors = [];
  if (!isPlainObject(res)) {
    return { valid: false, errors: ["响应信封必须为对象"] };
  }
  if (typeof res.ok !== "boolean") {
    errors.push("ok 必须为布尔值");
  }
  if (typeof res.requestId !== "string" || res.requestId.length < 1) {
    errors.push("requestId 必须为非空字符串");
  }
  if (res.ok === true) {
    if (!hasOnlyKeys(res, ["ok", "requestId", "data"]) || !isPlainObject(res.data)) {
      errors.push("成功响应必须仅含 ok、requestId、data 对象");
    } else if (action && actionsSchema.actions[action]) {
      const required = actionsSchema.actions[action].response.required || [];
      for (const field of required) {
        if (!(field in res.data)) {
          errors.push(action + " 成功响应缺少必填字段: " + field);
        }
      }
    }
  } else if (res.ok === false) {
    if (!hasOnlyKeys(res, ["ok", "requestId", "error"]) || !isPlainObject(res.error)) {
      errors.push("错误响应必须仅含 ok、requestId、error 对象");
    } else {
      if (!constants.errorCodes.includes(res.error.code)) {
        errors.push("未知错误码: " + String(res.error.code));
      }
      if (typeof res.error.message !== "string" || res.error.message.length < 1) {
        errors.push("错误响应 message 必须为非空字符串");
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

module.exports = {
  constants,
  actionsSchema,
  validateRequestEnvelope,
  validateActionRequest,
  validateResponseEnvelope
};
