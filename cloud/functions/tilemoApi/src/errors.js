"use strict";

const { ERROR_CODES } = require("./constants");

class ApiError extends Error {
  constructor(code, message, options) {
    super(message);
    this.name = "ApiError";
    this.code = ERROR_CODES[code] || ERROR_CODES.TEMPORARY;
    const opts = options || {};
    if (opts.details && typeof opts.details === "object") {
      this.details = opts.details;
    }
    if (Number.isInteger(opts.retryAfterMs) && opts.retryAfterMs >= 0) {
      this.retryAfterMs = opts.retryAfterMs;
    }
  }

  toPayload() {
    const err = {
      code: this.code,
      message: this.message
    };
    if (this.retryAfterMs !== undefined) {
      err.retryAfterMs = this.retryAfterMs;
    }
    if (this.details !== undefined) {
      err.details = this.details;
    }
    return err;
  }
}

class TxConflictError extends Error {
  constructor(message) {
    super(message || "事务并发冲突");
    this.name = "TxConflictError";
    this.isTxConflict = true;
  }
}

function isTxConflictError(err) {
  if (!err) return false;
  if (err.isTxConflict) return true;
  const msg = String(err.message || "");
  return /conflict|transaction|writeconflict|aborted/i.test(msg);
}

module.exports = {
  ApiError,
  TxConflictError,
  isTxConflictError
};
