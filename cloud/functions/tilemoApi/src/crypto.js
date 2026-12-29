"use strict";

const crypto = require("node:crypto");
const { ApiError } = require("./errors");
const { ERROR_CODES } = require("./constants");

function randomId(prefix) {
  return prefix + "_" + crypto.randomBytes(12).toString("hex");
}

function encodePart(value) {
  return Buffer.from(String(value), "utf8").toString("base64url");
}

function identityDocId(provider, appId, subject) {
  return `id:${provider}:${encodePart(appId)}:${encodePart(subject)}`;
}

function accountDocId(userId) {
  return `acc:${userId}`;
}

function preferenceDocId(userId, dataEpoch) {
  return `pref:${userId}:${dataEpoch}`;
}

function sessionDocId(userId, dataEpoch, sessionId) {
  return `ses:${userId}:${dataEpoch}:${encodePart(sessionId)}`;
}

function dailyStatDocId(userId, dataEpoch, dayKey) {
  return `day:${userId}:${dataEpoch}:${dayKey}`;
}

function deletionJobDocId(userId, dataEpoch) {
  return `del:${userId}:${dataEpoch}`;
}

function signToken(payload, secret, purpose) {
  if (!secret || typeof secret !== "string" || secret.length < 16) {
    throw new ApiError(ERROR_CODES.TEMPORARY, "服务端签名配置未就绪");
  }
  const body = Buffer.from(JSON.stringify({ p: purpose, d: payload }), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyToken(token, secret, expectedPurpose) {
  if (!secret || typeof secret !== "string" || secret.length < 16) {
    throw new ApiError(ERROR_CODES.TEMPORARY, "服务端签名配置未就绪");
  }
  if (typeof token !== "string") {
    throw new ApiError(ERROR_CODES.INVALID_INPUT, "凭证格式无效");
  }
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ApiError(ERROR_CODES.INVALID_INPUT, "凭证格式无效");
  }
  const [body, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  const sigBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new ApiError(ERROR_CODES.FORBIDDEN, "凭证签名校验失败");
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch (_e) {
    throw new ApiError(ERROR_CODES.INVALID_INPUT, "凭证内容无法解析");
  }
  if (!parsed || parsed.p !== expectedPurpose || !parsed.d || typeof parsed.d !== "object") {
    throw new ApiError(ERROR_CODES.FORBIDDEN, "凭证用途不匹配");
  }
  return parsed.d;
}

module.exports = {
  randomId,
  encodePart,
  identityDocId,
  accountDocId,
  preferenceDocId,
  sessionDocId,
  dailyStatDocId,
  deletionJobDocId,
  signToken,
  verifyToken
};
