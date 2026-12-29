// 账户云服务层：封装 account.open / account.resume / account.delete / deletion.status。
// 严格遵守未同意不建户原则，并提供代次/会话切换时的迟到响应防护。

var cloud = require("./cloud");
var cloudEnv = require("../config/cloud-env");

var ERROR_CODES = cloudEnv.ERROR_CODES;

function getDefaultOffsetMin() {
  return -new Date().getTimezoneOffset();
}

// 按 (envId, accountId/userId, dataEpoch) 生成隔离命名空间键。
function buildAccountScopeKey(envId, accountId, dataEpoch, category) {
  var segment = category ? String(category) : "scope";
  return (
    cloudEnv.STORAGE_NAMESPACE +
    ":" +
    segment +
    ":" +
    String(envId || "none") +
    ":" +
    String(accountId || "none") +
    ":" +
    String(dataEpoch || "none")
  );
}

function openAccount(params, options) {
  var input = params || {};
  if (input.consented !== true) {
    return Promise.resolve({
      ok: false,
      requestId: cloud.generateRequestId(),
      error: {
        code: ERROR_CODES.CONSENT_REQUIRED,
        message: "开启云端同步前需要先明确同意隐私与同步说明。"
      }
    });
  }
  var payload = {
    consentVersion: input.consentVersion || cloudEnv.CONSENT_VERSION,
    consented: true,
    offsetMin: typeof input.offsetMin === "number" ? Math.round(input.offsetMin) : getDefaultOffsetMin()
  };
  return cloud.callTilemoApi("account.open", payload, options);
}

function resumeAccount(params, options) {
  var input = params || {};
  var payload = {
    offsetMin: typeof input.offsetMin === "number" ? Math.round(input.offsetMin) : getDefaultOffsetMin()
  };
  if (typeof input.lastDataEpoch === "string" && input.lastDataEpoch) {
    payload.lastDataEpoch = input.lastDataEpoch;
  }
  return cloud.callTilemoApi("account.resume", payload, options);
}

function deleteAccount(params, options) {
  var input = params || {};
  if (input.confirmed !== true || !input.operationId) {
    return Promise.resolve({
      ok: false,
      requestId: cloud.generateRequestId(),
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: "删除云端数据需要明确确认并提供操作标识。"
      }
    });
  }
  return cloud.callTilemoApi(
    "account.delete",
    {
      confirmed: true,
      operationId: String(input.operationId)
    },
    options
  );
}

function getDeletionStatus(params, options) {
  var input = params || {};
  if (!input.jobId || !input.receiptToken) {
    return Promise.resolve({
      ok: false,
      requestId: cloud.generateRequestId(),
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: "缺少删除任务编号或回执凭证。"
      }
    });
  }
  return cloud.callTilemoApi(
    "deletion.status",
    {
      jobId: String(input.jobId),
      receiptToken: String(input.receiptToken)
    },
    options
  );
}

module.exports = {
  buildAccountScopeKey: buildAccountScopeKey,
  openAccount: openAccount,
  resumeAccount: resumeAccount,
  deleteAccount: deleteAccount,
  getDeletionStatus: getDeletionStatus
};
