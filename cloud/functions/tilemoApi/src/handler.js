"use strict";

const { ERROR_CODES } = require("./constants");
const { ApiError } = require("./errors");
const { createLogger } = require("./logger");
const { resolveTrustedIdentity } = require("./identity");
const { validateEnvelope, validateActionPayload } = require("./validator");
const { TilemoService } = require("./service");

/**
 * 创建 tilemoApi 统一请求处理器（便于云函数入口与本地合成测试共享同一主链路）。
 */
function createHandler({ db, config, logger, nowFn }) {
  const log = logger || createLogger();
  const now = typeof nowFn === "function" ? nowFn : () => Date.now();
  const service = new TilemoService({ db, config, nowFn: now });

  return async function handleRequest(event, trustedContext) {
    const startedAt = now();
    const rawRequestId = event && typeof event.requestId === "string" && event.requestId.trim()
      ? event.requestId.trim()
      : "unknown";
    const rawAction = event && typeof event.action === "string" ? event.action : "unknown";

    try {
      const identity = resolveTrustedIdentity(trustedContext, config);
      const envelope = validateEnvelope(event);
      const payload = validateActionPayload(envelope.action, envelope.data, {
        nowMs: now(),
        config
      });
      service.assertDegradationAllowed(envelope.action);

      let data;
      switch (envelope.action) {
        case "account.open":
          data = await service.accountOpen(identity, payload);
          break;
        case "account.resume":
          data = await service.accountResume(identity, payload);
          break;
        case "session.create":
          data = await service.sessionCreate(identity, envelope.dataEpoch, payload);
          break;
        case "history.month":
          data = await service.historyMonth(identity, envelope.dataEpoch, payload);
          break;
        case "history.day":
          data = await service.historyDay(identity, envelope.dataEpoch, payload);
          break;
        case "preferences.update":
          data = await service.preferencesUpdate(identity, envelope.dataEpoch, payload);
          break;
        case "data.export":
          data = await service.dataExport(identity, envelope.dataEpoch, payload);
          break;
        case "account.delete":
          data = await service.accountDelete(identity, envelope.dataEpoch, payload);
          break;
        case "deletion.status":
          data = await service.deletionStatus(identity, payload);
          break;
        default:
          throw new ApiError(ERROR_CODES.INVALID_INPUT, "不支持的业务动作");
      }

      log.record({
        action: envelope.action,
        requestId: envelope.requestId,
        ok: true,
        errorCode: null,
        durationMs: now() - startedAt
      });

      return {
        ok: true,
        requestId: envelope.requestId,
        data
      };
    } catch (err) {
      const apiErr =
        err instanceof ApiError
          ? err
          : new ApiError(ERROR_CODES.TEMPORARY, "服务暂时不可用，请稍后重试");

      log.record({
        action: rawAction,
        requestId: rawRequestId,
        ok: false,
        errorCode: apiErr.code,
        durationMs: now() - startedAt
      });

      return {
        ok: false,
        requestId: rawRequestId,
        error: apiErr.toPayload()
      };
    }
  };
}

module.exports = {
  createHandler
};
