// 账号偏好云服务层：封装 preferences.update（带 expectedVersion 乐观锁与冲突处理）。
var cloud = require("./cloud");
var cloudEnv = require("../config/cloud-env");

var ERROR_CODES = cloudEnv.ERROR_CODES;

function updatePreferences(params, options) {
  var input = params || {};
  if (typeof input.expectedVersion !== "number" || input.expectedVersion < 1) {
    return Promise.resolve({
      ok: false,
      requestId: cloud.generateRequestId(),
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: "缺少有效的偏好版本号 expectedVersion。"
      }
    });
  }

  var payload = {
    expectedVersion: Math.round(input.expectedVersion)
  };
  var hasChange = false;
  if (typeof input.dailyGoalGroups === "number") {
    payload.dailyGoalGroups = Math.round(input.dailyGoalGroups);
    hasChange = true;
  }
  if (typeof input.defaultPlanId === "string" && input.defaultPlanId) {
    payload.defaultPlanId = input.defaultPlanId;
    hasChange = true;
  }
  if (!hasChange) {
    return Promise.resolve({
      ok: false,
      requestId: cloud.generateRequestId(),
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: "未提供需要更新的账号偏好字段。"
      }
    });
  }

  return cloud.callTilemoApi("preferences.update", payload, options).then(function (res) {
    if (!res.ok && res.error && res.error.code === ERROR_CODES.VERSION_CONFLICT) {
      var details = res.error.details || {};
      var latest = details.preferences || details.latest || null;
      return {
        ok: false,
        conflict: true,
        latestPreferences: latest,
        requestId: res.requestId,
        error: res.error
      };
    }
    return res;
  });
}

module.exports = {
  updatePreferences: updatePreferences
};
