"use strict";

/**
 * 运行时配置解析（仅从环境变量或测试注入读取，严禁硬编码真实密钥或正式 AppID）。
 */

function parseCsv(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseIntOr(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function parseBool(raw, fallback) {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return fallback;
}

function loadConfig(overrides) {
  const env = process.env || {};
  const base = {
    allowedAppIds: parseCsv(env.TILEMO_ALLOWED_APPIDS),
    consentVersion: env.TILEMO_CONSENT_VERSION || "2026-12-v1",
    defaultPageLimit: parseIntOr(env.TILEMO_DEFAULT_PAGE_LIMIT, 30),
    maxPageLimit: parseIntOr(env.TILEMO_MAX_PAGE_LIMIT, 100),
    maxFutureSkewMs: parseIntOr(env.TILEMO_MAX_FUTURE_SKEW_MS, 300000),
    txMaxRetries: parseIntOr(env.TILEMO_TX_MAX_RETRIES, 4),
    deletionReceiptTtlMs: parseIntOr(env.TILEMO_DELETION_RECEIPT_TTL_MS, 604800000),
    tokenHmacSecret: env.TILEMO_TOKEN_HMAC_SECRET || "",
    writesDisabled: parseBool(env.TILEMO_WRITES_DISABLED, false),
    readsAndExportDisabled: parseBool(env.TILEMO_READS_AND_EXPORT_DISABLED, false)
  };
  return Object.assign({}, base, overrides || {});
}

module.exports = {
  loadConfig
};
