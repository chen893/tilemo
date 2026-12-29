// 持久化待提交队列（Outbox）：
// 1. 存储键按 tilemo:wx:v1:outbox:<envId>:<accountId>:<dataEpoch> 严格隔离；
// 2. 仅存待提交必要字段，确认成功（首次或 duplicate: true）后移除；
// 3. 满存储写盘失败时保留在内存并尝试直接提交；若云端也失败则明确报错，绝不误报成功；
// 4. 严格执行退避策略与错误码处置（ID_CONFLICT/INVALID_INPUT 绝不自动换 sessionId；
//    STALE_EPOCH/ACCOUNT_DELETING 立即停止并隔离旧队列）。

var cloud = require("./cloud");
var cloudEnv = require("../config/cloud-env");
var accountService = require("./account");
var sessionsService = require("./sessions");
var storeLib = require("../lib/store");

var ERROR_CODES = cloudEnv.ERROR_CODES;
var BACKOFF_DELAYS_MS = [2000, 5000, 15000, 60000];
var DEFAULT_FLUSH_CONCURRENCY = 3;

function buildStorageKey(envId, accountId, dataEpoch) {
  return accountService.buildAccountScopeKey(envId, accountId, dataEpoch, "outbox");
}

function defaultScheduleTimer(fn, delayMs) {
  var id = setTimeout(fn, delayMs);
  if (id && typeof id.unref === "function") {
    id.unref();
  }
  return id;
}

function defaultCancelTimer(id) {
  clearTimeout(id);
}

function sanitizeQueueItem(raw) {
  var payload = sessionsService.buildSessionPayload(raw);
  if (!payload) return null;
  return {
    sessionId: payload.sessionId,
    planId: payload.planId,
    planVersion: payload.planVersion,
    endedAtMs: payload.endedAtMs,
    offsetMin: payload.offsetMin,
    completedReps: payload.completedReps,
    durationSec: payload.durationSec,
    finished: payload.finished,
    attempts: typeof raw.attempts === "number" ? raw.attempts : 0,
    status: typeof raw.status === "string" ? raw.status : "pending",
    nextRetryAt: typeof raw.nextRetryAt === "number" ? raw.nextRetryAt : 0,
    lastErrorCode: raw.lastErrorCode || null,
    lastErrorMessage: raw.lastErrorMessage || "",
    lastRequestIdMasked: raw.lastRequestIdMasked || "",
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : Date.now(),
    memoryOnly: !!raw.memoryOnly
  };
}

function cloneItem(item) {
  return Object.assign({}, item);
}

function OutboxManager(options) {
  var opts = options || {};
  this.storage = opts.storage || storeLib.createWxAdapter();
  this.now = typeof opts.now === "function" ? opts.now : function () { return Date.now(); };
  this.scheduleTimer = typeof opts.scheduleTimer === "function" ? opts.scheduleTimer : defaultScheduleTimer;
  this.cancelTimer = typeof opts.cancelTimer === "function" ? opts.cancelTimer : defaultCancelTimer;
  this.onSessionCommitted = typeof opts.onSessionCommitted === "function" ? opts.onSessionCommitted : null;
  this.onAuthBlocked = typeof opts.onAuthBlocked === "function" ? opts.onAuthBlocked : null;
  this.onScopeQuarantined = typeof opts.onScopeQuarantined === "function" ? opts.onScopeQuarantined : null;
  this.onChange = typeof opts.onChange === "function" ? opts.onChange : null;
  this.flushConcurrency =
    typeof opts.flushConcurrency === "number" && opts.flushConcurrency >= 1
      ? Math.floor(opts.flushConcurrency)
      : DEFAULT_FLUSH_CONCURRENCY;

  this.scope = null; // { envId, accountId, dataEpoch, storageKey }
  this.items = [];
  this.syncing = false;
  this.quarantined = false;
  this.retryTimer = null;
  this.scopeGeneration = 0;
}

OutboxManager.prototype.emitChange = function () {
  if (this.onChange) {
    try {
      this.onChange(this.getSnapshot());
    } catch (e) {
      // 忽略监听器异常
    }
  }
};

OutboxManager.prototype.clearRetryTimer = function () {
  if (this.retryTimer !== null && this.retryTimer !== undefined) {
    this.cancelTimer(this.retryTimer);
    this.retryTimer = null;
  }
};

// 按队列中最早的 pending.nextRetryAt 安排下一次前台退避重试；无待退避项则不挂定时器。
OutboxManager.prototype.scheduleNextRetry = function (callOptions) {
  var self = this;
  this.clearRetryTimer();
  if (!this.scope || this.quarantined) return;

  var earliest = 0;
  for (var i = 0; i < this.items.length; i++) {
    var it = this.items[i];
    if (it.status === "pending" && typeof it.nextRetryAt === "number" && it.nextRetryAt > 0) {
      if (!earliest || it.nextRetryAt < earliest) {
        earliest = it.nextRetryAt;
      }
    }
  }
  if (!earliest) return;

  var capturedGen = this.scopeGeneration;
  var delayMs = Math.max(0, earliest - this.now());
  this.retryTimer = this.scheduleTimer(function () {
    self.retryTimer = null;
    if (capturedGen !== self.scopeGeneration || !self.scope || self.quarantined) return;
    self.flush({ force: false, callOptions: callOptions });
  }, delayMs);
};

OutboxManager.prototype.getSnapshot = function () {
  var pendingCount = 0;
  var blockedConflictCount = 0;
  var blockedAuthCount = 0;
  var pausedCount = 0;
  for (var i = 0; i < this.items.length; i++) {
    var st = this.items[i].status;
    if (st === "blocked_conflict") blockedConflictCount++;
    else if (st === "blocked_auth") blockedAuthCount++;
    else if (st === "paused_retry") pausedCount++;
    else pendingCount++;
  }
  return {
    scopeKey: this.scope ? this.scope.storageKey : "",
    syncing: this.syncing,
    quarantined: this.quarantined,
    totalCount: this.items.length,
    pendingCount: pendingCount,
    blockedConflictCount: blockedConflictCount,
    blockedAuthCount: blockedAuthCount,
    pausedCount: pausedCount,
    items: this.items.map(cloneItem)
  };
};

OutboxManager.prototype.loadFromStorage = function (storageKey) {
  try {
    var raw = this.storage.getItem(storageKey);
    if (!raw) return [];
    var parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return [];
    var out = [];
    for (var i = 0; i < parsed.length; i++) {
      var item = sanitizeQueueItem(parsed[i]);
      if (item) {
        item.memoryOnly = false;
        out.push(item);
      }
    }
    return out;
  } catch (e) {
    return [];
  }
};

OutboxManager.prototype.persist = function (options) {
  var opts = options || {};
  var useAsync = !!opts.async;
  if (!this.scope) return { ok: false, error: new Error("未绑定队列作用域") };
  var persistable = [];
  var persistedIds = {};
  for (var i = 0; i < this.items.length; i++) {
    var it = this.items[i];
    persistedIds[it.sessionId] = true;
    persistable.push({
      sessionId: it.sessionId,
      planId: it.planId,
      planVersion: it.planVersion,
      endedAtMs: it.endedAtMs,
      offsetMin: it.offsetMin,
      completedReps: it.completedReps,
      durationSec: it.durationSec,
      finished: it.finished,
      attempts: it.attempts,
      status: it.status,
      nextRetryAt: it.nextRetryAt,
      lastErrorCode: it.lastErrorCode,
      lastErrorMessage: it.lastErrorMessage,
      lastRequestIdMasked: it.lastRequestIdMasked,
      createdAt: it.createdAt
    });
  }
  var self = this;
  var capturedGen = this.scopeGeneration;
  var storageKey = this.scope.storageKey;
  if (useAsync) {
    try {
      var asyncPromise = null;
      if (persistable.length === 0) {
        if (typeof this.storage.removeItemAsync === "function") {
          asyncPromise = this.storage.removeItemAsync(storageKey);
        } else {
          this.storage.removeItem(storageKey);
        }
      } else {
        var serialized = JSON.stringify(persistable);
        if (typeof this.storage.setItemAsync === "function") {
          asyncPromise = this.storage.setItemAsync(storageKey, serialized);
        } else {
          this.storage.setItem(storageKey, serialized);
        }
      }
      if (asyncPromise && typeof asyncPromise.then === "function") {
        var settled = asyncPromise.then(
          function () {
            if (
              capturedGen !== self.scopeGeneration ||
              !self.scope ||
              self.scope.storageKey !== storageKey
            ) {
              return { ok: false, stale: true };
            }
            for (var j = 0; j < self.items.length; j++) {
              if (persistedIds[self.items[j].sessionId]) {
                self.items[j].memoryOnly = false;
              }
            }
            return { ok: true };
          },
          function (err) {
            return { ok: false, error: err };
          }
        );
        return { ok: true, async: true, promise: settled };
      }
      for (var k = 0; k < this.items.length; k++) {
        this.items[k].memoryOnly = false;
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e };
    }
  }
  try {
    if (persistable.length === 0) {
      this.storage.removeItem(storageKey);
    } else {
      this.storage.setItem(storageKey, JSON.stringify(persistable));
    }
    for (var j = 0; j < this.items.length; j++) {
      this.items[j].memoryOnly = false;
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e };
  }
};

// 切换账号 / 环境 / 代次时隔离队列，清空内存态并加载新作用域下的持久化队列。
OutboxManager.prototype.switchScope = function (envId, accountId, dataEpoch) {
  this.clearRetryTimer();
  this.scopeGeneration += 1;
  this.syncing = false;
  this.quarantined = false;

  if (!envId || !accountId || !dataEpoch) {
    this.scope = null;
    this.items = [];
    this.emitChange();
    return;
  }

  var storageKey = buildStorageKey(envId, accountId, dataEpoch);
  this.scope = {
    envId: envId,
    accountId: accountId,
    dataEpoch: dataEpoch,
    storageKey: storageKey
  };
  this.items = this.loadFromStorage(storageKey);
  this.emitChange();
};

// 隔离旧队列（STALE_EPOCH / ACCOUNT_DELETING 时调用）：立即停止上传、清空当前内存队列且不自动重开账户。
OutboxManager.prototype.quarantineCurrentScope = function (reasonCode) {
  this.clearRetryTimer();
  this.scopeGeneration += 1;
  this.syncing = false;
  this.quarantined = true;
  this.items = [];
  this.scope = null;
  this.emitChange();
  if (this.onScopeQuarantined) {
    try {
      this.onScopeQuarantined(reasonCode);
    } catch (e) {
      // 静默
    }
  }
};

OutboxManager.prototype.findIndexBySessionId = function (sessionId) {
  for (var i = 0; i < this.items.length; i++) {
    if (this.items[i].sessionId === sessionId) return i;
  }
  return -1;
};

/**
 * 入队并尝试提交。
 * 满存储时保留在内存并尝试直接提交；若云端也失败，返回明确失败（save_failed），绝不误报成功。
 */
OutboxManager.prototype.enqueueAndSubmit = function (sessionInput, callOptions) {
  var self = this;
  if (!this.scope || this.quarantined) {
    return Promise.resolve({
      ok: false,
      state: "auth_required",
      error: {
        code: ERROR_CODES.AUTH_REQUIRED,
        message: "当前未处于有效云端会话状态。"
      }
    });
  }

  var item = sanitizeQueueItem(sessionInput);
  if (!item) {
    return Promise.resolve({
      ok: false,
      state: "save_failed",
      error: {
        code: ERROR_CODES.INVALID_INPUT,
        message: "训练记录格式无效，无法提交。"
      }
    });
  }

  var existingIdx = this.findIndexBySessionId(item.sessionId);
  if (existingIdx === -1) {
    this.items.push(item);
  } else {
    item = this.items[existingIdx];
  }

  var persisted = this.persist();
  var persistFailed = !persisted.ok;
  if (persistFailed) {
    item.memoryOnly = true;
  }
  this.emitChange();

  return this.submitSingleItem(item, callOptions).then(function (res) {
    if (res.ok) {
      return {
        ok: true,
        state: "saved_cloud",
        duplicate: !!res.data.duplicate,
        day: res.data.day,
        revision: res.data.revision,
        requestId: res.requestId
      };
    }

    var code = res.error && res.error.code;
    // 满存储且云端也失败：绝不能误报「已暂存」或「已保存」
    if (persistFailed) {
      return {
        ok: false,
        state: "save_failed",
        persistFailed: true,
        requestId: res.requestId,
        error: {
          code: code || ERROR_CODES.TEMPORARY,
          message: "本机存储空间不足且云端提交失败，本次记录未能保存，请清理空间或联网后重试。"
        }
      };
    }

    if (code === ERROR_CODES.TEMPORARY || code === ERROR_CODES.RATE_LIMITED) {
      return {
        ok: true,
        state: "queued_offline",
        queued: true,
        requestId: res.requestId,
        error: res.error
      };
    }
    if (code === ERROR_CODES.ID_CONFLICT || code === ERROR_CODES.INVALID_INPUT) {
      return {
        ok: false,
        state: "conflict",
        requestId: res.requestId,
        error: res.error
      };
    }
    if (code === ERROR_CODES.AUTH_REQUIRED || code === ERROR_CODES.CONSENT_REQUIRED) {
      return {
        ok: false,
        state: "auth_required",
        requestId: res.requestId,
        error: res.error
      };
    }
    return {
      ok: false,
      state: "save_failed",
      requestId: res.requestId,
      error: res.error
    };
  });
};

OutboxManager.prototype.submitSingleItem = function (item, callOptions, internalOptions) {
  var self = this;
  var batchOpts = internalOptions || {};
  var deferPersist = !!batchOpts.deferPersist;
  var deferEmit = !!batchOpts.deferEmit;
  var onMutated = typeof batchOpts.onMutated === "function" ? batchOpts.onMutated : null;
  var onBeforeQuarantine =
    typeof batchOpts.onBeforeQuarantine === "function" ? batchOpts.onBeforeQuarantine : null;

  if (!this.scope || this.quarantined) {
    return Promise.resolve({
      ok: false,
      requestId: cloud.generateRequestId(),
      error: {
        code: ERROR_CODES.AUTH_REQUIRED,
        message: "当前云端会话已失效。"
      }
    });
  }

  var capturedGen = this.scopeGeneration;
  var capturedScopeKey = this.scope.storageKey;
  var opts = Object.assign({}, callOptions || {}, {
    dataEpoch: this.scope.dataEpoch
  });

  item.status = "submitting";
  if (!deferEmit) {
    this.emitChange();
  }

  return sessionsService.createSession(item, opts).then(function (res) {
    // 若请求期间已切换账号或代次，丢弃迟到响应，不污染新作用域。
    if (
      capturedGen !== self.scopeGeneration ||
      !self.scope ||
      self.scope.storageKey !== capturedScopeKey
    ) {
      return {
        ok: false,
        stale: true,
        requestId: res.requestId,
        error: {
          code: ERROR_CODES.STALE_EPOCH,
          message: "会话已切换，已忽略过期的云端回执。"
        }
      };
    }

    var idx = self.findIndexBySessionId(item.sessionId);
    if (res.ok) {
      if (idx !== -1) {
        self.items.splice(idx, 1);
        if (deferPersist) {
          if (onMutated) onMutated();
        } else {
          self.persist();
        }
      }
      if (!deferEmit) {
        self.emitChange();
      }
      if (self.onSessionCommitted) {
        try {
          self.onSessionCommitted(res.data, item, { deferEmit: deferEmit });
        } catch (e) {
          // 静默
        }
      }
      return res;
    }

    var err = res.error || { code: ERROR_CODES.TEMPORARY, message: "提交失败" };
    var code = err.code;
    var maskedId = cloud.maskRequestId(res.requestId);

    if (code === ERROR_CODES.STALE_EPOCH || code === ERROR_CODES.ACCOUNT_DELETING) {
      if (onBeforeQuarantine) {
        try {
          onBeforeQuarantine();
        } catch (e) {}
      }
      // 立即停止上传并隔离旧队列，禁止自动重新开户
      self.quarantineCurrentScope(code);
      return res;
    }

    if (idx !== -1) {
      var target = self.items[idx];
      target.lastErrorCode = code;
      target.lastErrorMessage = err.message || "";
      target.lastRequestIdMasked = maskedId;

      if (code === ERROR_CODES.AUTH_REQUIRED || code === ERROR_CODES.CONSENT_REQUIRED) {
        target.status = "blocked_auth";
        target.nextRetryAt = 0;
        if (deferPersist) {
          if (onMutated) onMutated();
        } else {
          self.persist();
        }
        if (!deferEmit) {
          self.emitChange();
        }
        if (self.onAuthBlocked) {
          try {
            self.onAuthBlocked(code, err, { deferEmit: deferEmit });
          } catch (e) {}
        }
        return res;
      }

      if (code === ERROR_CODES.INVALID_INPUT || code === ERROR_CODES.ID_CONFLICT) {
        // 绝不自动换 sessionId，保留待处理项与脱敏 requestId 供重试或明确丢弃
        target.status = "blocked_conflict";
        target.nextRetryAt = 0;
        if (deferPersist) {
          if (onMutated) onMutated();
        } else {
          self.persist();
        }
        if (!deferEmit) {
          self.emitChange();
        }
        return res;
      }

      if (code === ERROR_CODES.TEMPORARY || code === ERROR_CODES.RATE_LIMITED) {
        target.attempts += 1;
        if (typeof err.retryAfterMs === "number" && err.retryAfterMs > 0) {
          target.status = "pending";
          target.nextRetryAt = self.now() + err.retryAfterMs;
        } else if (target.attempts <= BACKOFF_DELAYS_MS.length) {
          target.status = "pending";
          target.nextRetryAt = self.now() + BACKOFF_DELAYS_MS[target.attempts - 1];
        } else {
          // 超过 2s/5s/15s/60s 前台退避后暂停，等待下次前台唤醒或手动重试
          target.status = "paused_retry";
          target.nextRetryAt = 0;
        }
        if (deferPersist) {
          if (onMutated) onMutated();
        } else {
          self.persist();
        }
        if (!deferEmit) {
          self.emitChange();
        }
        if (!self.syncing) {
          self.scheduleNextRetry(callOptions);
        }
        return res;
      }

      target.status = "paused_retry";
      if (deferPersist) {
        if (onMutated) onMutated();
      } else {
        self.persist();
      }
      if (!deferEmit) {
        self.emitChange();
      }
    }

    return res;
  });
};

// 前台补交队列：force=true 时会唤醒 paused_retry 与到期/未到期 pending（以及重新核验后的 blocked_auth）。
// 并发权衡：默认使用有界并发（flushConcurrency=3）将离线补交延迟缩短约 2x-3x，若早先请求触发 TEMPORARY/RATE_LIMITED
// 仍可能有至多 C-1 个已发出请求完成；传入 flushConcurrency=1 可保持严格首个错误即停语义，同时保留批量落盘与合并广播收益。
OutboxManager.prototype.flush = function (options) {
  var self = this;
  var opts = options || {};
  var force = !!opts.force;
  var includeAuthBlocked = !!opts.includeAuthBlocked;
  var rawConcurrency =
    typeof opts.concurrency === "number" && opts.concurrency >= 1
      ? Math.floor(opts.concurrency)
      : this.flushConcurrency;
  var concurrency = Math.max(1, rawConcurrency || DEFAULT_FLUSH_CONCURRENCY);

  if (!this.scope || this.quarantined || this.syncing) {
    return Promise.resolve({
      ok: true,
      flushed: 0,
      remaining: this.items.length
    });
  }

  this.clearRetryTimer();
  this.syncing = true;
  this.emitChange();

  var capturedGen = this.scopeGeneration;
  var flushedCount = 0;
  var nowTs = this.now();
  var dirty = false;

  var candidates = this.items.filter(function (it) {
    if (it.status === "blocked_conflict") return false;
    if (it.status === "blocked_auth") return includeAuthBlocked;
    if (it.status === "paused_retry") return force;
    if (it.status === "pending") {
      return force || !it.nextRetryAt || it.nextRetryAt <= nowTs;
    }
    return false;
  });

  if (force) {
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i].status === "paused_retry" || candidates[i].status === "blocked_auth") {
        candidates[i].status = "pending";
        candidates[i].attempts = 0;
        candidates[i].nextRetryAt = 0;
        dirty = true;
      }
    }
  }

  var stopped = false;
  var nextIndex = 0;
  var workerCount = Math.min(concurrency, candidates.length);

  function persistBatchIfNeeded(useAsync) {
    if (!dirty) return Promise.resolve();
    if (capturedGen !== self.scopeGeneration || !self.scope || self.quarantined) {
      return Promise.resolve();
    }
    dirty = false;
    var persistRes = self.persist({ async: useAsync });
    if (persistRes && persistRes.promise && typeof persistRes.promise.then === "function") {
      return persistRes.promise.then(
        function () {},
        function () {}
      );
    }
    return Promise.resolve();
  }

  function runWorker() {
    if (stopped || capturedGen !== self.scopeGeneration || !self.scope || self.quarantined) {
      return Promise.resolve();
    }
    if (nextIndex >= candidates.length) {
      return Promise.resolve();
    }
    var item = candidates[nextIndex++];
    if (self.findIndexBySessionId(item.sessionId) === -1) {
      return runWorker();
    }
    return self
      .submitSingleItem(item, opts.callOptions, {
        deferPersist: true,
        deferEmit: true,
        onMutated: function () {
          dirty = true;
        },
        onBeforeQuarantine: function () {
          if (dirty && capturedGen === self.scopeGeneration && self.scope && !self.quarantined) {
            dirty = false;
            self.persist();
          }
        }
      })
      .then(function (res) {
        if (res.ok) {
          flushedCount += 1;
        } else {
          var code = res.error && res.error.code;
          if (
            code === ERROR_CODES.AUTH_REQUIRED ||
            code === ERROR_CODES.CONSENT_REQUIRED ||
            code === ERROR_CODES.STALE_EPOCH ||
            code === ERROR_CODES.ACCOUNT_DELETING ||
            code === ERROR_CODES.TEMPORARY ||
            code === ERROR_CODES.RATE_LIMITED
          ) {
            stopped = true;
          }
        }
        return runWorker();
      });
  }

  var workers = [];
  for (var w = 0; w < workerCount; w++) {
    workers.push(runWorker());
  }

  return Promise.all(workers)
    .then(function () {
      return persistBatchIfNeeded(true);
    })
    .then(function () {
      if (capturedGen === self.scopeGeneration) {
        self.syncing = false;
        self.emitChange();
        self.scheduleNextRetry(opts.callOptions);
      }
      return {
        ok: true,
        flushed: flushedCount,
        remaining: self.items.length
      };
    });
};

// 显式重试指定冲突/暂停项（绝不更换 sessionId）。
OutboxManager.prototype.retryItem = function (sessionId, callOptions) {
  var idx = this.findIndexBySessionId(sessionId);
  if (idx === -1) {
    return Promise.resolve({
      ok: false,
      error: { code: ERROR_CODES.NOT_FOUND, message: "未找到指定的待提交记录。" }
    });
  }
  var item = this.items[idx];
  item.status = "pending";
  item.nextRetryAt = 0;
  this.persist();
  this.emitChange();
  return this.submitSingleItem(item, callOptions);
};

// 显式丢弃指定待处理项（例如用户确认放弃冲突记录）。
OutboxManager.prototype.discardItem = function (sessionId) {
  var idx = this.findIndexBySessionId(sessionId);
  if (idx === -1) return false;
  this.items.splice(idx, 1);
  this.persist();
  this.emitChange();
  return true;
};

// 显式丢弃当前作用域全部待提交项（需二次确认后调用）。
OutboxManager.prototype.discardAll = function () {
  var count = this.items.length;
  this.clearRetryTimer();
  this.items = [];
  if (this.scope) {
    this.persist();
  }
  this.emitChange();
  return count;
};

module.exports = {
  BACKOFF_DELAYS_MS: BACKOFF_DELAYS_MS,
  DEFAULT_FLUSH_CONCURRENCY: DEFAULT_FLUSH_CONCURRENCY,
  buildStorageKey: buildStorageKey,
  OutboxManager: OutboxManager
};
