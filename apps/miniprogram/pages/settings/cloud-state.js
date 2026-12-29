// 微信小程序设置与隐私模块共享状态层（仅使用 tilemo:wx:v1 命名空间，不读取旧 tgm: 键）
var STORAGE_PREFIX = "tilemo:wx:v1:";
var K_DEVICE_PREFS = STORAGE_PREFIX + "device_prefs";
var K_CLOUD_SESSION = STORAGE_PREFIX + "cloud_session";
var K_PENDING_DELETION = STORAGE_PREFIX + "pending_deletion";
var K_CAPTURE_FROZEN = STORAGE_PREFIX + "capture_frozen";
var K_OUTBOX_PREFIX = STORAGE_PREFIX + "outbox:";

var CONSENT_VERSION = "2026-12-v1";

var DEFAULT_PLANS = [
  { id: "plan_beginner", name: "入门", desc: "从最短的 3 秒开始，建立感觉。", contract: 3, relax: 3, reps: 10, sets: 1, builtin: true },
  { id: "plan_steady", name: "巩固", desc: "稍长一些，让肌肉记住收紧。", contract: 5, relax: 5, reps: 12, sets: 2, builtin: true },
  { id: "plan_advanced", name: "进阶", desc: "长收紧短放松，挑战耐力。", contract: 8, relax: 4, reps: 15, sets: 3, builtin: true },
  { id: "plan_quick", name: "快速一组", desc: "忙的时候，40 秒也好过不做。", contract: 3, relax: 2, reps: 8, sets: 1, builtin: true }
];

var DEFAULT_DEVICE_PREFS = {
  sound: true,
  haptics: true,
  dailyQuote: true,
  theme: "system"
};

var DEFAULT_CLOUD_PREFS = {
  dailyGoalGroups: 3,
  defaultPlanId: "plan_beginner",
  version: 0
};

function defaultCloudSession() {
  return {
    envId: "default",
    enabled: false,
    verified: false,
    consentVersion: "",
    consentedAt: 0,
    accountId: "",
    dataEpoch: "",
    status: "idle",
    revision: 0,
    preferences: {
      dailyGoalGroups: DEFAULT_CLOUD_PREFS.dailyGoalGroups,
      defaultPlanId: DEFAULT_CLOUD_PREFS.defaultPlanId,
      version: DEFAULT_CLOUD_PREFS.version
    },
    today: {
      dayKey: "",
      goalGroups: DEFAULT_CLOUD_PREFS.dailyGoalGroups,
      completedCount: 0,
      partialCount: 0,
      hasRecords: false
    },
    stats: {
      totalDays: 0,
      completedSessions: 0,
      totalSessions: 0,
      streakCurrent: 0
    },
    lastSyncedAt: 0
  };
}

function readJson(key, fallback) {
  try {
    var raw = wx.getStorageSync(key);
    if (raw === "" || raw === null || raw === undefined) return fallback;
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch (e) {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    wx.setStorageSync(key, JSON.stringify(value));
    return true;
  } catch (e) {
    return false;
  }
}

function removeKey(key) {
  try {
    wx.removeStorageSync(key);
    return true;
  } catch (e) {
    return false;
  }
}

// ---------- 本机设备偏好（仅本机，不上传） ----------
function getDevicePrefs() {
  var saved = readJson(K_DEVICE_PREFS, null);
  if (!saved || typeof saved !== "object") {
    return Object.assign({}, DEFAULT_DEVICE_PREFS);
  }
  return {
    sound: saved.sound === undefined ? DEFAULT_DEVICE_PREFS.sound : !!saved.sound,
    haptics: saved.haptics === undefined ? DEFAULT_DEVICE_PREFS.haptics : !!saved.haptics,
    dailyQuote: saved.dailyQuote === undefined ? DEFAULT_DEVICE_PREFS.dailyQuote : !!saved.dailyQuote,
    theme: saved.theme === "light" || saved.theme === "dark" || saved.theme === "system" ? saved.theme : DEFAULT_DEVICE_PREFS.theme
  };
}

function setDevicePrefs(patch) {
  var next = Object.assign({}, getDevicePrefs(), patch || {});
  writeJson(K_DEVICE_PREFS, next);
  return next;
}

function resetDevicePrefs() {
  var next = Object.assign({}, DEFAULT_DEVICE_PREFS);
  writeJson(K_DEVICE_PREFS, next);
  return next;
}

// ---------- 云端会话状态（不含 OpenID、身份映射或访问凭据） ----------
function getCloudSession() {
  var base = defaultCloudSession();
  var saved = readJson(K_CLOUD_SESSION, null);
  if (!saved || typeof saved !== "object") return base;
  var prefs = saved.preferences || {};
  var today = saved.today || {};
  var stats = saved.stats || {};
  return {
    envId: saved.envId || "default",
    enabled: !!saved.enabled,
    verified: !!saved.verified,
    consentVersion: saved.consentVersion || "",
    consentedAt: saved.consentedAt || 0,
    accountId: saved.accountId || "",
    dataEpoch: saved.dataEpoch || "",
    status: saved.status || (saved.enabled ? "active" : "idle"),
    revision: typeof saved.revision === "number" ? saved.revision : 0,
    preferences: {
      dailyGoalGroups: typeof prefs.dailyGoalGroups === "number" ? prefs.dailyGoalGroups : DEFAULT_CLOUD_PREFS.dailyGoalGroups,
      defaultPlanId: prefs.defaultPlanId || DEFAULT_CLOUD_PREFS.defaultPlanId,
      version: typeof prefs.version === "number" ? prefs.version : 0
    },
    today: {
      dayKey: today.dayKey || "",
      goalGroups: typeof today.goalGroups === "number" ? today.goalGroups : DEFAULT_CLOUD_PREFS.dailyGoalGroups,
      completedCount: typeof today.completedCount === "number" ? today.completedCount : 0,
      partialCount: typeof today.partialCount === "number" ? today.partialCount : 0,
      hasRecords: !!(today.hasRecords || today.completedCount > 0 || today.partialCount > 0)
    },
    stats: {
      totalDays: typeof stats.totalDays === "number" ? stats.totalDays : 0,
      completedSessions: typeof stats.completedSessions === "number" ? stats.completedSessions : 0,
      totalSessions: typeof stats.totalSessions === "number" ? stats.totalSessions : 0,
      streakCurrent: typeof stats.streakCurrent === "number" ? stats.streakCurrent : 0
    },
    lastSyncedAt: typeof saved.lastSyncedAt === "number" ? saved.lastSyncedAt : 0
  };
}

function saveCloudSession(session) {
  var safe = {
    envId: session.envId || "default",
    enabled: !!session.enabled,
    verified: !!session.verified,
    consentVersion: session.consentVersion || "",
    consentedAt: session.consentedAt || 0,
    accountId: session.accountId || "",
    dataEpoch: session.dataEpoch || "",
    status: session.status || (session.enabled ? "active" : "idle"),
    revision: typeof session.revision === "number" ? session.revision : 0,
    preferences: {
      dailyGoalGroups: session.preferences && typeof session.preferences.dailyGoalGroups === "number"
        ? session.preferences.dailyGoalGroups
        : DEFAULT_CLOUD_PREFS.dailyGoalGroups,
      defaultPlanId: (session.preferences && session.preferences.defaultPlanId) || DEFAULT_CLOUD_PREFS.defaultPlanId,
      version: session.preferences && typeof session.preferences.version === "number" ? session.preferences.version : 0
    },
    today: {
      dayKey: (session.today && session.today.dayKey) || "",
      goalGroups: session.today && typeof session.today.goalGroups === "number"
        ? session.today.goalGroups
        : DEFAULT_CLOUD_PREFS.dailyGoalGroups,
      completedCount: (session.today && session.today.completedCount) || 0,
      partialCount: (session.today && session.today.partialCount) || 0,
      hasRecords: !!(session.today && (session.today.hasRecords || session.today.completedCount > 0 || session.today.partialCount > 0))
    },
    stats: {
      totalDays: (session.stats && session.stats.totalDays) || 0,
      completedSessions: (session.stats && session.stats.completedSessions) || 0,
      totalSessions: (session.stats && session.stats.totalSessions) || 0,
      streakCurrent: (session.stats && session.stats.streakCurrent) || 0
    },
    lastSyncedAt: session.lastSyncedAt || 0
  };
  writeJson(K_CLOUD_SESSION, safe);
  return safe;
}

function resetCloudSession() {
  var empty = defaultCloudSession();
  writeJson(K_CLOUD_SESSION, empty);
  return empty;
}

function isCloudReady(session) {
  var s = session || getCloudSession();
  return !!(s.enabled && s.verified && s.dataEpoch && s.status === "active");
}

// ---------- 待提交队列（按环境、用户、代次隔离） ----------
function outboxKey(session) {
  var s = session || getCloudSession();
  var env = s.envId || "default";
  var account = s.accountId || "anon";
  var epoch = s.dataEpoch || "none";
  return K_OUTBOX_PREFIX + env + ":" + account + ":" + epoch;
}

function getOutboxItems(session) {
  var s = session || getCloudSession();
  if (!s.accountId || !s.dataEpoch) return [];
  var list = readJson(outboxKey(s), []);
  return Array.isArray(list) ? list : [];
}

function setOutboxItems(items, session) {
  var s = session || getCloudSession();
  if (!s.accountId || !s.dataEpoch) return false;
  var clean = [];
  for (var i = 0; i < (items || []).length; i++) {
    var it = items[i];
    if (!it || !it.sessionId) continue;
    clean.push({
      sessionId: it.sessionId,
      planId: it.planId,
      planVersion: it.planVersion || 1,
      endedAtMs: it.endedAtMs,
      offsetMin: typeof it.offsetMin === "number" ? it.offsetMin : -new Date().getTimezoneOffset(),
      completedReps: it.completedReps,
      durationSec: it.durationSec,
      finished: !!it.finished,
      attempts: it.attempts || 0,
      lastErrorCode: it.lastErrorCode || ""
    });
  }
  return writeJson(outboxKey(s), clean);
}

function discardOutboxItems(session) {
  var s = session || getCloudSession();
  if (!s.accountId || !s.dataEpoch) return true;
  return removeKey(outboxKey(s));
}

// ---------- 冻结采集与待删除状态 ----------
function getCaptureFrozen() {
  var v = readJson(K_CAPTURE_FROZEN, null);
  return v && v.frozen ? v : null;
}

function freezeCapture(dataEpoch) {
  var payload = {
    frozen: true,
    dataEpoch: dataEpoch || "",
    frozenAt: Date.now()
  };
  writeJson(K_CAPTURE_FROZEN, payload);
  return payload;
}

function clearCaptureFrozen() {
  removeKey(K_CAPTURE_FROZEN);
}

function getPendingDeletion() {
  var v = readJson(K_PENDING_DELETION, null);
  return v && v.pending ? v : null;
}

function savePendingDeletion(record) {
  if (!record) {
    removeKey(K_PENDING_DELETION);
    return null;
  }
  var safe = {
    pending: true,
    envId: record.envId || "default",
    accountId: record.accountId || "",
    dataEpoch: record.dataEpoch || "",
    operationId: record.operationId || "",
    requestedAt: record.requestedAt || Date.now(),
    jobId: record.jobId || "",
    receiptToken: record.receiptToken || "",
    state: record.state || "queued_offline",
    lastCheckedAt: record.lastCheckedAt || 0
  };
  writeJson(K_PENDING_DELETION, safe);
  return safe;
}

function clearPendingDeletion() {
  removeKey(K_PENDING_DELETION);
}

// ---------- 网络与云函数契约封装 ----------
function generateId(prefix) {
  var rand = Math.floor(Math.random() * 1000000).toString(36);
  return prefix + "_" + Date.now().toString(36) + "_" + rand;
}

function checkOnline() {
  return new Promise(function (resolve) {
    if (typeof wx === "undefined" || typeof wx.getNetworkType !== "function") {
      resolve(true);
      return;
    }
    try {
      wx.getNetworkType({
        success: function (res) {
          resolve(!(res && res.networkType === "none"));
        },
        fail: function () {
          resolve(true);
        }
      });
    } catch (e) {
      resolve(true);
    }
  });
}

function isNetworkFailure(err) {
  var msg = (err && (err.errMsg || err.message || err.code)) || "";
  return /network|timeout|offline|disconnect|errcode:\s*-1|fail\s+network|NETWORK_ERROR/i.test(String(msg));
}

function callTilemoApi(action, data, options) {
  var opts = options || {};
  var session = opts.session || getCloudSession();
  var requestId = generateId("req");
  var envelope = {
    v: 1,
    action: action,
    requestId: requestId,
    data: data || {}
  };
  var epoch = opts.dataEpoch !== undefined ? opts.dataEpoch : session.dataEpoch;
  if (epoch && action !== "account.open") {
    envelope.dataEpoch = epoch;
  }

  return checkOnline().then(function (online) {
    if (!online) {
      return {
        ok: false,
        requestId: requestId,
        offline: true,
        error: {
          code: "NETWORK_ERROR",
          message: "当前未联网，请检查网络连接"
        }
      };
    }
    if (typeof wx === "undefined" || !wx.cloud || typeof wx.cloud.callFunction !== "function") {
      return {
        ok: false,
        requestId: requestId,
        offline: true,
        error: {
          code: "CLOUD_UNAVAILABLE",
          message: "云服务暂不可用，请稍后重试"
        }
      };
    }

    return new Promise(function (resolve) {
      var settled = false;
      function done(payload) {
        if (settled) return;
        settled = true;
        resolve(payload);
      }

      try {
        var ret = wx.cloud.callFunction({
          name: "tilemoApi",
          data: envelope,
          success: function (res) {
            var body = (res && res.result) || {};
            if (body && typeof body.ok === "boolean") {
              done(body);
              return;
            }
            done({
              ok: false,
              requestId: requestId,
              error: {
                code: "INVALID_RESPONSE",
                message: "云端返回格式异常，请稍后重试"
              }
            });
          },
          fail: function (err) {
            var offline = isNetworkFailure(err);
            done({
              ok: false,
              requestId: requestId,
              offline: offline,
              error: {
                code: offline ? "NETWORK_ERROR" : "CALL_FAILED",
                message: offline ? "当前未联网或网络不稳定" : "云端请求失败，请稍后重试"
              }
            });
          }
        });
        if (ret && typeof ret.then === "function") {
          ret.then(
            function (res) {
              var body = (res && res.result) || {};
              if (body && typeof body.ok === "boolean") {
                done(body);
              } else {
                done({
                  ok: false,
                  requestId: requestId,
                  error: {
                    code: "INVALID_RESPONSE",
                    message: "云端返回格式异常，请稍后重试"
                  }
                });
              }
            },
            function (err) {
              var offline = isNetworkFailure(err);
              done({
                ok: false,
                requestId: requestId,
                offline: offline,
                error: {
                  code: offline ? "NETWORK_ERROR" : "CALL_FAILED",
                  message: offline ? "当前未联网或网络不稳定" : "云端请求失败，请稍后重试"
                }
              });
            }
          );
        }
      } catch (e) {
        var offline = isNetworkFailure(e);
        done({
          ok: false,
          requestId: requestId,
          offline: offline,
          error: {
            code: offline ? "NETWORK_ERROR" : "CALL_FAILED",
            message: offline ? "当前未联网或网络不稳定" : "云端请求失败，请稍后重试"
          }
        });
      }
    });
  });
}

// ---------- 业务动作：恢复、重试待提交、优先提交离线删除 ----------
function applyAccountPayload(prevSession, payload, markSynced) {
  var next = Object.assign({}, prevSession || getCloudSession());
  if (!payload || typeof payload !== "object") return next;
  if (payload.accountId) next.accountId = payload.accountId;
  if (payload.dataEpoch) next.dataEpoch = payload.dataEpoch;
  if (payload.status) next.status = payload.status;
  if (payload.consentVersion) next.consentVersion = payload.consentVersion;
  if (payload.consentedAt) next.consentedAt = payload.consentedAt;
  if (typeof payload.revision === "number") next.revision = payload.revision;
  if (payload.preferences) {
    next.preferences = {
      dailyGoalGroups: typeof payload.preferences.dailyGoalGroups === "number"
        ? payload.preferences.dailyGoalGroups
        : next.preferences.dailyGoalGroups,
      defaultPlanId: payload.preferences.defaultPlanId || next.preferences.defaultPlanId,
      version: typeof payload.preferences.version === "number"
        ? payload.preferences.version
        : next.preferences.version
    };
  }
  if (payload.today) {
    next.today = {
      dayKey: payload.today.dayKey || next.today.dayKey,
      goalGroups: typeof payload.today.goalGroups === "number" ? payload.today.goalGroups : next.preferences.dailyGoalGroups,
      completedCount: typeof payload.today.completedCount === "number" ? payload.today.completedCount : 0,
      partialCount: typeof payload.today.partialCount === "number" ? payload.today.partialCount : 0,
      hasRecords: !!(payload.today.hasRecords || payload.today.completedCount > 0 || payload.today.partialCount > 0)
    };
  }
  if (payload.stats) {
    next.stats = {
      totalDays: typeof payload.stats.totalDays === "number" ? payload.stats.totalDays : next.stats.totalDays,
      completedSessions: typeof payload.stats.completedSessions === "number" ? payload.stats.completedSessions : next.stats.completedSessions,
      totalSessions: typeof payload.stats.totalSessions === "number" ? payload.stats.totalSessions : next.stats.totalSessions,
      streakCurrent: typeof payload.stats.streakCurrent === "number" ? payload.stats.streakCurrent : next.stats.streakCurrent
    };
  }
  if (payload.status === "active") {
    next.enabled = true;
    next.verified = true;
  } else if (payload.status === "deleting") {
    next.verified = true;
  }
  if (markSynced) {
    next.lastSyncedAt = Date.now();
  }
  return saveCloudSession(next);
}

function finalizeCompletedDeletion(session) {
  var cur = session || getCloudSession();
  if (cur.accountId && cur.dataEpoch) {
    discardOutboxItems(cur);
  }
  clearPendingDeletion();
  clearCaptureFrozen();
  return resetCloudSession();
}

function retryOutbox(session) {
  var s = session || getCloudSession();
  if (getCaptureFrozen() || getPendingDeletion()) {
    return Promise.resolve({ ok: false, frozen: true, sent: 0, remaining: getOutboxItems(s).length });
  }
  if (!isCloudReady(s)) {
    return Promise.resolve({ ok: false, unverified: true, sent: 0, remaining: getOutboxItems(s).length });
  }
  var items = getOutboxItems(s);
  if (!items.length) {
    return Promise.resolve({ ok: true, sent: 0, remaining: 0 });
  }

  var remaining = [];
  var sent = 0;
  var lastError = null;
  var stopped = false;
  var idx = 0;

  function step() {
    if (idx >= items.length) {
      setOutboxItems(remaining, s);
      if (sent > 0) {
        s.lastSyncedAt = Date.now();
        saveCloudSession(s);
      }
      return Promise.resolve({
        ok: remaining.length === 0,
        sent: sent,
        remaining: remaining.length,
        error: lastError
      });
    }
    var item = items[idx++];
    if (stopped) {
      remaining.push(item);
      return step();
    }
    return callTilemoApi("session.create", {
      sessionId: item.sessionId,
      planId: item.planId,
      planVersion: item.planVersion || 1,
      endedAtMs: item.endedAtMs,
      offsetMin: item.offsetMin,
      completedReps: item.completedReps,
      durationSec: item.durationSec,
      finished: !!item.finished
    }, { session: s }).then(function (res) {
      if (res.ok) {
        sent += 1;
        if (res.data && res.data.day) {
          s = applyAccountPayload(s, {
            revision: res.data.revision,
            today: res.data.day
          }, true);
        }
      } else {
        var code = (res.error && res.error.code) || "CALL_FAILED";
        item.attempts = (item.attempts || 0) + 1;
        item.lastErrorCode = code;
        remaining.push(item);
        lastError = res.error;
        if (code === "STALE_EPOCH" || code === "ACCOUNT_DELETING" || code === "AUTH_REQUIRED" || code === "CONSENT_REQUIRED" || code === "NETWORK_ERROR") {
          stopped = true;
        }
      }
      return step();
    });
  }

  return step();
}

// 恢复联网并重新核验原微信身份后，优先提交本机排队的删除请求
function processPendingDeletionIfOnline() {
  var pending = getPendingDeletion();
  if (!pending) {
    return Promise.resolve({ handled: false, pending: null });
  }
  if (pending.state === "processing" && pending.jobId && pending.receiptToken) {
    return refreshDeletionStatus(pending).then(function (res) {
      return { handled: true, pending: getPendingDeletion(), result: res };
    });
  }
  if (pending.state !== "queued_offline" && pending.state !== "retry_needed") {
    return Promise.resolve({ handled: false, pending: pending });
  }

  var offsetMin = -new Date().getTimezoneOffset();
  return callTilemoApi("account.resume", {
    offsetMin: offsetMin,
    lastDataEpoch: pending.dataEpoch
  }, { dataEpoch: pending.dataEpoch }).then(function (resumeRes) {
    if (!resumeRes.ok) {
      var code = (resumeRes.error && resumeRes.error.code) || "";
      if (resumeRes.offline || code === "NETWORK_ERROR" || code === "CLOUD_UNAVAILABLE") {
        return {
          handled: true,
          offline: true,
          pending: pending,
          error: resumeRes.error
        };
      }
      if (code === "STALE_EPOCH") {
        finalizeCompletedDeletion(getCloudSession());
        return {
          handled: true,
          completed: true,
          pending: null
        };
      }
      return {
        handled: true,
        pending: pending,
        error: resumeRes.error
      };
    }

    var data = resumeRes.data || {};
    if (pending.accountId && data.accountId && data.accountId !== pending.accountId) {
      // 微信身份与原删除意图不匹配，禁止跨账号提交
      return {
        handled: true,
        identityMismatch: true,
        pending: pending,
        error: {
          code: "IDENTITY_MISMATCH",
          message: "当前微信身份与原删除请求不匹配，请使用原微信账号操作"
        }
      };
    }
    if (pending.dataEpoch && data.dataEpoch && data.dataEpoch !== pending.dataEpoch) {
      finalizeCompletedDeletion(getCloudSession());
      return {
        handled: true,
        completed: true,
        pending: null
      };
    }

    return callTilemoApi("account.delete", {
      dataEpoch: pending.dataEpoch,
      confirmed: true,
      operationId: pending.operationId
    }, { dataEpoch: pending.dataEpoch }).then(function (delRes) {
      if (!delRes.ok) {
        if (delRes.offline) {
          return { handled: true, offline: true, pending: pending, error: delRes.error };
        }
        var updatedFail = savePendingDeletion(Object.assign({}, pending, {
          state: "retry_needed",
          lastCheckedAt: Date.now()
        }));
        return { handled: true, pending: updatedFail, error: delRes.error };
      }
      var d = delRes.data || {};
      var nextState = d.state || "processing";
      if (nextState === "completed") {
        finalizeCompletedDeletion(getCloudSession());
        return { handled: true, completed: true, pending: null, result: delRes };
      }
      var updated = savePendingDeletion(Object.assign({}, pending, {
        jobId: d.jobId || pending.jobId,
        receiptToken: d.receiptToken || pending.receiptToken,
        state: nextState,
        lastCheckedAt: Date.now()
      }));
      var curSession = getCloudSession();
      curSession.status = "deleting";
      saveCloudSession(curSession);
      return { handled: true, pending: updated, result: delRes };
    });
  });
}

function refreshDeletionStatus(pendingOverride) {
  var pending = pendingOverride || getPendingDeletion();
  if (!pending || !pending.jobId || !pending.receiptToken) {
    return Promise.resolve({
      ok: false,
      error: { code: "NO_DELETION_JOB", message: "当前没有可查询的删除任务" }
    });
  }
  return callTilemoApi("deletion.status", {
    jobId: pending.jobId,
    receiptToken: pending.receiptToken
  }, { dataEpoch: pending.dataEpoch }).then(function (res) {
    if (!res.ok) {
      return res;
    }
    var state = (res.data && res.data.state) || "processing";
    if (state === "completed") {
      finalizeCompletedDeletion(getCloudSession());
      return { ok: true, completed: true, state: "completed", data: res.data };
    }
    var updated = savePendingDeletion(Object.assign({}, pending, {
      state: state,
      lastCheckedAt: Date.now()
    }));
    return { ok: true, completed: false, state: state, pending: updated, data: res.data };
  });
}

function formatSyncTime(ts) {
  if (!ts || ts <= 0) return "尚未同步";
  var d = new Date(ts);
  var pad = function (n) { return (n < 10 ? "0" : "") + n; };
  return (
    d.getFullYear() +
    "-" +
    pad(d.getMonth() + 1) +
    "-" +
    pad(d.getDate()) +
    " " +
    pad(d.getHours()) +
    ":" +
    pad(d.getMinutes())
  );
}

function getPlanNameById(planId) {
  for (var i = 0; i < DEFAULT_PLANS.length; i++) {
    if (DEFAULT_PLANS[i].id === planId) return DEFAULT_PLANS[i].name;
  }
  return planId || "入门";
}

module.exports = {
  STORAGE_PREFIX: STORAGE_PREFIX,
  K_DEVICE_PREFS: K_DEVICE_PREFS,
  K_CLOUD_SESSION: K_CLOUD_SESSION,
  K_PENDING_DELETION: K_PENDING_DELETION,
  K_CAPTURE_FROZEN: K_CAPTURE_FROZEN,
  CONSENT_VERSION: CONSENT_VERSION,
  DEFAULT_PLANS: DEFAULT_PLANS,
  DEFAULT_DEVICE_PREFS: DEFAULT_DEVICE_PREFS,
  DEFAULT_CLOUD_PREFS: DEFAULT_CLOUD_PREFS,
  getDevicePrefs: getDevicePrefs,
  setDevicePrefs: setDevicePrefs,
  resetDevicePrefs: resetDevicePrefs,
  getCloudSession: getCloudSession,
  saveCloudSession: saveCloudSession,
  resetCloudSession: resetCloudSession,
  isCloudReady: isCloudReady,
  outboxKey: outboxKey,
  getOutboxItems: getOutboxItems,
  setOutboxItems: setOutboxItems,
  discardOutboxItems: discardOutboxItems,
  getCaptureFrozen: getCaptureFrozen,
  freezeCapture: freezeCapture,
  clearCaptureFrozen: clearCaptureFrozen,
  getPendingDeletion: getPendingDeletion,
  savePendingDeletion: savePendingDeletion,
  clearPendingDeletion: clearPendingDeletion,
  generateId: generateId,
  checkOnline: checkOnline,
  callTilemoApi: callTilemoApi,
  applyAccountPayload: applyAccountPayload,
  finalizeCompletedDeletion: finalizeCompletedDeletion,
  retryOutbox: retryOutbox,
  processPendingDeletionIfOnline: processPendingDeletionIfOnline,
  refreshDeletionStatus: refreshDeletionStatus,
  formatSyncTime: formatSyncTime,
  getPlanNameById: getPlanNameById
};
