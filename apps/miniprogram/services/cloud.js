// 统一云函数调用入口：严格对齐 v1 契约信封、错误归一化、环境校验与脱敏诊断。
var cloudEnv = require("../config/cloud-env");

var ERROR_CODES = cloudEnv.ERROR_CODES;
var VALID_ERROR_CODE_SET = {};
Object.keys(ERROR_CODES).forEach(function (k) {
  VALID_ERROR_CODE_SET[ERROR_CODES[k]] = true;
});

var customTransport = null;
var initializedEnvId = "";
var requestSeq = 0;
var diagnosticLogs = [];
var MAX_DIAGNOSTIC_LOGS = 50;

function generateRequestId() {
  requestSeq += 1;
  var rand = Math.floor(Math.random() * 0x100000000).toString(36);
  return "req_" + Date.now().toString(36) + "_" + requestSeq.toString(36) + "_" + rand;
}

// 脱敏 requestId，仅保留前缀与尾 4 位，便于排障且不暴露完整追踪串。
function maskRequestId(requestId) {
  if (typeof requestId !== "string" || !requestId) return "req_****";
  if (requestId.length <= 8) return requestId.slice(0, 2) + "****";
  return requestId.slice(0, 6) + "..." + requestId.slice(-4);
}

function recordDiagnostic(entry) {
  diagnosticLogs.push(entry);
  if (diagnosticLogs.length > MAX_DIAGNOSTIC_LOGS) {
    diagnosticLogs.shift();
  }
}

function getDiagnosticLogs() {
  return diagnosticLogs.slice();
}

function clearDiagnosticLogs() {
  diagnosticLogs.length = 0;
}

function setTransport(fn) {
  customTransport = typeof fn === "function" ? fn : null;
}

function resetTransport() {
  customTransport = null;
  initializedEnvId = "";
}

function ensureWxCloudReady(envId) {
  if (typeof wx === "undefined" || !wx.cloud || typeof wx.cloud.callFunction !== "function") {
    return {
      ok: false,
      error: {
        code: ERROR_CODES.TEMPORARY,
        message: "当前基础库暂不支持云开发调用，请稍后重试。"
      }
    };
  }
  if (initializedEnvId !== envId) {
    if (typeof wx.cloud.init === "function") {
      wx.cloud.init({ env: envId, traceUser: false });
    }
    initializedEnvId = envId;
  }
  return { ok: true };
}

function normalizeError(rawError, fallbackMessage) {
  if (rawError && typeof rawError === "object") {
    if (typeof rawError.code === "string" && VALID_ERROR_CODE_SET[rawError.code]) {
      var normalized = {
        code: rawError.code,
        message: typeof rawError.message === "string" && rawError.message
          ? rawError.message
          : fallbackMessage || "请求失败，请稍后重试。"
      };
      if (typeof rawError.retryAfterMs === "number" && rawError.retryAfterMs >= 0) {
        normalized.retryAfterMs = Math.round(rawError.retryAfterMs);
      }
      if (rawError.details && typeof rawError.details === "object") {
        normalized.details = rawError.details;
      }
      return normalized;
    }
    var msg = rawError.errMsg || rawError.message || "";
    if (/timeout|timed out|ETIMEDOUT/i.test(msg)) {
      return {
        code: ERROR_CODES.TEMPORARY,
        message: "网络请求超时，请检查网络后重试。"
      };
    }
    if (/network|offline|fail|ECONN|ENET/i.test(msg)) {
      return {
        code: ERROR_CODES.TEMPORARY,
        message: "网络连接不可用，请稍后重试。"
      };
    }
  }
  return {
    code: ERROR_CODES.TEMPORARY,
    message: fallbackMessage || "云端服务暂时不可用，请稍后重试。"
  };
}

function defaultTransport(callParams) {
  var ready = ensureWxCloudReady(callParams.envId);
  if (!ready.ok) {
    return Promise.resolve({
      ok: false,
      requestId: callParams.envelope.requestId,
      error: ready.error
    });
  }
  return new Promise(function (resolve) {
    try {
      var ret = wx.cloud.callFunction({
        name: callParams.functionName,
        data: callParams.envelope,
        success: function (res) {
          resolve(res && res.result ? res.result : res);
        },
        fail: function (err) {
          resolve({
            ok: false,
            requestId: callParams.envelope.requestId,
            error: normalizeError(err)
          });
        }
      });
      if (ret && typeof ret.then === "function") {
        ret.then(
          function (res) {
            resolve(res && res.result ? res.result : res);
          },
          function (err) {
            resolve({
              ok: false,
              requestId: callParams.envelope.requestId,
              error: normalizeError(err)
            });
          }
        );
      }
    } catch (err) {
      resolve({
        ok: false,
        requestId: callParams.envelope.requestId,
        error: normalizeError(err)
      });
    }
  });
}

/**
 * 单一 tilemoApi 调用入口。
 * options: { dataEpoch?, requestId?, envOverride?, transport? }
 */
function callTilemoApi(action, data, options) {
  var opts = options || {};
  var requestId = opts.requestId || generateRequestId();
  var startedAt = Date.now();

  if (cloudEnv.ALLOWED_ACTIONS.indexOf(action) === -1) {
    var invalidActionRes = {
      ok: false,
      requestId: requestId,
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: "不支持的业务动作。"
      }
    };
    recordDiagnostic({
      action: String(action || ""),
      requestIdMasked: maskRequestId(requestId),
      ok: false,
      errorCode: ERROR_CODES.INVALID_INPUT,
      durationMs: Date.now() - startedAt
    });
    return Promise.resolve(invalidActionRes);
  }

  var env = cloudEnv.resolveCloudEnv(opts.envOverride);
  if (!env.ok) {
    recordDiagnostic({
      action: action,
      requestIdMasked: maskRequestId(requestId),
      ok: false,
      errorCode: env.error.code,
      reason: env.error.details && env.error.details.reason,
      durationMs: Date.now() - startedAt
    });
    return Promise.resolve({
      ok: false,
      requestId: requestId,
      error: env.error
    });
  }

  var requiresEpoch = cloudEnv.ACTIONS_REQUIRING_DATA_EPOCH.indexOf(action) !== -1;
  if (requiresEpoch && (!opts.dataEpoch || typeof opts.dataEpoch !== "string")) {
    recordDiagnostic({
      action: action,
      requestIdMasked: maskRequestId(requestId),
      ok: false,
      errorCode: ERROR_CODES.AUTH_REQUIRED,
      durationMs: Date.now() - startedAt
    });
    return Promise.resolve({
      ok: false,
      requestId: requestId,
      error: {
        code: ERROR_CODES.AUTH_REQUIRED,
        message: "尚未完成身份核验，请先核验账号状态。"
      }
    });
  }

  var envelope = {
    v: cloudEnv.PROTOCOL_VERSION,
    action: action,
    requestId: requestId,
    data: data && typeof data === "object" ? data : {}
  };
  if (opts.dataEpoch) {
    envelope.dataEpoch = opts.dataEpoch;
  }

  var transport = opts.transport || customTransport || defaultTransport;

  return Promise.resolve()
    .then(function () {
      return transport({
        envId: env.envId,
        envVersion: env.envVersion,
        appId: env.appId,
        functionName: env.functionName,
        envelope: envelope
      });
    })
    .then(
      function (rawRes) {
        var durationMs = Date.now() - startedAt;
        if (rawRes && rawRes.ok === true && rawRes.data && typeof rawRes.data === "object") {
          var okRes = {
            ok: true,
            requestId: rawRes.requestId || requestId,
            data: rawRes.data
          };
          recordDiagnostic({
            action: action,
            requestIdMasked: maskRequestId(okRes.requestId),
            ok: true,
            errorCode: null,
            durationMs: durationMs
          });
          return okRes;
        }
        var errObj = normalizeError(rawRes && rawRes.error);
        var failRes = {
          ok: false,
          requestId: (rawRes && rawRes.requestId) || requestId,
          error: errObj
        };
        recordDiagnostic({
          action: action,
          requestIdMasked: maskRequestId(failRes.requestId),
          ok: false,
          errorCode: errObj.code,
          durationMs: durationMs
        });
        return failRes;
      },
      function (err) {
        var durationMs = Date.now() - startedAt;
        var errObj = normalizeError(err);
        recordDiagnostic({
          action: action,
          requestIdMasked: maskRequestId(requestId),
          ok: false,
          errorCode: errObj.code,
          durationMs: durationMs
        });
        return {
          ok: false,
          requestId: requestId,
          error: errObj
        };
      }
    );
}

module.exports = {
  callTilemoApi: callTilemoApi,
  generateRequestId: generateRequestId,
  maskRequestId: maskRequestId,
  normalizeError: normalizeError,
  setTransport: setTransport,
  resetTransport: resetTransport,
  getDiagnosticLogs: getDiagnosticLogs,
  clearDiagnosticLogs: clearDiagnosticLogs
};
