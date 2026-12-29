// 可订阅状态容器（P2）：
// 集中管理账户状态（未开启/加载中/已开启/删除中/核验失败）、云端摘要、月历/日明细内存缓存、
// 待提交队列状态、隐私遮蔽标志与换账号/换代次清理；同时提供向后兼容的 store 视图供现有页面渲染。

var storeLib = require("../lib/store");
var core = require("../lib/core");
var cloudEnv = require("../config/cloud-env");
var accountService = require("../services/account");
var sessionsService = require("../services/sessions");
var preferencesService = require("../services/preferences");
var outboxLib = require("../services/outbox");

var ERROR_CODES = cloudEnv.ERROR_CODES;
var K_SESSION_META = cloudEnv.STORAGE_NAMESPACE + ":session_meta";
var K_PENDING_DELETION = cloudEnv.STORAGE_NAMESPACE + ":pending_deletion";
var K_DELETION_RECEIPT = cloudEnv.STORAGE_NAMESPACE + ":deletion_receipt";

function readJsonKey(adapter, key) {
  try {
    var raw = adapter.getItem(key);
    if (!raw) return null;
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch (e) {
    return null;
  }
}

function writeJsonKey(adapter, key, val) {
  try {
    if (!val) {
      adapter.removeItem(key);
    } else {
      adapter.setItem(key, JSON.stringify(val));
    }
  } catch (e) {
    // 元数据写盘失败不阻断内存态运行
  }
}

function readPendingDeletion(adapter) {
  var parsed = readJsonKey(adapter, K_PENDING_DELETION);
  if (!parsed || !parsed.operationId || !parsed.accountId) return null;
  return parsed;
}

function writePendingDeletion(adapter, val) {
  writeJsonKey(adapter, K_PENDING_DELETION, val);
}

function readDeletionReceipt(adapter) {
  var parsed = readJsonKey(adapter, K_DELETION_RECEIPT);
  if (!parsed || !parsed.jobId) return null;
  return parsed;
}

function writeDeletionReceipt(adapter, val) {
  writeJsonKey(adapter, K_DELETION_RECEIPT, val);
}

function generateOperationId() {
  var rand = Math.floor(Math.random() * 0x100000000).toString(36);
  return "del_" + Date.now().toString(36) + "_" + rand;
}

function createEmptySummary(goalGroups) {
  return {
    today: {
      dayKey: core.todayKey(),
      goalGroups: goalGroups || 3,
      completedCount: 0,
      partialCount: 0,
      revision: 0
    },
    streak: {
      current: 0,
      longest: 0
    },
    totals: {
      totalDays: 0,
      completedSessions: 0,
      partialSessions: 0,
      metDays: 0
    }
  };
}

function readSessionMeta(adapter) {
  try {
    var raw = adapter.getItem(K_SESSION_META);
    if (!raw) return null;
    var parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!parsed || parsed.hasConsented !== true) return null;
    return parsed;
  } catch (e) {
    return null;
  }
}

function writeSessionMeta(adapter, meta) {
  try {
    if (!meta) {
      adapter.removeItem(K_SESSION_META);
    } else {
      adapter.setItem(K_SESSION_META, JSON.stringify(meta));
    }
  } catch (e) {
    // 元数据写盘失败不阻断内存态运行
  }
}

function compareDaySessions(a, b) {
  var aEnded = a && typeof a.endedAtMs === "number" ? a.endedAtMs : 0;
  var bEnded = b && typeof b.endedAtMs === "number" ? b.endedAtMs : 0;
  if (aEnded !== bEnded) return aEnded - bEnded;
  var aId = a && typeof a.sessionId === "string" ? a.sessionId : "";
  var bId = b && typeof b.sessionId === "string" ? b.sessionId : "";
  if (aId < bId) return -1;
  if (aId > bId) return 1;
  return 0;
}

function getDaySummaryRevision(day, fallbackRev) {
  if (day && typeof day.revision === "number") return day.revision;
  if (typeof fallbackRev === "number") return fallbackRev;
  return 0;
}

function shouldReplaceDaySummary(existingDay, incomingDay, fallbackRev) {
  if (!existingDay) return true;
  var existingRev = typeof existingDay.revision === "number" ? existingDay.revision : -1;
  var incomingRev = getDaySummaryRevision(incomingDay, fallbackRev);
  return incomingRev >= existingRev;
}

function AppStoreContainer(options) {
  var opts = options || {};
  this.adapter = opts.adapter || storeLib.createWxAdapter();
  this.deviceStore = new storeLib.DeviceStore(this.adapter);
  this.listeners = [];
  this.sessionGeneration = 0;
  this._verifyOnShowPromise = null;

  var self = this;
  this.outbox = new outboxLib.OutboxManager({
    storage: opts.outboxStorage,
    now: opts.now,
    flushConcurrency: opts.flushConcurrency,
    onChange: function (snap) {
      self.state.outbox = snap;
      self.emit();
    },
    onSessionCommitted: function (data, item, commitOpts) {
      self._applyCommittedSession(data, item, commitOpts);
    },
    onAuthBlocked: function (code, err, authOpts) {
      self.state.accountStatus = code === ERROR_CODES.CONSENT_REQUIRED ? "idle" : "auth_failed";
      self.state.lastError = err;
      if (!(authOpts && authOpts.deferEmit)) {
        self.emit();
      }
    },
    onScopeQuarantined: function (reasonCode) {
      self._handleScopeQuarantined(reasonCode);
    }
  });

  this._initState();
  this._facade = this._createCompatFacade();
}

AppStoreContainer.prototype._initState = function () {
  var devicePrefs = this.deviceStore.getDevicePrefs();
  var envStatus = cloudEnv.resolveCloudEnv();
  var pendingDeletion = readPendingDeletion(this.adapter);
  var deletionReceipt = readDeletionReceipt(this.adapter);
  var initialStatus = "idle";
  if (pendingDeletion) {
    initialStatus = "deletion_pending_offline";
  } else if (deletionReceipt && deletionReceipt.state && deletionReceipt.state !== "completed") {
    initialStatus = "deleting";
  }
  this.state = {
    accountStatus: initialStatus, // idle(未开启) | loading(加载中) | active(已开启) | deleting(删除中) | deletion_pending_offline(待联网删除) | auth_failed(核验失败)
    envStatus: envStatus,
    account: null, // { accountId, dataEpoch, status, consentVersion, revision, envId }
    preferences: Object.assign({}, storeLib.DEFAULT_ACCOUNT_PREFS),
    devicePrefs: devicePrefs,
    summary: createEmptySummary(storeLib.DEFAULT_ACCOUNT_PREFS.dailyGoalGroups),
    monthCache: {}, // monthKey -> { revision, daysByKey }
    dayCache: {}, // dayKey -> { day, items, nextCursor }
    outbox: this.outbox.getSnapshot(),
    historyMasked: false,
    deletion: deletionReceipt,
    pendingDeletion: pendingDeletion,
    lastSyncAt: 0,
    lastError: null
  };
};

AppStoreContainer.prototype.subscribe = function (listener) {
  var self = this;
  if (typeof listener !== "function") return function () {};
  this.listeners.push(listener);
  try {
    listener(this.getState());
  } catch (e) {}
  return function () {
    var idx = self.listeners.indexOf(listener);
    if (idx !== -1) self.listeners.splice(idx, 1);
  };
};

AppStoreContainer.prototype.emit = function () {
  var snap = this.getState();
  var list = this.listeners.slice();
  for (var i = 0; i < list.length; i++) {
    try {
      list[i](snap);
    } catch (e) {
      // 单个页面监听异常不影响其它订阅者
    }
  }
};

AppStoreContainer.prototype.getState = function () {
  return {
    accountStatus: this.state.accountStatus,
    envStatus: this.state.envStatus,
    account: this.state.account ? Object.assign({}, this.state.account) : null,
    preferences: Object.assign({}, this.state.preferences),
    devicePrefs: Object.assign({}, this.state.devicePrefs),
    summary: {
      today: Object.assign({}, this.state.summary.today),
      streak: Object.assign({}, this.state.summary.streak),
      totals: Object.assign({}, this.state.summary.totals)
    },
    outbox: this.state.outbox,
    historyMasked: this.state.historyMasked,
    privacyMasked: this.state.historyMasked,
    deletion: this.state.deletion ? Object.assign({}, this.state.deletion) : null,
    pendingDeletion: this.state.pendingDeletion ? Object.assign({}, this.state.pendingDeletion) : null,
    lastSyncAt: this.state.lastSyncAt || 0,
    lastError: this.state.lastError
  };
};

AppStoreContainer.prototype.isCloudRecordingEnabled = function () {
  return (
    this.state.accountStatus === "active" &&
    !!this.state.account &&
    !!this.state.account.accountId &&
    !!this.state.account.dataEpoch
  );
};

AppStoreContainer.prototype.hasStoredConsentMeta = function () {
  return !!readSessionMeta(this.adapter);
};

// 校验异步回包是否仍属于请求发起时的 (sessionGeneration, accountId, dataEpoch)
AppStoreContainer.prototype._isScopeCurrent = function (capturedGen, capturedAccountId, capturedEpoch) {
  if (capturedGen !== this.sessionGeneration) return false;
  if (capturedAccountId || capturedEpoch) {
    if (!this.state.account) return false;
    if (capturedAccountId && this.state.account.accountId !== capturedAccountId) return false;
    if (capturedEpoch && this.state.account.dataEpoch !== capturedEpoch) return false;
  }
  return true;
};

// 清空全部内存视图（换账号/换代次/冻结删除时调用）并递增代次防迟到响应。
AppStoreContainer.prototype._clearAccountMemoryViews = function (nextStatus, errorObj) {
  this.sessionGeneration += 1;
  this._verifyOnShowPromise = null;
  this.state.accountStatus = nextStatus || "idle";
  this.state.account = null;
  this.state.preferences = Object.assign({}, storeLib.DEFAULT_ACCOUNT_PREFS);
  this.state.summary = createEmptySummary(storeLib.DEFAULT_ACCOUNT_PREFS.dailyGoalGroups);
  this.state.monthCache = {};
  this.state.dayCache = {};
  this.state.lastError = errorObj || null;
};

AppStoreContainer.prototype._handleScopeQuarantined = function (reasonCode) {
  var nextStatus = reasonCode === ERROR_CODES.ACCOUNT_DELETING ? "deleting" : "auth_failed";
  var message =
    reasonCode === ERROR_CODES.ACCOUNT_DELETING
      ? "当前云端账号正在删除中，已停止上传并冻结读写。"
      : "云端数据代次已变更，已停止旧队列上传，请重新核验身份。";
  this._clearAccountMemoryViews(nextStatus, {
    code: reasonCode,
    message: message
  });
  if (reasonCode === ERROR_CODES.STALE_EPOCH) {
    // 清除旧 epoch 标记，等待用户或前台显式重新核验，绝不自动重开户
    writeSessionMeta(this.adapter, null);
  }
  this.emit();
};

AppStoreContainer.prototype._activateAccount = function (envId, data) {
  var prev = this.state.account;
  var switched =
    !prev ||
    prev.accountId !== data.accountId ||
    prev.dataEpoch !== data.dataEpoch ||
    prev.envId !== envId;

  if (switched) {
    this.sessionGeneration += 1;
    this.state.monthCache = {};
    this.state.dayCache = {};
  }

  this.state.accountStatus = "active";
  this.state.account = {
    accountId: data.accountId,
    dataEpoch: data.dataEpoch,
    status: data.status || "active",
    consentVersion: data.consentVersion || cloudEnv.CONSENT_VERSION,
    revision: typeof data.revision === "number" ? data.revision : 0,
    envId: envId
  };
  this.state.preferences = Object.assign({}, storeLib.DEFAULT_ACCOUNT_PREFS, data.preferences || {});
  if (data.summary) {
    this.state.summary = {
      today: Object.assign({}, createEmptySummary(this.state.preferences.dailyGoalGroups).today, data.summary.today || {}),
      streak: Object.assign({ current: 0, longest: 0 }, data.summary.streak || {}),
      totals: Object.assign(
        { totalDays: 0, completedSessions: 0, partialSessions: 0, metDays: 0 },
        data.summary.totals || {}
      )
    };
  }
  this.state.deletion = null;
  this.state.pendingDeletion = null;
  this.state.lastSyncAt = Date.now();
  this.state.lastError = null;
  writeDeletionReceipt(this.adapter, null);

  writeSessionMeta(this.adapter, {
    hasConsented: true,
    envId: envId,
    accountId: data.accountId,
    dataEpoch: data.dataEpoch,
    consentVersion: this.state.account.consentVersion
  });

  if (switched) {
    this.outbox.switchScope(envId, data.accountId, data.dataEpoch);
  }
  this.emit();
};

AppStoreContainer.prototype._applyCommittedSession = function (data, item, options) {
  if (!data || !data.day) return;
  var deferEmit = options === true || !!(options && options.deferEmit);
  var day = data.day;
  var dayKey = day.dayKey;
  var incomingRev =
    typeof day.revision === "number"
      ? day.revision
      : typeof data.revision === "number"
        ? data.revision
        : 0;

  if (this.state.account && typeof data.revision === "number") {
    this.state.account.revision = Math.max(this.state.account.revision || 0, data.revision);
  }
  this.state.lastSyncAt = Date.now();

  // 更新内存月历缓存（按 day.revision 保护，防止并发补交乱序回包覆盖更新的日摘要）
  var monthKey = dayKey.slice(0, 7);
  if (!this.state.monthCache[monthKey]) {
    this.state.monthCache[monthKey] = { revision: data.revision || 0, daysByKey: {} };
  }
  if (typeof data.revision === "number") {
    this.state.monthCache[monthKey].revision = Math.max(
      this.state.monthCache[monthKey].revision || 0,
      data.revision
    );
  }
  var existingMonthDay = this.state.monthCache[monthKey].daysByKey[dayKey];
  var existingMonthRev =
    existingMonthDay && typeof existingMonthDay.revision === "number"
      ? existingMonthDay.revision
      : -1;
  if (!existingMonthDay || incomingRev >= existingMonthRev) {
    this.state.monthCache[monthKey].daysByKey[dayKey] = Object.assign({}, day);
  }

  // 若当日是今天，同步更新 summary.today 与增量 totals（首次成功时）
  var today = core.todayKey();
  if (dayKey === today) {
    var existingToday = this.state.summary && this.state.summary.today;
    var existingTodayRev =
      existingToday && existingToday.dayKey === dayKey && typeof existingToday.revision === "number"
        ? existingToday.revision
        : -1;
    if (!existingToday || existingToday.dayKey !== dayKey || incomingRev >= existingTodayRev) {
      this.state.summary.today = Object.assign({}, day);
    }
  }

  if (!data.duplicate && item) {
    if (item.finished) {
      this.state.summary.totals.completedSessions += 1;
    } else {
      this.state.summary.totals.partialSessions += 1;
    }
    if (this.state.dayCache[dayKey]) {
      var cached = this.state.dayCache[dayKey];
      var cachedDayRev =
        cached.day && typeof cached.day.revision === "number" ? cached.day.revision : -1;
      if (!cached.day || incomingRev >= cachedDayRev) {
        cached.day = Object.assign({}, day);
      }
      var exists = false;
      for (var i = 0; i < cached.items.length; i++) {
        if (cached.items[i].sessionId === item.sessionId) {
          exists = true;
          break;
        }
      }
      if (!exists) {
        cached.items.push({
          sessionId: item.sessionId,
          planId: item.planId,
          planVersion: item.planVersion,
          endedAtMs: item.endedAtMs,
          offsetMin: item.offsetMin,
          dayKey: dayKey,
          completedReps: item.completedReps,
          durationSec: item.durationSec,
          finished: item.finished,
          receivedAt: Date.now(),
          revision: data.revision || 1
        });
        cached.items.sort(compareDaySessions);
      }
    }
  }

  if (!deferEmit) {
    this.emit();
  }
};

// 显式同意后开启云端账户（account.open）
AppStoreContainer.prototype.openAccount = function (params, callOptions) {
  var self = this;
  var opts = params || {};
  var env = cloudEnv.resolveCloudEnv(callOptions && callOptions.envOverride);
  this.state.envStatus = env;
  if (!env.ok) {
    this.state.lastError = env.error;
    this.emit();
    return Promise.resolve({ ok: false, error: env.error });
  }
  if (opts.consented !== true) {
    var consentErr = {
      code: ERROR_CODES.CONSENT_REQUIRED,
      message: "需要先明确同意后才能开启云端记录。"
    };
    this.state.lastError = consentErr;
    this.emit();
    return Promise.resolve({ ok: false, error: consentErr });
  }

  var capturedGen = this.sessionGeneration;
  this.state.accountStatus = "loading";
  this.state.lastError = null;
  this.emit();

  return accountService
    .openAccount(
      {
        consentVersion: opts.consentVersion || env.consentVersion,
        consented: true,
        offsetMin: typeof opts.offsetMin === "number" ? opts.offsetMin : core.getLocalOffsetMin()
      },
      callOptions
    )
    .then(function (res) {
      if (capturedGen !== self.sessionGeneration) {
        return { ok: false, stale: true, error: { code: ERROR_CODES.STALE_EPOCH, message: "请求已过期" } };
      }
      if (!res.ok) {
        var code = res.error && res.error.code;
        if (code === ERROR_CODES.ACCOUNT_DELETING) {
          self._clearAccountMemoryViews("deleting", res.error);
        } else {
          self.state.accountStatus = "idle";
          self.state.lastError = res.error;
        }
        self.emit();
        return res;
      }
      self._activateAccount(env.envId, res.data);
      return res;
    });
};

// 核验身份与恢复云端账户（account.resume），换机恢复或前台唤醒时调用。
AppStoreContainer.prototype.resumeAccount = function (params, callOptions) {
  var self = this;
  var opts = params || {};
  var env = cloudEnv.resolveCloudEnv(callOptions && callOptions.envOverride);
  this.state.envStatus = env;
  if (!env.ok) {
    this.state.lastError = env.error;
    this.emit();
    return Promise.resolve({ ok: false, error: env.error });
  }

  var meta = readSessionMeta(this.adapter);
  var lastEpoch =
    opts.lastDataEpoch ||
    (this.state.account && this.state.account.dataEpoch) ||
    (meta && meta.dataEpoch) ||
    undefined;

  var capturedGen = this.sessionGeneration;
  if (this.state.accountStatus !== "active") {
    this.state.accountStatus = "loading";
    this.emit();
  }

  return accountService
    .resumeAccount(
      {
        offsetMin: typeof opts.offsetMin === "number" ? opts.offsetMin : core.getLocalOffsetMin(),
        lastDataEpoch: lastEpoch
      },
      callOptions
    )
    .then(function (res) {
      if (capturedGen !== self.sessionGeneration) {
        return { ok: false, stale: true, error: { code: ERROR_CODES.STALE_EPOCH, message: "请求已过期" } };
      }
      if (!res.ok) {
        var code = res.error && res.error.code;
        if (code === ERROR_CODES.CONSENT_REQUIRED) {
          writeSessionMeta(self.adapter, null);
          self.outbox.switchScope(null, null, null);
          self._clearAccountMemoryViews("idle", res.error);
        } else if (code === ERROR_CODES.ACCOUNT_DELETING) {
          self.outbox.quarantineCurrentScope(ERROR_CODES.ACCOUNT_DELETING);
        } else if (code === ERROR_CODES.AUTH_REQUIRED || code === ERROR_CODES.FORBIDDEN) {
          self._clearAccountMemoryViews("auth_failed", res.error);
        } else {
          self.state.lastError = res.error;
          if (self.state.accountStatus === "loading") {
            self.state.accountStatus = "auth_failed";
          }
        }
        self.emit();
        return res;
      }

      var prevAccountId = self.state.account && self.state.account.accountId;
      var prevEpoch = self.state.account && self.state.account.dataEpoch;
      var changed =
        (prevAccountId && prevAccountId !== res.data.accountId) ||
        (prevEpoch && prevEpoch !== res.data.dataEpoch) ||
        !!res.data.epochChanged;

      self._activateAccount(env.envId, res.data);

      // 核验成功且未换代次时，自动尝试补交当前作用域的待提交队列
      if (opts.autoFlush !== false && !changed) {
        return self.outbox
          .flush({ force: true, includeAuthBlocked: true, callOptions: callOptions })
          .then(function (flushRes) {
            return Object.assign({}, res, { flushResult: flushRes });
          });
      }
      return res;
    });
};

// 提交单次训练记录：未开启云端记录时零云请求、零持久化（T01）。
AppStoreContainer.prototype.submitSession = function (sessionInput, callOptions) {
  var self = this;
  if (!this.isCloudRecordingEnabled()) {
    return Promise.resolve({
      ok: true,
      mode: "local_trial",
      state: "completed_local",
      persisted: false
    });
  }

  var prevStreak = (this.state.summary.streak && this.state.summary.streak.current) || 0;
  var capturedGen = this.sessionGeneration;
  var capturedAccountId = this.state.account && this.state.account.accountId;
  var capturedEpoch = this.state.account && this.state.account.dataEpoch;

  return this.outbox.enqueueAndSubmit(sessionInput, callOptions).then(function (res) {
    if (!self._isScopeCurrent(capturedGen, capturedAccountId, capturedEpoch)) {
      return {
        ok: false,
        stale: true,
        state: "save_failed",
        error: { code: ERROR_CODES.STALE_EPOCH, message: "账号状态已切换，忽略过期回执。" }
      };
    }

    if (res.ok && res.state === "saved_cloud") {
      // 若今日刚达标且本地摘要中的 streak 尚未递增，先做保守估算并在后续 resume/month 时以服务端为准
      var day = res.day;
      var nextStreak = (self.state.summary.streak && self.state.summary.streak.current) || 0;
      if (
        day &&
        day.dayKey === core.todayKey() &&
        day.completedCount >= (day.goalGroups || 1) &&
        nextStreak === 0
      ) {
        nextStreak = 1;
        self.state.summary.streak.current = nextStreak;
        self.state.summary.streak.longest = Math.max(self.state.summary.streak.longest || 0, nextStreak);
        self.emit();
      }
      var milestone =
        sessionInput.finished && !res.duplicate
          ? core.detectStreakMilestone(prevStreak, nextStreak)
          : null;
      return Object.assign({}, res, {
        prevStreak: prevStreak,
        nextStreak: nextStreak,
        milestone: milestone
      });
    }

    return res;
  });
};

AppStoreContainer.prototype.flushOutbox = function (options) {
  if (!this.isCloudRecordingEnabled()) {
    return Promise.resolve({ ok: true, flushed: 0, remaining: 0 });
  }
  return this.outbox.flush(options || { force: true });
};

AppStoreContainer.prototype.retryPending = function (options) {
  return this.flushOutbox(options || { force: true });
};

AppStoreContainer.prototype.refreshSummary = function (callOptions) {
  if (!this.isCloudRecordingEnabled() && !this.hasStoredConsentMeta()) {
    return Promise.resolve({
      ok: false,
      error: { code: ERROR_CODES.CONSENT_REQUIRED, message: "尚未开启云端记录。" }
    });
  }
  return this.resumeAccount({ autoFlush: false }, callOptions);
};

AppStoreContainer.prototype.loadMonth = function (monthKey, callOptions) {
  var self = this;
  if (!this.isCloudRecordingEnabled()) {
    return Promise.resolve({
      ok: false,
      error: { code: ERROR_CODES.CONSENT_REQUIRED, message: "尚未开启云端记录。" }
    });
  }
  var capturedGen = this.sessionGeneration;
  var capturedAccountId = this.state.account.accountId;
  var capturedEpoch = this.state.account.dataEpoch;
  var opts = Object.assign({}, callOptions || {}, { dataEpoch: capturedEpoch });
  return sessionsService.getMonthHistory({ month: monthKey }, opts).then(function (res) {
    if (!self._isScopeCurrent(capturedGen, capturedAccountId, capturedEpoch)) {
      return { ok: false, stale: true, error: { code: ERROR_CODES.STALE_EPOCH, message: "请求已过期" } };
    }
    if (!res.ok) {
      self._handleReadError(res.error);
      return res;
    }
    var prevMonth = self.state.monthCache[monthKey];
    var prevDaysByKey = (prevMonth && prevMonth.daysByKey) || {};
    var incomingMonthRev = typeof res.data.revision === "number" ? res.data.revision : 0;
    var daysByKey = {};
    var days = res.data.days || [];
    for (var i = 0; i < days.length; i++) {
      var dk = days[i].dayKey;
      var existingDay = prevDaysByKey[dk];
      if (shouldReplaceDaySummary(existingDay, days[i], incomingMonthRev)) {
        daysByKey[dk] = days[i];
      } else {
        daysByKey[dk] = existingDay;
      }
    }
    for (var prevKey in prevDaysByKey) {
      if (
        Object.prototype.hasOwnProperty.call(prevDaysByKey, prevKey) &&
        !daysByKey[prevKey] &&
        typeof prevDaysByKey[prevKey].revision === "number" &&
        prevDaysByKey[prevKey].revision > incomingMonthRev
      ) {
        daysByKey[prevKey] = prevDaysByKey[prevKey];
      }
    }
    self.state.monthCache[monthKey] = {
      revision: Math.max(prevMonth ? prevMonth.revision || 0 : 0, incomingMonthRev),
      daysByKey: daysByKey
    };
    self.state.lastSyncAt = Date.now();
    self.emit();
    return res;
  });
};

AppStoreContainer.prototype.loadDay = function (dayKey, params, callOptions) {
  var self = this;
  if (!this.isCloudRecordingEnabled()) {
    return Promise.resolve({
      ok: false,
      error: { code: ERROR_CODES.CONSENT_REQUIRED, message: "尚未开启云端记录。" }
    });
  }
  var capturedGen = this.sessionGeneration;
  var capturedAccountId = this.state.account.accountId;
  var capturedEpoch = this.state.account.dataEpoch;
  var req = Object.assign({ dayKey: dayKey }, params || {});
  var opts = Object.assign({}, callOptions || {}, { dataEpoch: capturedEpoch });
  return sessionsService.getDayHistory(req, opts).then(function (res) {
    if (!self._isScopeCurrent(capturedGen, capturedAccountId, capturedEpoch)) {
      return { ok: false, stale: true, error: { code: ERROR_CODES.STALE_EPOCH, message: "请求已过期" } };
    }
    if (!res.ok) {
      self._handleReadError(res.error);
      return res;
    }
    var prev = self.state.dayCache[dayKey];
    var items = req.cursor && prev ? prev.items.concat(res.data.items || []) : (res.data.items || []).slice();
    var nextDaySummary = shouldReplaceDaySummary(prev && prev.day, res.data.day)
      ? res.data.day
      : prev.day;
    self.state.dayCache[dayKey] = {
      day: nextDaySummary,
      items: items,
      nextCursor: res.data.nextCursor || null
    };
    var monthKey = dayKey.slice(0, 7);
    if (!self.state.monthCache[monthKey]) {
      self.state.monthCache[monthKey] = { revision: 0, daysByKey: {} };
    }
    if (shouldReplaceDaySummary(self.state.monthCache[monthKey].daysByKey[dayKey], res.data.day)) {
      self.state.monthCache[monthKey].daysByKey[dayKey] = res.data.day;
    }
    self.state.lastSyncAt = Date.now();
    self.emit();
    return res;
  });
};

AppStoreContainer.prototype.updateCloudPreferences = function (patch, callOptions) {
  var self = this;
  if (!this.isCloudRecordingEnabled()) {
    return Promise.resolve({
      ok: false,
      error: { code: ERROR_CODES.CONSENT_REQUIRED, message: "尚未开启云端记录。" }
    });
  }
  var capturedGen = this.sessionGeneration;
  var capturedAccountId = this.state.account.accountId;
  var capturedEpoch = this.state.account.dataEpoch;
  var payload = Object.assign(
    { expectedVersion: this.state.preferences.version || 1 },
    patch || {}
  );
  var opts = Object.assign({}, callOptions || {}, { dataEpoch: capturedEpoch });
  return preferencesService.updatePreferences(payload, opts).then(function (res) {
    if (!self._isScopeCurrent(capturedGen, capturedAccountId, capturedEpoch)) {
      return { ok: false, stale: true, error: { code: ERROR_CODES.STALE_EPOCH, message: "请求已过期" } };
    }
    if (res.ok) {
      var prevGoal = self.state.preferences.dailyGoalGroups;
      self.state.preferences = Object.assign({}, self.state.preferences, res.data.preferences || {});
      var todaySummary = self.state.summary && self.state.summary.today;
      var todayHasRecords =
        !!todaySummary &&
        ((todaySummary.completedCount || 0) > 0 || (todaySummary.partialCount || 0) > 0);
      // T08：当日尚未产生任何训练记录时，今日目标可即时更新；已有记录则冻结今日原目标，下一训练日生效
      if (todaySummary && !todayHasRecords && typeof self.state.preferences.dailyGoalGroups === "number") {
        todaySummary.goalGroups = self.state.preferences.dailyGoalGroups;
      }
      if (self.state.account && typeof res.data.revision === "number") {
        self.state.account.revision = Math.max(self.state.account.revision || 0, res.data.revision);
      }
      self.state.lastSyncAt = Date.now();
      self.state.lastError = null;
      self.emit();
      return Object.assign({}, res, {
        todayHasRecords: todayHasRecords,
        goalChanged:
          typeof payload.dailyGoalGroups === "number" && payload.dailyGoalGroups !== prevGoal
      });
    }
    if (res.conflict && res.latestPreferences) {
      self.state.preferences = Object.assign({}, self.state.preferences, res.latestPreferences);
      self.state.lastError = res.error;
      self.emit();
      return res;
    }
    self._handleReadError(res.error);
    return res;
  });
};

AppStoreContainer.prototype.updateDevicePrefs = function (patch) {
  this.state.devicePrefs = this.deviceStore.setDevicePrefs(patch);
  this.emit();
  return Object.assign({}, this.state.devicePrefs);
};

AppStoreContainer.prototype.exportCloudData = function (params, callOptions) {
  if (!this.isCloudRecordingEnabled()) {
    return Promise.resolve({
      ok: false,
      error: { code: ERROR_CODES.CONSENT_REQUIRED, message: "尚未开启云端记录。" }
    });
  }
  var opts = Object.assign({}, callOptions || {}, { dataEpoch: this.state.account.dataEpoch });
  return sessionsService.exportData(params || {}, opts);
};

AppStoreContainer.prototype.deleteAccount = function (params, callOptions) {
  return this.requestAccountDeletion(params, callOptions);
};

// 撤回同意并删除云端记录（T11）：
// 1. 确认后立即停止采集与重试；
// 2. 在线成功时冻结并保存删除任务回执供轮询 deletion.status；
// 3. 离线/网络失败时严禁宣告删除成功，保存待删除意向，待联网核验原身份后优先办理。
AppStoreContainer.prototype.requestAccountDeletion = function (params, callOptions) {
  var self = this;
  var input = params || {};
  var pending = this.state.pendingDeletion || readPendingDeletion(this.adapter);
  var canDeleteActive = this.isCloudRecordingEnabled();

  if (!canDeleteActive && !pending) {
    return Promise.resolve({
      ok: false,
      error: { code: ERROR_CODES.CONSENT_REQUIRED, message: "当前没有可删除的云端账号。" }
    });
  }

  var targetAccountId = canDeleteActive ? this.state.account.accountId : pending.accountId;
  var targetEpoch = canDeleteActive ? this.state.account.dataEpoch : pending.dataEpoch;
  var targetEnvId = canDeleteActive ? this.state.account.envId : pending.envId;
  var operationId = input.operationId || (pending && pending.operationId) || generateOperationId();
  var pendingOutboxCount = this.outbox.getSnapshot().totalCount;

  // 立即停止待提交队列的自动重试计时器
  this.outbox.clearRetryTimer();

  var capturedGen = this.sessionGeneration;
  var opts = Object.assign({}, callOptions || {}, { dataEpoch: targetEpoch });
  return accountService
    .deleteAccount({ confirmed: input.confirmed === true, operationId: operationId }, opts)
    .then(function (res) {
      if (capturedGen !== self.sessionGeneration) {
        return { ok: false, stale: true, error: { code: ERROR_CODES.STALE_EPOCH, message: "请求已过期" } };
      }
      if (res.ok) {
        writePendingDeletion(self.adapter, null);
        writeSessionMeta(self.adapter, null);
        self.outbox.quarantineCurrentScope(ERROR_CODES.ACCOUNT_DELETING);
        self.state.pendingDeletion = null;
        self.state.deletion = Object.assign({}, res.data);
        writeDeletionReceipt(self.adapter, self.state.deletion);
        self.state.accountStatus = res.data && res.data.state === "completed" ? "idle" : "deleting";
        self.state.lastError = null;
        self.emit();
        return res;
      }

      var code = res.error && res.error.code;
      if (code === ERROR_CODES.TEMPORARY || code === ERROR_CODES.RATE_LIMITED) {
        // 未联网/网络异常：严禁宣告删除成功！立即停止采集并持久化待删除意向，联网核验原身份后优先办理
        var intent = {
          operationId: operationId,
          envId: targetEnvId,
          accountId: targetAccountId,
          dataEpoch: targetEpoch,
          pendingOutboxCount: pendingOutboxCount,
          createdAt: (pending && pending.createdAt) || Date.now()
        };
        writePendingDeletion(self.adapter, intent);
        self.outbox.clearRetryTimer();
        self.outbox.syncing = false;
        self.outbox.quarantined = true;
        self.outbox.emitChange();
        var offlineErr = {
          code: code,
          message: "当前未联网或网络异常，云端尚未收到删除请求。已停止采集与重试并保存待删除意向，联网核验原身份后将优先办理。"
        };
        self._clearAccountMemoryViews("deletion_pending_offline", offlineErr);
        self.state.pendingDeletion = intent;
        self.emit();
        return {
          ok: false,
          offlinePending: true,
          pendingDeletion: intent,
          requestId: res.requestId,
          error: offlineErr
        };
      }

      if (code === ERROR_CODES.ACCOUNT_DELETING) {
        writePendingDeletion(self.adapter, null);
        writeSessionMeta(self.adapter, null);
        self.state.pendingDeletion = null;
        self.outbox.quarantineCurrentScope(ERROR_CODES.ACCOUNT_DELETING);
      } else {
        self.state.lastError = res.error;
        self.emit();
      }
      return res;
    });
};

AppStoreContainer.prototype.checkDeletionStatus = function (params, callOptions) {
  var self = this;
  var input = params || this.state.deletion || readDeletionReceipt(this.adapter) || {};
  return accountService.getDeletionStatus(input, callOptions).then(function (res) {
    if (res.ok) {
      self.state.deletion = Object.assign({}, self.state.deletion || {}, res.data);
      writeDeletionReceipt(self.adapter, self.state.deletion);
      if (res.data.state === "completed") {
        self.state.accountStatus = "idle";
        writeDeletionReceipt(self.adapter, null);
      }
      self.emit();
    }
    return res;
  });
};

// T13：清理本机缓存——仅清理内存月历/日明细视图与临时导出文件，保留待提交项及云端数据。
AppStoreContainer.prototype.clearLocalCache = function () {
  this.state.monthCache = {};
  this.state.dayCache = {};
  this.emit();
};

// 显式丢弃当前作用域的全部待提交项（需二次确认后调用），不影响云端数据与设备偏好。
AppStoreContainer.prototype.discardPendingOutbox = function () {
  return this.outbox.discardAll();
};

// 独立重置本机设备偏好（theme/sound/haptics/dailyQuote），不影响云端账户与待提交项。
AppStoreContainer.prototype.resetDevicePrefs = function () {
  this.deviceStore.clearDevicePrefs();
  this.state.devicePrefs = this.deviceStore.getDevicePrefs();
  this.emit();
  return Object.assign({}, this.state.devicePrefs);
};

AppStoreContainer.prototype.retryOutboxItem = function (sessionId, callOptions) {
  var self = this;
  if (!this.isCloudRecordingEnabled()) {
    return Promise.resolve({
      ok: false,
      error: { code: ERROR_CODES.CONSENT_REQUIRED, message: "当前未处于有效云端会话状态。" }
    });
  }
  var prevStreak = (this.state.summary.streak && this.state.summary.streak.current) || 0;
  var capturedGen = this.sessionGeneration;
  var capturedAccountId = this.state.account.accountId;
  var capturedEpoch = this.state.account.dataEpoch;
  var targetItem = null;
  var snap = this.outbox.getSnapshot();
  if (snap && Array.isArray(snap.items)) {
    for (var i = 0; i < snap.items.length; i++) {
      if (snap.items[i].sessionId === sessionId) {
        targetItem = snap.items[i];
        break;
      }
    }
  }
  return this.outbox.retryItem(sessionId, callOptions).then(function (res) {
    if (!self._isScopeCurrent(capturedGen, capturedAccountId, capturedEpoch)) {
      return {
        ok: false,
        stale: true,
        state: "save_failed",
        error: { code: ERROR_CODES.STALE_EPOCH, message: "账号状态已切换，忽略过期回执。" }
      };
    }
    if (res && res.ok) {
      var day = res.day || (res.data && res.data.day) || null;
      var duplicate = !!(res.duplicate || (res.data && res.data.duplicate));
      var nextStreak = (self.state.summary.streak && self.state.summary.streak.current) || 0;
      if (
        day &&
        day.dayKey === core.todayKey() &&
        day.completedCount >= (day.goalGroups || 1) &&
        nextStreak === 0
      ) {
        nextStreak = 1;
        self.state.summary.streak.current = nextStreak;
        self.state.summary.streak.longest = Math.max(self.state.summary.streak.longest || 0, nextStreak);
        self.emit();
      }
      var finished = targetItem ? !!targetItem.finished : true;
      var milestone =
        finished && !duplicate
          ? core.detectStreakMilestone(prevStreak, nextStreak)
          : null;
      return Object.assign({}, res, {
        state: "saved_cloud",
        day: day,
        duplicate: duplicate,
        revision: res.revision || (res.data && res.data.revision),
        prevStreak: prevStreak,
        nextStreak: nextStreak,
        milestone: milestone
      });
    }
    return res;
  });
};

AppStoreContainer.prototype.discardOutboxItem = function (sessionId) {
  return this.outbox.discardItem(sessionId);
};

AppStoreContainer.prototype.getMonthCache = function (monthKey) {
  if (this.state.historyMasked) return null;
  return this.state.monthCache[monthKey] || null;
};

AppStoreContainer.prototype.getDayCache = function (dayKey) {
  if (this.state.historyMasked) return null;
  return this.state.dayCache[dayKey] || null;
};

AppStoreContainer.prototype._handleReadError = function (errorObj) {
  if (!errorObj) return;
  var code = errorObj.code;
  if (code === ERROR_CODES.STALE_EPOCH || code === ERROR_CODES.ACCOUNT_DELETING) {
    this.outbox.quarantineCurrentScope(code);
  } else if (code === ERROR_CODES.AUTH_REQUIRED) {
    this._clearAccountMemoryViews("auth_failed", errorObj);
    this.emit();
  } else {
    this.state.lastError = errorObj;
    this.emit();
  }
};

// onHide 时标记遮蔽历史内容，避免后台截屏或切回前暴露隐私记录；同时停止前台退避重试计时器。
AppStoreContainer.prototype.setHistoryMasked = function (masked) {
  var next = !!masked;
  if (next) {
    this.outbox.clearRetryTimer();
  }
  if (this.state.historyMasked === next) return;
  this.state.historyMasked = next;
  this.emit();
};

AppStoreContainer.prototype.setPrivacyMasked = function (masked) {
  return this.setHistoryMasked(masked);
};

// onShow 时触发：
// 1. 若存在离线待删除意向，先调用 account.resume 核验原身份，身份一致则优先办理 account.delete；
// 2. 否则仅在已有同意会话时重新核验身份并补交待提交队列；未开启用户绝不调云函数。
// 3. 若核验失败且此前处于隐私遮蔽态，清空未核验内存视图并进入错误态，避免暴露上一会话历史。
AppStoreContainer.prototype.handleAppShow = function (callOptions) {
  var self = this;
  if (this._verifyOnShowPromise && !callOptions) {
    return this._verifyOnShowPromise;
  }
  var wasMasked = !!this.state.historyMasked;
  var pendingDel = this.state.pendingDeletion || readPendingDeletion(this.adapter);
  if (pendingDel) {
    var env = cloudEnv.resolveCloudEnv(callOptions && callOptions.envOverride);
    this.state.envStatus = env;
    if (!env.ok) {
      this.setHistoryMasked(false);
      return Promise.resolve({ ok: false, error: env.error });
    }
    var pendingPromise = accountService
      .resumeAccount(
        { offsetMin: core.getLocalOffsetMin(), lastDataEpoch: pendingDel.dataEpoch },
        callOptions
      )
      .then(function (resumeRes) {
        if (!resumeRes.ok) {
          var code = resumeRes.error && resumeRes.error.code;
          if (code === ERROR_CODES.CONSENT_REQUIRED) {
            writePendingDeletion(self.adapter, null);
            writeSessionMeta(self.adapter, null);
            self.state.pendingDeletion = null;
            self._clearAccountMemoryViews("idle", null);
            self.emit();
          } else if (code === ERROR_CODES.ACCOUNT_DELETING) {
            writePendingDeletion(self.adapter, null);
            writeSessionMeta(self.adapter, null);
            self.state.pendingDeletion = null;
            self.outbox.quarantineCurrentScope(ERROR_CODES.ACCOUNT_DELETING);
          }
          self.setHistoryMasked(false);
          return resumeRes;
        }

        // 核验原身份与原代次是否一致，防止误删其他微信账号或新代次数据
        var sameIdentity =
          resumeRes.data &&
          resumeRes.data.accountId === pendingDel.accountId &&
          resumeRes.data.dataEpoch === pendingDel.dataEpoch;

        if (!sameIdentity) {
          writePendingDeletion(self.adapter, null);
          self.state.pendingDeletion = null;
          self._activateAccount(env.envId, resumeRes.data);
          self.setHistoryMasked(false);
          return Object.assign({}, resumeRes, { pendingDeletionCleared: true });
        }

        // 原身份核验通过，优先办理云端删除
        return self
          .requestAccountDeletion(
            { confirmed: true, operationId: pendingDel.operationId },
            callOptions
          )
          .then(function (delRes) {
            self.setHistoryMasked(false);
            return delRes;
          });
      })
      .then(
        function (r) {
          self._verifyOnShowPromise = null;
          return r;
        },
        function (err) {
          self._verifyOnShowPromise = null;
          throw err;
        }
      );
    if (!callOptions) this._verifyOnShowPromise = pendingPromise;
    return pendingPromise;
  }

  var shouldResume =
    this.state.accountStatus === "active" ||
    this.state.accountStatus === "auth_failed" ||
    this.hasStoredConsentMeta();

  if (!shouldResume) {
    this.setHistoryMasked(false);
    return Promise.resolve({ ok: true, skipped: true });
  }

  var verifyPromise = this.resumeAccount({ autoFlush: true }, callOptions)
    .then(function (res) {
      var mutated = false;
      if (!res || !res.ok) {
        // 核验失败时严禁解除遮罩并暴露旧会话缓存：清空未核验内存视图，转入可重试异常态
        if (wasMasked && self.state.accountStatus === "active") {
          self._clearAccountMemoryViews("auth_failed", (res && res.error) || null);
          mutated = true;
        }
      }
      var unmasked = self.state.historyMasked === true;
      self.setHistoryMasked(false);
      if (mutated && !unmasked) {
        self.emit();
      }
      return res;
    })
    .then(
      function (r) {
        self._verifyOnShowPromise = null;
        return r;
      },
      function (err) {
        self._verifyOnShowPromise = null;
        throw err;
      }
    );
  if (!callOptions) this._verifyOnShowPromise = verifyPromise;
  return verifyPromise;
};

AppStoreContainer.prototype.verifyOnShow = function (callOptions) {
  return this.handleAppShow(callOptions);
};

// 显式切换账号/清空会话视图（测试与注销场景使用）。
AppStoreContainer.prototype.clearSession = function () {
  this.outbox.switchScope(null, null, null);
  writeSessionMeta(this.adapter, null);
  writePendingDeletion(this.adapter, null);
  writeDeletionReceipt(this.adapter, null);
  this.state.pendingDeletion = null;
  this.state.deletion = null;
  this.state.lastSyncAt = 0;
  this._clearAccountMemoryViews("idle", null);
  this.emit();
};

AppStoreContainer.prototype._getCompatDay = function (key) {
  if (this.state.historyMasked) return null;
  var cachedDay = this.state.dayCache[key];
  if (cachedDay && cachedDay.day) {
    return {
      date: key,
      dayKey: key,
      goalGroups: cachedDay.day.goalGroups,
      completedCount: cachedDay.day.completedCount,
      partialCount: cachedDay.day.partialCount,
      sessions: cachedDay.items.map(function (it) {
        return {
          sessionId: it.sessionId,
          ts: it.endedAtMs,
          planId: it.planId,
          completedReps: it.completedReps,
          durationSec: it.durationSec,
          finished: it.finished
        };
      })
    };
  }
  var monthKey = key.slice(0, 7);
  var monthObj = this.state.monthCache[monthKey];
  if (monthObj && monthObj.daysByKey && monthObj.daysByKey[key]) {
    var d = monthObj.daysByKey[key];
    return {
      date: key,
      dayKey: key,
      goalGroups: d.goalGroups,
      completedCount: d.completedCount,
      partialCount: d.partialCount,
      sessions: []
    };
  }
  if (key === core.todayKey() && this.state.summary && this.state.summary.today) {
    var t = this.state.summary.today;
    if ((t.completedCount || 0) > 0 || (t.partialCount || 0) > 0) {
      return {
        date: key,
        dayKey: key,
        goalGroups: t.goalGroups,
        completedCount: t.completedCount,
        partialCount: t.partialCount,
        sessions: []
      };
    }
  }
  return null;
};

// 提供向后兼容的 store 视图，保障现有 4 个页面在 P3 全面改造前稳定渲染。
AppStoreContainer.prototype._createCompatFacade = function () {
  var self = this;
  return {
    getPlans: function () {
      return self.deviceStore.getPlans();
    },
    getSettings: function () {
      return Object.assign({}, self.state.preferences, self.state.devicePrefs);
    },
    setSettings: function (next) {
      if (!next || typeof next !== "object") return;
      var devPatch = {};
      if (typeof next.theme === "string") devPatch.theme = next.theme;
      if (typeof next.sound === "boolean") devPatch.sound = next.sound;
      if (typeof next.haptics === "boolean") devPatch.haptics = next.haptics;
      if (typeof next.dailyQuote === "boolean") devPatch.dailyQuote = next.dailyQuote;
      if (Object.keys(devPatch).length > 0) {
        self.updateDevicePrefs(devPatch);
      }

      var acctPatch = {};
      if (
        typeof next.dailyGoalGroups === "number" &&
        next.dailyGoalGroups !== self.state.preferences.dailyGoalGroups
      ) {
        acctPatch.dailyGoalGroups = next.dailyGoalGroups;
      }
      if (
        typeof next.defaultPlanId === "string" &&
        next.defaultPlanId !== self.state.preferences.defaultPlanId
      ) {
        acctPatch.defaultPlanId = next.defaultPlanId;
      }
      if (Object.keys(acctPatch).length > 0) {
        self.state.preferences = Object.assign({}, self.state.preferences, acctPatch);
        self.emit();
        if (self.isCloudRecordingEnabled()) {
          self.updateCloudPreferences(acctPatch);
        }
      }
    },
    getStreak: function () {
      if (self.state.historyMasked) return { current: 0, longest: 0 };
      return Object.assign({ current: 0, longest: 0 }, self.state.summary.streak);
    },
    getSummary: function () {
      if (self.state.historyMasked) return createEmptySummary(self.state.preferences.dailyGoalGroups);
      return self.getState().summary;
    },
    getDay: function (key) {
      return self._getCompatDay(key);
    },
    allDayEntries: function () {
      if (self.state.historyMasked) return [];
      var seen = {};
      var out = [];
      Object.keys(self.state.monthCache).forEach(function (m) {
        var daysByKey = self.state.monthCache[m].daysByKey || {};
        Object.keys(daysByKey).forEach(function (k) {
          if (!seen[k]) {
            seen[k] = true;
            out.push({ key: k, entry: self._getCompatDay(k) });
          }
        });
      });
      Object.keys(self.state.dayCache).forEach(function (k) {
        if (!seen[k]) {
          seen[k] = true;
          out.push({ key: k, entry: self._getCompatDay(k) });
        }
      });
      return out;
    },
    exportAll: function () {
      var logs = {};
      var entries = this.allDayEntries();
      for (var i = 0; i < entries.length; i++) {
        if (entries[i].entry) logs[entries[i].key] = entries[i].entry;
      }
      return {
        formatVersion: 1,
        settings: this.getSettings(),
        plans: this.getPlans(),
        logs: logs,
        streak: this.getStreak()
      };
    },
    clearAll: function () {
      self.deviceStore.clearNamespace();
      self.clearSession();
      self.state.devicePrefs = self.deviceStore.getDevicePrefs();
      self.emit();
    }
  };
};

var containerInstance = null;

function getContainer() {
  if (!containerInstance) {
    containerInstance = new AppStoreContainer();
  }
  return containerInstance;
}

function resetContainer(options) {
  containerInstance = new AppStoreContainer(options);
  return containerInstance;
}

function getStore() {
  return getContainer()._facade;
}

function getActivePlan(store) {
  var s = store || getStore();
  var plans = s.getPlans();
  var settings = s.getSettings();
  for (var i = 0; i < plans.length; i++) {
    if (plans[i].id === settings.defaultPlanId) return plans[i];
  }
  return plans[0];
}

function getTodayProgress(store) {
  var c = getContainer();
  var s = store || getStore();
  if (c.state.historyMasked) {
    return { done: 0, total: 0, goal: c.state.preferences.dailyGoalGroups || 3, level: 0 };
  }
  var day = s.getDay(core.todayKey());
  var settings = s.getSettings();
  var goal = (day && day.goalGroups) || settings.dailyGoalGroups || 3;
  var done = core.completedCountOfDay(day);
  var partial = day && typeof day.partialCount === "number" ? day.partialCount : 0;
  var total = day && day.sessions && day.sessions.length ? day.sessions.length : done + partial;
  return {
    done: done,
    total: total,
    goal: goal,
    level: core.levelOfDay(day)
  };
}

module.exports = {
  AppStoreContainer: AppStoreContainer,
  K_SESSION_META: K_SESSION_META,
  K_PENDING_DELETION: K_PENDING_DELETION,
  K_DELETION_RECEIPT: K_DELETION_RECEIPT,
  getContainer: getContainer,
  resetContainer: resetContainer,
  getStore: getStore,
  getActivePlan: getActivePlan,
  getTodayProgress: getTodayProgress,
  subscribe: function (listener) { return getContainer().subscribe(listener); },
  getState: function () { return getContainer().getState(); },
  isCloudRecordingEnabled: function () { return getContainer().isCloudRecordingEnabled(); },
  openAccount: function (params, opts) { return getContainer().openAccount(params, opts); },
  resumeAccount: function (params, opts) { return getContainer().resumeAccount(params, opts); },
  submitSession: function (payload, opts) { return getContainer().submitSession(payload, opts); },
  flushOutbox: function (opts) { return getContainer().flushOutbox(opts); },
  retryPending: function (opts) { return getContainer().retryPending(opts); },
  refreshSummary: function (opts) { return getContainer().refreshSummary(opts); },
  retryOutboxItem: function (sid, opts) { return getContainer().retryOutboxItem(sid, opts); },
  discardOutboxItem: function (sid) { return getContainer().discardOutboxItem(sid); },
  loadMonth: function (monthKey, opts) { return getContainer().loadMonth(monthKey, opts); },
  loadDay: function (dayKey, params, opts) { return getContainer().loadDay(dayKey, params, opts); },
  getMonthCache: function (monthKey) { return getContainer().getMonthCache(monthKey); },
  getDayCache: function (dayKey) { return getContainer().getDayCache(dayKey); },
  updateCloudPreferences: function (patch, opts) { return getContainer().updateCloudPreferences(patch, opts); },
  updateDevicePrefs: function (patch) { return getContainer().updateDevicePrefs(patch); },
  resetDevicePrefs: function () { return getContainer().resetDevicePrefs(); },
  exportCloudData: function (params, opts) { return getContainer().exportCloudData(params, opts); },
  deleteAccount: function (params, opts) { return getContainer().deleteAccount(params, opts); },
  requestAccountDeletion: function (params, opts) { return getContainer().requestAccountDeletion(params, opts); },
  checkDeletionStatus: function (params, opts) { return getContainer().checkDeletionStatus(params, opts); },
  clearLocalCache: function () { return getContainer().clearLocalCache(); },
  discardPendingOutbox: function () { return getContainer().discardPendingOutbox(); },
  setHistoryMasked: function (masked) { return getContainer().setHistoryMasked(masked); },
  setPrivacyMasked: function (masked) { return getContainer().setPrivacyMasked(masked); },
  handleAppShow: function (opts) { return getContainer().handleAppShow(opts); },
  verifyOnShow: function (opts) { return getContainer().verifyOnShow(opts); },
  clearSession: function () { return getContainer().clearSession(); }
};
