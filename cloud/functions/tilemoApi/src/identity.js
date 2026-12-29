"use strict";

const { ApiError } = require("./errors");
const { ERROR_CODES } = require("./constants");

/**
 * 可信身份解析器：
 * 仅接受经微信云开发平台确认的小程序调用来源（可信 appId + openId），
 * 校验 allowedAppIds 白名单；严禁读取客户端传入的 openId / unionId / nickname / userId。
 */
function resolveTrustedIdentity(trustedContext, config) {
  if (!trustedContext || typeof trustedContext !== "object") {
    throw new ApiError(ERROR_CODES.AUTH_REQUIRED, "缺少可信平台身份上下文");
  }

  // 仅允许来自平台可信上下文（如 wx-server-sdk.getWXContext）的小程序身份
  const source = trustedContext.SOURCE || trustedContext.source || "wx_client";
  if (typeof source === "string" && source.startsWith("wx_http")) {
    throw new ApiError(ERROR_CODES.FORBIDDEN, "本期禁止公网 HTTP 调用入口");
  }

  const appId = typeof trustedContext.APPID === "string" ? trustedContext.APPID.trim() : "";
  const openId = typeof trustedContext.OPENID === "string" ? trustedContext.OPENID.trim() : "";

  if (!appId || !openId) {
    throw new ApiError(ERROR_CODES.AUTH_REQUIRED, "缺少可信小程序 AppID 或 OpenID");
  }

  const allowedAppIds = Array.isArray(config && config.allowedAppIds) ? config.allowedAppIds : [];
  if (allowedAppIds.length === 0) {
    throw new ApiError(ERROR_CODES.FORBIDDEN, "服务端未配置允许的小程序 AppID 白名单");
  }
  if (!allowedAppIds.includes(appId)) {
    throw new ApiError(ERROR_CODES.FORBIDDEN, "当前小程序 AppID 不在允许白名单内");
  }

  return Object.freeze({
    provider: "wx_mini",
    appId,
    subject: openId
  });
}

module.exports = {
  resolveTrustedIdentity
};
