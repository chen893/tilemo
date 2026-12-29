// 微信小程序云开发环境映射与启动隔离配置（无真实凭据样板）。
// 严禁在代码中硬编码真实 AppID、EnvId 或密钥；上线前请通过构建注入或替换为受控环境映射。

var PROTOCOL_VERSION = 1;
var STORAGE_NAMESPACE = "tilemo:wx:v1";
var CONSENT_VERSION = "2026-12-v1";
var API_FUNCTION_NAME = "tilemoApi";

var ALLOWED_ACTIONS = [
  "account.open",
  "account.resume",
  "session.create",
  "history.month",
  "history.day",
  "preferences.update",
  "data.export",
  "account.delete",
  "deletion.status"
];

var ACTIONS_REQUIRING_DATA_EPOCH = [
  "session.create",
  "history.month",
  "history.day",
  "preferences.update",
  "data.export",
  "account.delete"
];

var ERROR_CODES = {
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
};

// 固定 develop / trial / release 通道映射样板（占位值默认禁用云读写，防止误连）。
var DEFAULT_ENV_CONFIG = {
  functionName: API_FUNCTION_NAME,
  consentVersion: CONSENT_VERSION,
  channels: {
    develop: {
      envTier: "dev",
      envId: "REPLACE_WITH_DEV_CLOUDBASE_ENV_ID",
      allowedAppIds: ["REPLACE_WITH_MINIPROGRAM_APPID"]
    },
    trial: {
      envTier: "dev",
      envId: "REPLACE_WITH_DEV_CLOUDBASE_ENV_ID",
      allowedAppIds: ["REPLACE_WITH_MINIPROGRAM_APPID"]
    },
    release: {
      envTier: "prod",
      envId: "REPLACE_WITH_PROD_CLOUDBASE_ENV_ID",
      allowedAppIds: ["REPLACE_WITH_MINIPROGRAM_APPID"]
    }
  },
  prodEnvIds: ["REPLACE_WITH_PROD_CLOUDBASE_ENV_ID"]
};

var runtimeEnvConfig = null;

function isPlaceholder(value) {
  if (typeof value !== "string") return true;
  var trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed === "touristappid") return true;
  return trimmed.indexOf("REPLACE_WITH_") === 0;
}

function getEnvConfig() {
  return runtimeEnvConfig || DEFAULT_ENV_CONFIG;
}

// 供构建注入或自动化测试替换环境映射，运行期严禁自动切换环境。
function setRuntimeEnvConfig(config) {
  runtimeEnvConfig = config || null;
}

function resetRuntimeEnvConfig() {
  runtimeEnvConfig = null;
}

function readWxAccountInfo() {
  try {
    if (typeof wx !== "undefined" && typeof wx.getAccountInfoSync === "function") {
      var info = wx.getAccountInfoSync();
      if (info && info.miniProgram) {
        return {
          appId: info.miniProgram.appId || "",
          envVersion: info.miniProgram.envVersion || ""
        };
      }
    }
  } catch (e) {
    // 无法读取账号信息时交由校验逻辑统一禁用云读写
  }
  return { appId: "", envVersion: "" };
}

function makeDisabled(reason, message, envVersion) {
  return {
    ok: false,
    disabled: true,
    envVersion: envVersion || "",
    envId: "",
    appId: "",
    functionName: API_FUNCTION_NAME,
    consentVersion: CONSENT_VERSION,
    error: {
      code: ERROR_CODES.FORBIDDEN,
      message: message,
      details: {
        reason: reason,
        envVersion: envVersion || "unknown"
      }
    }
  };
}

/**
 * 严格校验当前通道与 AppID / EnvId 映射：
 * - 缺少映射、touristappid、占位配置、非白名单 AppID、通道与 EnvId 跨环境错配（如体验包误指生产）时，
 *   一律禁用云读写并返回明确错误，绝不自动切换环境。
 */
function resolveCloudEnv(options) {
  var opts = options || {};
  var cfg = opts.config || getEnvConfig();
  var acct = opts.accountInfo || readWxAccountInfo();
  var appId = typeof acct.appId === "string" ? acct.appId.trim() : "";
  var envVersion = typeof acct.envVersion === "string" ? acct.envVersion.trim() : "";

  if (!appId || appId === "touristappid") {
    return makeDisabled(
      "TOURIST_OR_MISSING_APPID",
      "当前为游客模式或缺少正式小程序 AppID，已禁用云端读写。",
      envVersion
    );
  }
  if (isPlaceholder(appId)) {
    return makeDisabled(
      "PLACEHOLDER_APPID",
      "当前 AppID 为样板占位值，已禁用云端读写。",
      envVersion
    );
  }

  var channels = cfg && cfg.channels ? cfg.channels : null;
  if (!channels || (envVersion !== "develop" && envVersion !== "trial" && envVersion !== "release")) {
    return makeDisabled(
      "INVALID_CHANNEL",
      "无法识别当前小程序运行通道，已禁用云端读写。",
      envVersion
    );
  }

  var mapping = channels[envVersion];
  if (!mapping || typeof mapping !== "object") {
    return makeDisabled(
      "MISSING_CHANNEL_MAPPING",
      "当前通道缺少云环境映射配置，已禁用云端读写。",
      envVersion
    );
  }

  var envId = typeof mapping.envId === "string" ? mapping.envId.trim() : "";
  if (isPlaceholder(envId)) {
    return makeDisabled(
      "MISSING_ENV_ID",
      "当前通道尚未配置有效的云环境 ID，已禁用云端读写。",
      envVersion
    );
  }

  var allowedAppIds = Array.isArray(mapping.allowedAppIds) ? mapping.allowedAppIds : [];
  if (allowedAppIds.indexOf(appId) === -1) {
    return makeDisabled(
      "APPID_NOT_ALLOWED",
      "当前小程序 AppID 不在允许名单内，已禁用云端读写。",
      envVersion
    );
  }

  // 跨环境隔离检查：develop/trial 绝不能指向生产环境；release 绝不能指向非生产环境。
  var releaseEnvId =
    channels.release && typeof channels.release.envId === "string"
      ? channels.release.envId.trim()
      : "";
  var prodEnvIds = Array.isArray(cfg.prodEnvIds) ? cfg.prodEnvIds : [];
  var isProdEnv =
    mapping.envTier === "prod" ||
    (releaseEnvId && !isPlaceholder(releaseEnvId) && envId === releaseEnvId) ||
    prodEnvIds.indexOf(envId) !== -1;

  if ((envVersion === "develop" || envVersion === "trial") && isProdEnv) {
    return makeDisabled(
      "CHANNEL_ENV_MISMATCH",
      "开发版/体验版禁止指向生产云环境，已立即停止云端调用。",
      envVersion
    );
  }

  if (envVersion === "release") {
    var devEnvId =
      channels.develop && typeof channels.develop.envId === "string"
        ? channels.develop.envId.trim()
        : "";
    var trialEnvId =
      channels.trial && typeof channels.trial.envId === "string"
        ? channels.trial.envId.trim()
        : "";
    if (
      mapping.envTier === "dev" ||
      (devEnvId && !isPlaceholder(devEnvId) && envId === devEnvId) ||
      (trialEnvId && !isPlaceholder(trialEnvId) && envId === trialEnvId)
    ) {
      return makeDisabled(
        "CHANNEL_ENV_MISMATCH",
        "正式版禁止指向开发或体验云环境，已立即停止云端调用。",
        envVersion
      );
    }
  }

  return {
    ok: true,
    disabled: false,
    envVersion: envVersion,
    appId: appId,
    envId: envId,
    functionName: (cfg && cfg.functionName) || API_FUNCTION_NAME,
    consentVersion: (cfg && cfg.consentVersion) || CONSENT_VERSION
  };
}

module.exports = {
  PROTOCOL_VERSION: PROTOCOL_VERSION,
  STORAGE_NAMESPACE: STORAGE_NAMESPACE,
  CONSENT_VERSION: CONSENT_VERSION,
  API_FUNCTION_NAME: API_FUNCTION_NAME,
  ALLOWED_ACTIONS: ALLOWED_ACTIONS,
  ACTIONS_REQUIRING_DATA_EPOCH: ACTIONS_REQUIRING_DATA_EPOCH,
  ERROR_CODES: ERROR_CODES,
  DEFAULT_ENV_CONFIG: DEFAULT_ENV_CONFIG,
  getEnvConfig: getEnvConfig,
  setRuntimeEnvConfig: setRuntimeEnvConfig,
  resetRuntimeEnvConfig: resetRuntimeEnvConfig,
  resolveCloudEnv: resolveCloudEnv
};
