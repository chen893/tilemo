// 训练与历史云服务层：封装 session.create / history.month / history.day / data.export。
var cloud = require("./cloud");
var cloudEnv = require("../config/cloud-env");

var ERROR_CODES = cloudEnv.ERROR_CODES;

function buildSessionPayload(input) {
  if (!input || typeof input !== "object") return null;
  if (!input.sessionId || !input.planId) return null;
  return {
    sessionId: String(input.sessionId),
    planId: String(input.planId),
    planVersion: typeof input.planVersion === "number" ? Math.round(input.planVersion) : 1,
    endedAtMs: Math.round(Number(input.endedAtMs)),
    offsetMin: Math.round(Number(input.offsetMin)),
    completedReps: Math.round(Number(input.completedReps)),
    durationSec: Math.max(1, Math.round(Number(input.durationSec))),
    finished: !!input.finished
  };
}

function createSession(sessionInput, options) {
  var payload = buildSessionPayload(sessionInput);
  if (
    !payload ||
    !isFinite(payload.endedAtMs) ||
    !isFinite(payload.offsetMin) ||
    !isFinite(payload.completedReps) ||
    payload.completedReps < 1
  ) {
    return Promise.resolve({
      ok: false,
      requestId: cloud.generateRequestId(),
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: "训练记录字段不完整或超出允许范围。"
      }
    });
  }
  return cloud.callTilemoApi("session.create", payload, options);
}

function getMonthHistory(params, options) {
  var input = params || {};
  if (!input.month || !/^\d{4}-\d{2}$/.test(String(input.month))) {
    return Promise.resolve({
      ok: false,
      requestId: cloud.generateRequestId(),
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: "月份格式须为 YYYY-MM。"
      }
    });
  }
  return cloud.callTilemoApi("history.month", { month: String(input.month) }, options);
}

function getDayHistory(params, options) {
  var input = params || {};
  if (!input.dayKey || !/^\d{4}-\d{2}-\d{2}$/.test(String(input.dayKey))) {
    return Promise.resolve({
      ok: false,
      requestId: cloud.generateRequestId(),
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: "日期格式须为 YYYY-MM-DD。"
      }
    });
  }
  var payload = { dayKey: String(input.dayKey) };
  if (typeof input.cursor === "string" && input.cursor) {
    payload.cursor = input.cursor;
  }
  if (typeof input.limit === "number" && input.limit > 0) {
    payload.limit = Math.round(input.limit);
  }
  return cloud.callTilemoApi("history.day", payload, options);
}

function exportData(params, options) {
  var input = params || {};
  var payload = {};
  if (typeof input.cursor === "string" && input.cursor) {
    payload.cursor = input.cursor;
  }
  if (typeof input.limit === "number" && input.limit > 0) {
    payload.limit = Math.round(input.limit);
  }
  return cloud.callTilemoApi("data.export", payload, options);
}

module.exports = {
  buildSessionPayload: buildSessionPayload,
  createSession: createSession,
  getMonthHistory: getMonthHistory,
  getDayHistory: getDayHistory,
  exportData: exportData
};
