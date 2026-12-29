// 云端分页快照导出与临时文件生命周期管理
// 严禁读取旧本地 store.exportAll()，严禁将不完整的本地缓存冒充全量导出。
var core = require("./core");

var DEFAULT_PAGE_LIMIT = 100;
var DEFAULT_MAX_CHUNK_BYTES = 1800 * 1024; // 约 1.8 MB，避免触及微信本地文件大小限制
var MAX_PAGES = 500;

var FORBIDDEN_KEYS = {
  openId: true,
  openid: true,
  unionId: true,
  unionid: true,
  subject: true,
  identities: true,
  identity: true,
  token: true,
  accessToken: true,
  receiptToken: true,
  secret: true,
  appSecret: true,
  credentials: true
};

var activeExportPaths = {};

function hasActivePaths() {
  for (var k in activeExportPaths) {
    if (Object.prototype.hasOwnProperty.call(activeExportPaths, k)) return true;
  }
  return false;
}

function isExportFileName(name) {
  return /^(tilemo-export-|tgm-data-).+\.json$/.test(name);
}

function removeInactive() {
  var fs = wx.getFileSystemManager();
  var directory = wx.env.USER_DATA_PATH;
  var list = fs.readdirSync(directory) || [];
  for (var i = 0; i < list.length; i++) {
    var name = list[i];
    if (isExportFileName(name)) {
      var fullPath = directory + "/" + name;
      if (!activeExportPaths[fullPath]) {
        fs.unlinkSync(fullPath);
      }
    }
  }
}

function utf8ByteLength(str) {
  var s = String(str || "");
  var bytes = 0;
  for (var i = 0; i < s.length; i++) {
    var code = s.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function sanitizeValue(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    var arr = [];
    for (var i = 0; i < value.length; i++) {
      arr.push(sanitizeValue(value[i]));
    }
    return arr;
  }
  if (typeof value === "object") {
    var out = {};
    for (var k in value) {
      if (!Object.prototype.hasOwnProperty.call(value, k)) continue;
      if (FORBIDDEN_KEYS[k]) continue;
      out[k] = sanitizeValue(value[k]);
    }
    return out;
  }
  return value;
}

function defaultCallExport(params, dataEpoch) {
  return new Promise(function (resolve) {
    if (typeof wx === "undefined" || !wx.cloud || typeof wx.cloud.callFunction !== "function") {
      resolve({
        ok: false,
        error: { code: "CLOUD_UNAVAILABLE", message: "云服务暂不可用，请稍后重试" }
      });
      return;
    }
    var reqId = "req_exp_" + Date.now().toString(36) + "_" + Math.floor(Math.random() * 100000).toString(36);
    var settled = false;
    function done(res) {
      if (settled) return;
      settled = true;
      resolve(res);
    }
    try {
      var ret = wx.cloud.callFunction({
        name: "tilemoApi",
        data: {
          v: 1,
          action: "data.export",
          requestId: reqId,
          dataEpoch: dataEpoch || "",
          data: params
        },
        success: function (res) {
          done((res && res.result) || { ok: false, error: { code: "INVALID_RESPONSE", message: "导出响应异常" } });
        },
        fail: function () {
          done({ ok: false, error: { code: "NETWORK_ERROR", message: "网络异常，导出已中断" } });
        }
      });
      if (ret && typeof ret.then === "function") {
        ret.then(
          function (res) {
            done((res && res.result) || { ok: false, error: { code: "INVALID_RESPONSE", message: "导出响应异常" } });
          },
          function () {
            done({ ok: false, error: { code: "NETWORK_ERROR", message: "网络异常，导出已中断" } });
          }
        );
      }
    } catch (e) {
      done({ ok: false, error: { code: "CALL_FAILED", message: "导出请求失败" } });
    }
  });
}

// 按修订上限顺序分页拉取云端完整快照
function fetchCloudSnapshot(options) {
  var opts = options || {};
  var limit = opts.limit || DEFAULT_PAGE_LIMIT;
  var callExport = opts.callExport || function (params) {
    return defaultCallExport(params, opts.dataEpoch);
  };

  var snapshotRevision = null;
  var exportedAt = "";
  var preferences = null;
  var sessions = [];
  var dailyStatsMap = {};
  var dailyStats = [];
  var seenSessionIds = {};
  var cursor = null;
  var pageCount = 0;

  function fetchNext() {
    if (pageCount >= MAX_PAGES) {
      return Promise.reject(new Error("EXPORT_PAGE_LIMIT_EXCEEDED"));
    }
    var reqParams = { limit: limit };
    if (cursor !== null && cursor !== undefined && cursor !== "") {
      reqParams.cursor = cursor;
    }
    if (snapshotRevision !== null) {
      reqParams.revision = snapshotRevision;
    }

    return Promise.resolve(callExport(reqParams)).then(function (res) {
      if (!res || !res.ok) {
        var err = new Error((res && res.error && res.error.message) || "云端导出失败");
        err.code = (res && res.error && res.error.code) || "EXPORT_FAILED";
        throw err;
      }
      pageCount += 1;
      var payload = res.data || {};
      if (pageCount === 1) {
        snapshotRevision = typeof payload.revision === "number" ? payload.revision : 0;
        exportedAt = payload.exportedAt || new Date().toISOString();
        preferences = sanitizeValue(payload.preferences || null);
      }

      var pageSessions = Array.isArray(payload.sessions) ? payload.sessions : [];
      for (var i = 0; i < pageSessions.length; i++) {
        var item = sanitizeValue(pageSessions[i]);
        if (!item) continue;
        // 严格过滤超过首页修订上限的并发新增记录
        if (typeof item.revision === "number" && snapshotRevision !== null && item.revision > snapshotRevision) {
          continue;
        }
        if (item.sessionId) {
          if (seenSessionIds[item.sessionId]) continue;
          seenSessionIds[item.sessionId] = true;
        }
        sessions.push(item);
      }

      var pageStats = Array.isArray(payload.dailyStats) ? payload.dailyStats : [];
      for (var j = 0; j < pageStats.length; j++) {
        var st = sanitizeValue(pageStats[j]);
        if (!st || !st.dayKey) continue;
        if (!dailyStatsMap[st.dayKey]) {
          dailyStatsMap[st.dayKey] = true;
          dailyStats.push(st);
        }
      }

      var nextCursor = payload.nextCursor;
      var hasMore = payload.hasMore === undefined ? !!nextCursor : !!payload.hasMore && !!nextCursor;
      if (hasMore) {
        if (nextCursor === cursor) {
          throw new Error("EXPORT_CURSOR_STUCK");
        }
        cursor = nextCursor;
        return fetchNext();
      }

      return {
        schemaVersion: 1,
        source: "wechat_cloud",
        exportedAt: exportedAt,
        snapshotRevision: snapshotRevision,
        preferences: preferences,
        dailyStats: dailyStats,
        sessions: sessions,
        totalSessions: sessions.length,
        pageCount: pageCount
      };
    });
  }

  return fetchNext();
}

// 按字节阈值切分为单卷或多卷 JSON 字符串
function buildExportParts(snapshot, maxChunkBytes) {
  var limitBytes = maxChunkBytes || DEFAULT_MAX_CHUNK_BYTES;
  var dateTag = core.todayKey();
  var basePayload = {
    schemaVersion: snapshot.schemaVersion || 1,
    source: "wechat_cloud",
    exportedAt: snapshot.exportedAt,
    snapshotRevision: snapshot.snapshotRevision,
    partIndex: 1,
    partCount: 1,
    totalSessions: snapshot.sessions.length,
    preferences: snapshot.preferences,
    dailyStats: snapshot.dailyStats,
    sessions: snapshot.sessions
  };
  var singleJson = JSON.stringify(basePayload, null, 2);
  if (utf8ByteLength(singleJson) <= limitBytes || snapshot.sessions.length <= 1) {
    return [
      {
        fileName: "tilemo-export-" + dateTag + ".json",
        content: singleJson,
        partIndex: 1,
        partCount: 1,
        sessionCount: snapshot.sessions.length
      }
    ];
  }

  var groups = [];
  var current = [];
  var firstPartBase = {
    schemaVersion: snapshot.schemaVersion || 1,
    source: "wechat_cloud",
    exportedAt: snapshot.exportedAt,
    snapshotRevision: snapshot.snapshotRevision,
    partIndex: 1,
    partCount: 99,
    totalSessions: snapshot.sessions.length,
    preferences: snapshot.preferences,
    dailyStats: snapshot.dailyStats,
    sessions: []
  };
  var nextPartBase = {
    schemaVersion: snapshot.schemaVersion || 1,
    source: "wechat_cloud",
    exportedAt: snapshot.exportedAt,
    snapshotRevision: snapshot.snapshotRevision,
    partIndex: 99,
    partCount: 99,
    totalSessions: snapshot.sessions.length,
    preferences: snapshot.preferences,
    dailyStats: [],
    sessions: []
  };

  for (var i = 0; i < snapshot.sessions.length; i++) {
    var ses = snapshot.sessions[i];
    var candidate = current.concat([ses]);
    var template = groups.length === 0 ? firstPartBase : nextPartBase;
    var probe = Object.assign({}, template, { sessions: candidate });
    var size = utf8ByteLength(JSON.stringify(probe, null, 2));
    if (size > limitBytes && current.length > 0) {
      groups.push(current);
      current = [ses];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) {
    groups.push(current);
  }

  var totalParts = groups.length;
  var parts = [];
  for (var p = 0; p < totalParts; p++) {
    var partPayload = {
      schemaVersion: snapshot.schemaVersion || 1,
      source: "wechat_cloud",
      exportedAt: snapshot.exportedAt,
      snapshotRevision: snapshot.snapshotRevision,
      partIndex: p + 1,
      partCount: totalParts,
      totalSessions: snapshot.sessions.length,
      preferences: snapshot.preferences,
      dailyStats: p === 0 ? snapshot.dailyStats : [],
      sessions: groups[p]
    };
    parts.push({
      fileName: "tilemo-export-" + dateTag + "-part-" + (p + 1) + "-of-" + totalParts + ".json",
      content: JSON.stringify(partPayload, null, 2),
      partIndex: p + 1,
      partCount: totalParts,
      sessionCount: groups[p].length
    });
  }
  return parts;
}

function shareSingleFile(filePath, fileName) {
  return new Promise(function (resolve) {
    var settled = false;
    function done(result) {
      if (settled) return;
      settled = true;
      resolve(result || {});
    }
    try {
      wx.shareFileMessage({
        filePath: filePath,
        fileName: fileName,
        complete: function (res) {
          done(res);
        },
        fail: function (res) {
          done(res);
        },
        success: function (res) {
          done(res);
        }
      });
    } catch (e) {
      done({ errMsg: "shareFileMessage:fail" });
    }
  });
}

function promptNextPart(partIndex, totalParts) {
  return new Promise(function (resolve) {
    if (typeof wx === "undefined" || typeof wx.showModal !== "function") {
      resolve(true);
      return;
    }
    wx.showModal({
      title: "分卷导出（" + partIndex + "/" + totalParts + "）",
      content: "上一分卷已处理，是否继续发送第 " + partIndex + " / " + totalParts + " 卷？",
      confirmText: "发送下一卷",
      cancelText: "结束导出",
      success: function (res) {
        resolve(!!(res && res.confirm));
      },
      fail: function () {
        resolve(false);
      }
    });
  });
}

function cleanupPaths(fs, paths) {
  var cleanupError = null;
  for (var i = 0; i < paths.length; i++) {
    var p = paths[i];
    delete activeExportPaths[p];
    try {
      if (fs && typeof fs.unlinkSync === "function") {
        fs.unlinkSync(p);
      }
    } catch (e) {
      cleanupError = e;
    }
  }
  return cleanupError;
}

// 执行完整云端分页快照导出与分卷分享，结束或取消后清除全部临时文件
function exportCloudSnapshot(options) {
  var opts = options || {};
  if (hasActivePaths()) {
    return Promise.resolve({ ok: false, busy: true, message: "正在导出，请稍候" });
  }
  if (typeof wx.shareFileMessage !== "function") {
    wx.showToast({ title: "当前微信版本暂不支持发送导出文件", icon: "none" });
    return Promise.resolve({ ok: false, unsupported: true, message: "当前微信版本暂不支持发送导出文件" });
  }

  var fs;
  var directory;
  try {
    fs = wx.getFileSystemManager();
    directory = wx.env.USER_DATA_PATH;
    if (!fs || !directory) throw new Error("NO_FS");
  } catch (e) {
    wx.showToast({ title: "无法访问临时导出目录", icon: "none" });
    return Promise.resolve({ ok: false, message: "无法访问临时导出目录" });
  }

  var writtenPaths = [];
  var sharedCount = 0;
  var cancelled = false;

  return fetchCloudSnapshot(opts)
    .then(function (snapshot) {
      if (opts.onSnapshot) opts.onSnapshot(snapshot);
      var parts = buildExportParts(snapshot, opts.maxChunkBytes);
      var filesToShare = [];

      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        var filePath = directory + "/" + part.fileName;
        activeExportPaths[filePath] = true;
        fs.writeFileSync(filePath, part.content, "utf8");
        writtenPaths.push(filePath);
        filesToShare.push({ path: filePath, name: part.fileName, partIndex: part.partIndex, partCount: part.partCount });
      }

      var idx = 0;
      function shareNext() {
        if (idx >= filesToShare.length) {
          return Promise.resolve({
            ok: !cancelled,
            cancelled: cancelled,
            partCount: filesToShare.length,
            sharedCount: sharedCount,
            totalSessions: snapshot.totalSessions,
            snapshotRevision: snapshot.snapshotRevision
          });
        }
        var current = filesToShare[idx++];
        var readyPromise = idx === 1
          ? Promise.resolve(true)
          : promptNextPart(current.partIndex, current.partCount);

        return readyPromise.then(function (proceed) {
          if (!proceed) {
            cancelled = true;
            return {
              ok: false,
              cancelled: true,
              partCount: filesToShare.length,
              sharedCount: sharedCount,
              totalSessions: snapshot.totalSessions,
              snapshotRevision: snapshot.snapshotRevision
            };
          }
          return shareSingleFile(current.path, current.name).then(function (result) {
            var msg = (result && result.errMsg) || "";
            if (/cancel/i.test(msg)) {
              cancelled = true;
              return {
                ok: false,
                cancelled: true,
                partCount: filesToShare.length,
                sharedCount: sharedCount,
                totalSessions: snapshot.totalSessions,
                snapshotRevision: snapshot.snapshotRevision
              };
            }
            if (/fail/i.test(msg)) {
              var err = new Error("发送导出文件失败");
              err.code = "SHARE_FAILED";
              throw err;
            }
            sharedCount += 1;
            return shareNext();
          });
        });
      }

      return shareNext();
    })
    .then(function (res) {
      var cleanupErr = cleanupPaths(fs, writtenPaths);
      if (cleanupErr) {
        wx.showToast({ title: "导出临时文件清理失败，请在设置中重试", icon: "none" });
      } else if (res.ok) {
        wx.showToast({
          title: res.partCount > 1 ? "已分 " + res.partCount + " 卷导出" : "导出文件已发送",
          icon: "none"
        });
      }
      return res;
    })
    .catch(function (err) {
      cleanupPaths(fs, writtenPaths);
      var msg = (err && err.message) || "导出失败，请稍后重试";
      if (!opts.silentToast) {
        wx.showToast({ title: msg, icon: "none" });
      }
      return {
        ok: false,
        error: { code: (err && err.code) || "EXPORT_FAILED", message: msg }
      };
    });
}

module.exports = {
  DEFAULT_PAGE_LIMIT: DEFAULT_PAGE_LIMIT,
  DEFAULT_MAX_CHUNK_BYTES: DEFAULT_MAX_CHUNK_BYTES,
  utf8ByteLength: utf8ByteLength,
  sanitizeValue: sanitizeValue,
  fetchCloudSnapshot: fetchCloudSnapshot,
  buildExportParts: buildExportParts,
  removeInactive: removeInactive,
  exportCloudSnapshot: exportCloudSnapshot,
  isSharing: hasActivePaths
};
