// 云端快照分页全量导出与临时文件清理（P3 / T10）：
// 1. 通过 data.export 按游标分页拉取快照范围内全量云端 JSON（不含 openId/userId/密钥）；
// 2. 绝不以不完整的本机内存缓存冒充全量导出；
// 3. 受容量限制时支持按卷拆分；
// 4. 分享/发送、失败或取消后立即删除临时导出文件，绝不在取消分享时回退写入剪贴板。

var core = require("./core");
var cloudEnv = require("../config/cloud-env");

var ERROR_CODES = cloudEnv.ERROR_CODES;
var DEFAULT_MAX_VOLUME_BYTES = 1024 * 1024; // 单卷默认上限 1MB
var MAX_EXPORT_PAGES = 200;
var SENSITIVE_KEYS = {
  openId: true,
  openid: true,
  unionId: true,
  unionid: true,
  userId: true,
  userid: true,
  secret: true,
  appSecret: true,
  token: true,
  accessToken: true,
  receiptToken: true
};

var activeBackupPaths = [];

function isExportFileName(name) {
  return (
    /^tilemo-export-\d{4}-\d{2}-\d{2}(?:-part\d+-of-\d+)?\.json$/.test(name) ||
    /^tgm-data-\d{4}-\d{2}-\d{2}\.json$/.test(name)
  );
}

function isPathActive(filePath) {
  for (var i = 0; i < activeBackupPaths.length; i++) {
    if (activeBackupPaths[i] === filePath) return true;
  }
  return false;
}

function stripSensitive(value) {
  if (Array.isArray(value)) {
    return value.map(stripSensitive);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  var out = {};
  var keys = Object.keys(value);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (SENSITIVE_KEYS[k]) continue;
    out[k] = stripSensitive(value[k]);
  }
  return out;
}

function byteLength(str) {
  if (typeof Buffer !== "undefined" && typeof Buffer.byteLength === "function") {
    return Buffer.byteLength(str, "utf8");
  }
  // 小程序 JS 运行时无 Node Buffer，按 UTF-16 码元循环精确计算 UTF-8 字节数（零分配）
  var bytes = 0;
  var len = str.length;
  for (var i = 0; i < len; i++) {
    var code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        var next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      // 孤立高代理按 UTF-8 替换字符 U+FFFD 计 3 字节，不抛 URIError
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function countNewlines(str) {
  var count = 0;
  var idx = -1;
  while ((idx = str.indexOf("\n", idx + 1)) !== -1) {
    count += 1;
  }
  return count;
}

function removeInactive() {
  var fs = wx.getFileSystemManager();
  var directory = wx.env.USER_DATA_PATH;
  if (!fs || typeof fs.readdirSync !== "function") return;
  fs.readdirSync(directory).forEach(function (name) {
    if (isExportFileName(name)) {
      var path = directory + "/" + name;
      if (!isPathActive(path)) fs.unlinkSync(path);
    }
  });
}

function removePaths(paths) {
  var fs = wx.getFileSystemManager();
  var failed = null;
  for (var i = 0; i < paths.length; i++) {
    try {
      if (fs && typeof fs.unlinkSync === "function") {
        fs.unlinkSync(paths[i]);
      }
    } catch (e) {
      failed = e;
    }
  }
  return failed;
}

// 按游标分页拉取云端一致性快照全量数据（绝不以本地缓存兜底）
function fetchFullCloudExport(container, options) {
  var opts = options || {};
  if (!container || typeof container.exportCloudData !== "function" || !container.isCloudRecordingEnabled()) {
    return Promise.resolve({
      ok: false,
      error: {
        code: ERROR_CODES.CONSENT_REQUIRED,
        message: "尚未开启云端记录，无法导出云端数据。"
      }
    });
  }

  var pageLimit = typeof opts.pageLimit === "number" && opts.pageLimit > 0 ? opts.pageLimit : 200;
  var allSessions = [];
  var dailyStatsMap = {};
  var dailyStatsList = [];
  var accountPrefs = null;
  var summary = null;
  var snapshotRevision = null;
  var exportedAt = null;
  var pagesFetched = 0;

  function fetchNext(cursor) {
    if (pagesFetched >= MAX_EXPORT_PAGES) {
      return Promise.resolve({
        ok: false,
        error: {
          code: ERROR_CODES.INTERNAL,
          message: "导出页数超出限制，请稍后重试。"
        }
      });
    }
    var req = { limit: pageLimit };
    if (cursor) req.cursor = cursor;

    return container.exportCloudData(req, opts.callOptions).then(function (res) {
      if (!res || !res.ok || !res.data) {
        return {
          ok: false,
          error: (res && res.error) || {
            code: ERROR_CODES.TEMPORARY,
            message: "云端数据导出失败，请检查网络后重试。"
          }
        };
      }

      pagesFetched += 1;
      var data = res.data;
      if (snapshotRevision === null && typeof data.snapshotRevision === "number") {
        snapshotRevision = data.snapshotRevision;
      } else if (
        snapshotRevision !== null &&
        typeof data.snapshotRevision === "number" &&
        data.snapshotRevision !== snapshotRevision
      ) {
        return {
          ok: false,
          error: {
            code: ERROR_CODES.STALE_EPOCH,
            message: "导出快照版本发生变化，请重新发起导出。"
          }
        };
      }

      if (!exportedAt && data.exportedAt) exportedAt = data.exportedAt;
      if (!accountPrefs && data.preferences) accountPrefs = stripSensitive(data.preferences);
      if (!summary && data.summary) summary = stripSensitive(data.summary);

      var sessions = Array.isArray(data.sessions) ? data.sessions : [];
      for (var i = 0; i < sessions.length; i++) {
        allSessions.push(stripSensitive(sessions[i]));
      }

      var days = Array.isArray(data.dailyStats)
        ? data.dailyStats
        : Array.isArray(data.days)
          ? data.days
          : [];
      for (var j = 0; j < days.length; j++) {
        var d = stripSensitive(days[j]);
        if (d && d.dayKey && !dailyStatsMap[d.dayKey]) {
          dailyStatsMap[d.dayKey] = d;
          dailyStatsList.push(d);
        }
      }

      if (data.nextCursor) {
        return fetchNext(data.nextCursor);
      }

      var fallbackState = !accountPrefs || !summary ? container.getState() : null;
      var payload = {
        formatVersion: 1,
        schema: "tilemo.wx.cloud.export.v1",
        exportedAt: exportedAt || new Date().toISOString(),
        snapshotRevision: snapshotRevision || 0,
        preferences: accountPrefs || stripSensitive(fallbackState && fallbackState.preferences),
        summary: summary || stripSensitive(fallbackState && fallbackState.summary),
        dailyStats: dailyStatsList,
        sessions: allSessions
      };

      return {
        ok: true,
        pagesFetched: pagesFetched,
        payload: payload
      };
    });
  }

  return fetchNext(null);
}

// 容量超限时按卷拆分导出内容，保证每卷为独立合法 JSON 且可完整还原。
function splitExportVolumes(payload, options) {
  var opts = options || {};
  var maxBytes =
    typeof opts.maxVolumeBytes === "number" && opts.maxVolumeBytes > 512
      ? opts.maxVolumeBytes
      : DEFAULT_MAX_VOLUME_BYTES;
  var dateStr = opts.dateStr || core.todayKey();
  var singleJson = JSON.stringify(payload, null, 2);

  if (byteLength(singleJson) <= maxBytes) {
    return [
      {
        part: 1,
        totalParts: 1,
        fileName: "tilemo-export-" + dateStr + ".json",
        content: singleJson,
        sessionsCount: (payload.sessions || []).length
      }
    ];
  }

  var sessions = Array.isArray(payload.sessions) ? payload.sessions : [];

  function buildChunkObj(chunkSessions, partIdx, totalParts) {
    return {
      formatVersion: payload.formatVersion || 1,
      schema: payload.schema || "tilemo.wx.cloud.export.v1",
      exportedAt: payload.exportedAt,
      snapshotRevision: payload.snapshotRevision,
      volume: { part: partIdx, totalParts: totalParts },
      preferences: partIdx === 1 ? payload.preferences : undefined,
      summary: partIdx === 1 ? payload.summary : undefined,
      dailyStats: partIdx === 1 ? payload.dailyStats : [],
      sessions: chunkSessions
    };
  }

  // 每条记录仅序列化一次：统计本身 UTF-8 字节数及内部换行后的 4 空格缩进开销
  var itemBytesList = new Array(sessions.length);
  for (var i = 0; i < sessions.length; i++) {
    var rawItem = JSON.stringify(sessions[i], null, 2);
    if (rawItem === undefined) rawItem = "null";
    itemBytesList[i] = byteLength(rawItem) + countNewlines(rawItem) * 4;
  }

  // 以 1 位数 part / totalParts 计算空卷基准字节数，后续按实际位数精确补差
  var firstBaseBytes1 = byteLength(JSON.stringify(buildChunkObj([], 1, 1), null, 2));
  var laterBaseBytes1 = byteLength(JSON.stringify(buildChunkObj([], 2, 1), null, 2));

  function packBuckets(totalDigits) {
    var totalExtra = totalDigits - 1;
    var totalPlaceholder = Math.pow(10, totalDigits) - 1;
    var packed = [];
    var current = [];
    var currentBytes = firstBaseBytes1 + totalExtra;

    for (var idx = 0; idx < sessions.length; idx++) {
      var itemBytes = itemBytesList[idx];
      // JSON.stringify(..., null, 2) 对 sessions 数组的格式化开销：
      // - 首项将 "[]" 展开为 "[\n    " + item + "\n  ]"，相对 itemBytes 增加 5 + 3 = 8 字节；
      // - 后续项前插入 ",\n    "，相对 itemBytes 增加 6 字节。
      var nextBytes = current.length === 0 ? currentBytes + itemBytes + 8 : currentBytes + itemBytes + 6;
      var overflow = current.length > 0 && nextBytes > maxBytes;

      // 临界边界处用真实序列化长度兜底，确保多条记录分卷绝不超出 maxBytes
      if (!overflow && current.length > 0 && maxBytes - nextBytes < 16) {
        var partIdx = packed.length + 1;
        var actualBytes = byteLength(
          JSON.stringify(buildChunkObj(current.concat([sessions[idx]]), partIdx, totalPlaceholder), null, 2)
        );
        if (actualBytes > maxBytes) {
          overflow = true;
        } else {
          nextBytes = actualBytes;
        }
      }

      if (overflow) {
        packed.push(current);
        current = [sessions[idx]];
        var nextPartIdx = packed.length + 1;
        currentBytes = laterBaseBytes1 + (String(nextPartIdx).length - 1) + totalExtra + itemBytes + 8;
      } else {
        current.push(sessions[idx]);
        currentBytes = nextBytes;
      }
    }
    if (current.length > 0 || packed.length === 0) {
      packed.push(current);
    }
    return packed;
  }

  // 动态按实际总卷数位数收敛（1 -> 2 -> 3...），避免 >=100 卷时 totalParts 位数估算偏小
  var assumedTotalDigits = 1;
  var buckets = packBuckets(assumedTotalDigits);
  while (String(buckets.length).length > assumedTotalDigits) {
    assumedTotalDigits = String(buckets.length).length;
    buckets = packBuckets(assumedTotalDigits);
  }

  var total = buckets.length;
  var volumes = [];
  for (var p = 0; p < total; p++) {
    var partNum = p + 1;
    var obj = buildChunkObj(buckets[p], partNum, total);
    volumes.push({
      part: partNum,
      totalParts: total,
      fileName: "tilemo-export-" + dateStr + "-part" + partNum + "-of-" + total + ".json",
      content: JSON.stringify(obj, null, 2),
      sessionsCount: buckets[p].length
    });
  }
  return volumes;
}

// 将单卷写入临时文件并通过微信发送，无论成功、失败或取消均立即清理临时文件。
function shareSingleVolume(volume) {
  return new Promise(function (resolve) {
    if (typeof wx.shareFileMessage !== "function") {
      wx.showToast({ title: "此版本无法发送文件，可选择复制导出文本", icon: "none" });
      resolve({ ok: false, unsupported: true });
      return;
    }

    var fs;
    var path;
    var written = false;
    var finished = false;

    function finish(result) {
      if (finished) return;
      finished = true;
      activeBackupPaths = activeBackupPaths.filter(function (p) {
        return p !== path;
      });
      var cleanupErr = null;
      try {
        if (written) {
          fs.unlinkSync(path);
        } else {
          removeInactive();
        }
      } catch (e) {
        cleanupErr = e;
      }

      if (cleanupErr) {
        wx.showToast({ title: "临时导出文件清理失败，请在设置中清理缓存重试", icon: "none" });
        resolve({ ok: false, cleanupFailed: true, error: cleanupErr });
        return;
      }

      var message = (result && result.errMsg) || "";
      if (/cancel/i.test(message)) {
        resolve({ ok: false, cancelled: true });
        return;
      }
      if (!written) {
        wx.showToast({ title: "写入导出文件失败", icon: "none" });
        resolve({ ok: false, writeFailed: true });
        return;
      }
      if (/fail/i.test(message)) {
        wx.showToast({ title: "发送失败，可选择复制导出文本", icon: "none" });
        resolve({ ok: false, sendFailed: true });
        return;
      }
      resolve({ ok: true, fileName: volume.fileName });
    }

    try {
      fs = wx.getFileSystemManager();
      path = wx.env.USER_DATA_PATH + "/" + volume.fileName;
      activeBackupPaths.push(path);
      fs.writeFileSync(path, volume.content, "utf8");
      written = true;
      wx.shareFileMessage({
        filePath: path,
        fileName: volume.fileName,
        complete: finish
      });
    } catch (e) {
      if (path) {
        finish({ errMsg: "fail" });
      } else {
        wx.showToast({ title: "无法访问导出文件目录", icon: "none" });
        resolve({ ok: false, error: e });
      }
    }
  });
}

// 执行全量云端分页导出并发送文件（支持分卷，每卷发送/取消后立即清理临时文件）。
function shareCloudExport(container, options) {
  if (activeBackupPaths.length > 0) {
    return Promise.resolve({ ok: false, busy: true });
  }
  return fetchFullCloudExport(container, options).then(function (fetchRes) {
    if (!fetchRes.ok) {
      wx.showToast({
        title: (fetchRes.error && fetchRes.error.message) || "云端导出失败，请稍后重试",
        icon: "none"
      });
      return fetchRes;
    }

    var volumes = splitExportVolumes(fetchRes.payload, options);
    var results = [];
    var stopped = false;
    var chain = Promise.resolve();

    volumes.forEach(function (vol) {
      chain = chain.then(function () {
        if (stopped) return;
        return shareSingleVolume(vol).then(function (r) {
          results.push(r);
          if (!r.ok) stopped = true;
        });
      });
    });

    return chain.then(function () {
      var last = results[results.length - 1] || { ok: false };
      return {
        ok: results.length === volumes.length && last.ok,
        cancelled: !!last.cancelled,
        volumesCount: volumes.length,
        pagesFetched: fetchRes.pagesFetched,
        payload: fetchRes.payload,
        results: results
      };
    });
  });
}

// 全量云端分页导出到剪贴板（仅支持单卷或提示使用文件导出，绝不用本地缓存冒充）。
function copyCloudExport(container, options) {
  return fetchFullCloudExport(container, options).then(function (fetchRes) {
    if (!fetchRes.ok) {
      wx.showToast({
        title: (fetchRes.error && fetchRes.error.message) || "云端导出失败，请稍后重试",
        icon: "none"
      });
      return fetchRes;
    }
    var volumes = splitExportVolumes(fetchRes.payload, options);
    if (volumes.length > 1) {
      wx.showToast({
        title: "记录较多（共 " + volumes.length + " 卷），请使用发送文件导出",
        icon: "none"
      });
      return {
        ok: false,
        tooLargeForClipboard: true,
        volumesCount: volumes.length,
        payload: fetchRes.payload
      };
    }
    return new Promise(function (resolve) {
      wx.setClipboardData({
        data: volumes[0].content,
        success: function () {
          var count = (fetchRes.payload.sessions || []).length;
          wx.showToast({ title: "已复制 " + count + " 条云端记录", icon: "none" });
          resolve({
            ok: true,
            volumesCount: 1,
            pagesFetched: fetchRes.pagesFetched,
            payload: fetchRes.payload
          });
        },
        fail: function (err) {
          wx.showToast({ title: "复制失败，请重试", icon: "none" });
          resolve({ ok: false, error: err });
        }
      });
    });
  });
}

module.exports = {
  DEFAULT_MAX_VOLUME_BYTES: DEFAULT_MAX_VOLUME_BYTES,
  removeInactive: removeInactive,
  removePaths: removePaths,
  stripSensitive: stripSensitive,
  byteLength: byteLength,
  fetchFullCloudExport: fetchFullCloudExport,
  splitExportVolumes: splitExportVolumes,
  shareSingleVolume: shareSingleVolume,
  shareCloudExport: shareCloudExport,
  copyCloudExport: copyCloudExport,
  // 兼容旧调用名
  share: shareCloudExport,
  isSharing: function () {
    return activeBackupPaths.length > 0;
  }
};
