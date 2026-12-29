"use strict";

/**
 * 脱敏日志记录器：仅输出 action、脱敏 requestId、ok、errorCode 与耗时，
 * 严禁打印 openId、userId、appId、凭据、训练明细或完整请求体。
 */

function maskRequestId(requestId) {
  if (typeof requestId !== "string" || requestId.length === 0) return "unknown";
  if (requestId.length <= 6) return "***";
  return requestId.slice(0, 4) + "***" + requestId.slice(-2);
}

function createLogger(sink) {
  const output = typeof sink === "function" ? sink : (entry) => console.log(JSON.stringify(entry));
  return {
    record(info) {
      const entry = {
        action: typeof info.action === "string" ? info.action : "unknown",
        requestId: maskRequestId(info.requestId),
        ok: Boolean(info.ok),
        errorCode: info.errorCode || null,
        durationMs: Number.isFinite(info.durationMs) ? Math.max(0, Math.round(info.durationMs)) : 0
      };
      output(entry);
      return entry;
    }
  };
}

module.exports = {
  maskRequestId,
  createLogger
};
