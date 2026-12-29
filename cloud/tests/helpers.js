"use strict";

/**
 * 自动化合成测试辅助工具（仅使用合成数据与内存事务替身，不含任何真实凭据）。
 */

const { MemoryDb } = require("../functions/tilemoApi/src/repository/memory-db");
const { createHandler } = require("../functions/tilemoApi/src/handler");
const { createLogger } = require("../functions/tilemoApi/src/logger");
const { createCleanupRunner } = require("../functions/tilemoCleanup/src/cleanup");

const TEST_APP_ID = "wx_syn_test_appid_001";
const OTHER_APP_ID = "wx_syn_untrusted_appid_999";
const TEST_HMAC_SECRET = "syn_local_test_only_hmac_secret_32bytes_min";

function makeWxContext(openId, appId) {
  return {
    APPID: appId !== undefined ? appId : TEST_APP_ID,
    OPENID: openId,
    SOURCE: "wx_client"
  };
}

function createTestEnv(options) {
  const opts = options || {};
  const db = new MemoryDb();
  let currentNowMs = typeof opts.initialNowMs === "number" ? opts.initialNowMs : Date.UTC(2026, 11, 29, 2, 0, 0);
  const logs = [];

  const config = Object.assign(
    {
      allowedAppIds: [TEST_APP_ID],
      consentVersion: "2026-12-v1",
      defaultPageLimit: 30,
      maxPageLimit: 100,
      maxFutureSkewMs: 300000,
      txMaxRetries: 4,
      deletionReceiptTtlMs: 604800000,
      tokenHmacSecret: TEST_HMAC_SECRET,
      writesDisabled: false,
      readsAndExportDisabled: false
    },
    opts.config || {}
  );

  const logger = createLogger((entry) => logs.push(entry));
  const nowFn = () => currentNowMs;

  const callApi = createHandler({ db, config, logger, nowFn });
  const runCleanup = createCleanupRunner({
    db,
    batchSize: opts.cleanupBatchSize || 2,
    nowFn
  });

  return {
    db,
    config,
    logs,
    callApi,
    runCleanup,
    getNow: () => currentNowMs,
    setNow: (ms) => {
      currentNowMs = ms;
    },
    advanceNow: (deltaMs) => {
      currentNowMs += deltaMs;
    }
  };
}

module.exports = {
  TEST_APP_ID,
  OTHER_APP_ID,
  TEST_HMAC_SECRET,
  makeWxContext,
  createTestEnv
};
