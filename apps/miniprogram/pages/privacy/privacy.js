var backup = require("../../lib/backup");
var theme = require("../../lib/theme");
var cloudState = require("../settings/cloud-state");

var DELETION_POLL_INTERVAL_MS = 3000;

function formatDeletionState(pending) {
  if (!pending) {
    return {
      label: "",
      tone: "muted",
      detail: ""
    };
  }
  if (pending.state === "queued_offline") {
    return {
      label: "当前未联网，云端尚未收到删除请求",
      tone: "warn",
      detail: "已在本机冻结训练采集与后台重试，并保存仅用于完成删除的本机请求。恢复联网并重新核验原微信身份后，将优先提交云端删除。"
    };
  }
  if (pending.state === "retry_needed") {
    return {
      label: "需重试",
      tone: "danger",
      detail: "云端删除任务尚未完成，请点击下方按钮重新提交或刷新进度。"
    };
  }
  if (pending.state === "completed") {
    return {
      label: "已完成",
      tone: "ok",
      detail: "云端训练明细、汇总、偏好及旧代次已清理完成，重新开启将从全新空库开始。"
    };
  }
  return {
    label: "处理中",
    tone: "warn",
    detail: "服务端已冻结写入并使原数据代次失效，正在分批清理云端训练明细、汇总与偏好。"
  };
}

Page({
  data: {
    themeClass: "",
    themeMode: "light",
    mode: "privacy", // "privacy" | "delete"

    // 单独同意（严格默认不预选）
    agreed: false,
    showDetails: false,
    opening: false,

    // 当前云端与待提交状态
    cloudReady: false,
    cloudEnabled: false,
    consentVersion: cloudState.CONSENT_VERSION,
    pendingCount: 0,
    exporting: false,

    // 撤回与删除进度
    deleting: false,
    checkingStatus: false,
    hasPendingDeletion: false,
    deletionState: "",
    deletionStateLabel: "",
    deletionStateTone: "muted",
    deletionStateDetail: "",
    deletionJobId: "",
    deletionCompletedNotice: ""
  },

  onLoad: function (options) {
    var self = this;
    var opts = options || {};
    this.pollTimer = null;
    var device = cloudState.getDevicePrefs();
    this.setData(Object.assign({
      mode: opts.mode === "delete" ? "delete" : "privacy",
      agreed: false
    }, theme.apply(device.theme)));

    this.unwatch = theme.watch(function () {
      var cur = cloudState.getDevicePrefs();
      if (cur.theme === "system") self.setData(theme.apply("system"));
    });
  },

  onUnload: function () {
    this.stopPolling();
    if (this.unwatch) this.unwatch();
  },

  onHide: function () {
    this.stopPolling();
  },

  onShow: function () {
    var device = cloudState.getDevicePrefs();
    this.setData(theme.apply(device.theme));
    this.refresh();

    // 若存在离线排队的删除请求，恢复联网后优先重新核验原微信身份并提交删除
    var pending = cloudState.getPendingDeletion();
    if (pending && (pending.state === "queued_offline" || pending.state === "retry_needed")) {
      var self = this;
      cloudState.processPendingDeletionIfOnline().then(function (res) {
        if (res && res.completed) {
          self.setData({
            deletionCompletedNotice: "云端记录已删除完成，旧数据代次已失效。如需继续使用，可重新勾选开启全新空库。"
          });
        }
        self.refresh();
      });
    } else if (pending && pending.state === "processing") {
      this.startPolling();
    }
  },

  refresh: function () {
    var session = cloudState.getCloudSession();
    var pending = cloudState.getPendingDeletion();
    var outbox = cloudState.getOutboxItems(session);
    var cloudReady = cloudState.isCloudReady(session) && !pending;
    var stateInfo = formatDeletionState(pending);

    this.setData({
      cloudReady: cloudReady,
      cloudEnabled: !!session.enabled,
      pendingCount: outbox.length,
      hasPendingDeletion: !!pending,
      deletionState: pending ? pending.state : "",
      deletionStateLabel: stateInfo.label,
      deletionStateTone: stateInfo.tone,
      deletionStateDetail: stateInfo.detail,
      deletionJobId: pending && pending.jobId ? pending.jobId : ""
    });
  },

  stopPolling: function () {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  },

  startPolling: function () {
    var self = this;
    this.stopPolling();
    var pending = cloudState.getPendingDeletion();
    if (!pending || pending.state !== "processing" || !pending.jobId) return;
    this.pollTimer = setTimeout(function () {
      self.onRefreshDeletionStatus({ silent: true }).then(function (res) {
        if (res && res.ok && !res.completed && res.state === "processing") {
          self.startPolling();
        }
      });
    }, DELETION_POLL_INTERVAL_MS);
  },

  // ---------- 隐私说明与单独同意 ----------
  onToggleDetails: function () {
    this.setData({ showDetails: !this.data.showDetails });
  },

  onToggleAgree: function () {
    this.setData({ agreed: !this.data.agreed });
  },

  onEnableCloud: function () {
    if (this.data.opening) return Promise.resolve({ ok: false, busy: true });
    if (this.data.hasPendingDeletion) {
      wx.showToast({ title: "云端删除处理中，完成后方可重新开启", icon: "none" });
      return Promise.resolve({ ok: false, deleting: true });
    }
    if (!this.data.agreed) {
      wx.showToast({ title: "请先阅读并勾选单独同意", icon: "none" });
      return Promise.resolve({ ok: false, consentRequired: true });
    }

    var self = this;
    var offsetMin = -new Date().getTimezoneOffset();
    this.setData({ opening: true, deletionCompletedNotice: "" });

    return cloudState.callTilemoApi("account.open", {
      consentVersion: cloudState.CONSENT_VERSION,
      consented: true,
      offsetMin: offsetMin
    }, { dataEpoch: "" }).then(function (res) {
      self.setData({ opening: false });
      if (!res.ok) {
        var msg = (res.error && res.error.message) || "开启云端记录失败，请稍后重试";
        wx.showToast({ title: msg, icon: "none" });
        return res;
      }
      var d = res.data || {};
      var nextSession = cloudState.applyAccountPayload(cloudState.getCloudSession(), Object.assign({
        status: "active",
        consentVersion: cloudState.CONSENT_VERSION,
        consentedAt: Date.now()
      }, d), true);
      nextSession.enabled = true;
      nextSession.verified = true;
      cloudState.saveCloudSession(nextSession);
      self.setData({ agreed: false });
      self.refresh();
      wx.showToast({ title: "已开启云端记录", icon: "none" });
      return { ok: true, session: nextSession };
    });
  },

  onDeclineCloud: function () {
    this.setData({ agreed: false });
    if (typeof wx.navigateBack === "function") {
      wx.navigateBack({
        fail: function () {
          if (typeof wx.switchTab === "function") {
            wx.switchTab({ url: "/pages/settings/settings" });
          }
        }
      });
    }
  },

  // ---------- 删除前先导出备份 ----------
  onExportBeforeDelete: function () {
    if (this.data.exporting) return Promise.resolve({ ok: false, busy: true });
    var session = cloudState.getCloudSession();
    if (!cloudState.isCloudReady(session)) {
      wx.showToast({ title: "当前无法导出云端记录", icon: "none" });
      return Promise.resolve({ ok: false, unverified: true });
    }
    var self = this;
    this.setData({ exporting: true });
    return backup.exportCloudSnapshot({
      dataEpoch: session.dataEpoch,
      callExport: function (params) {
        return cloudState.callTilemoApi("data.export", params, { session: session });
      }
    }).then(function (res) {
      self.setData({ exporting: false });
      return res;
    });
  },

  // ---------- 撤回同意并删除云端记录（T11） ----------
  onRequestDelete: function () {
    if (this.data.deleting) return Promise.resolve({ ok: false, busy: true });
    var session = cloudState.getCloudSession();
    var existing = cloudState.getPendingDeletion();
    if (!cloudState.isCloudReady(session) && !existing) {
      wx.showToast({ title: "当前为未开启云端记录模式", icon: "none" });
      return Promise.resolve({ ok: false, unverified: true });
    }

    var self = this;
    var pendingCount = cloudState.getOutboxItems(session).length;
    var modalContent =
      "确认后将立即停止本机训练采集与自动重试，撤回云端记录同意，并删除全部云端训练明细、每日统计、云端偏好及身份映射。";
    if (pendingCount > 0) {
      modalContent += " 当前本机仍有 " + pendingCount + " 条待提交记录，删除完成后也将一并清除。建议先导出备份。";
    }

    return new Promise(function (resolve) {
      wx.showModal({
        title: "撤回同意并删除云端记录？",
        content: modalContent,
        confirmText: "确认删除",
        confirmColor: "#C83328",
        cancelText: "先不删除",
        success: function (res) {
          if (!res || !res.confirm) {
            resolve({ ok: false, cancelled: true });
            return;
          }
          self.executeDeletion().then(resolve);
        },
        fail: function () {
          resolve({ ok: false, cancelled: true });
        }
      });
    });
  },

  executeDeletion: function () {
    var self = this;
    var session = cloudState.getCloudSession();
    var existing = cloudState.getPendingDeletion();
    var dataEpoch = (existing && existing.dataEpoch) || session.dataEpoch;
    var accountId = (existing && existing.accountId) || session.accountId;
    var operationId = (existing && existing.operationId) || cloudState.generateId("del");

    // 确认后立即冻结本机采集与自动重试
    cloudState.freezeCapture(dataEpoch);
    this.setData({ deleting: true, deletionCompletedNotice: "" });

    return cloudState.callTilemoApi("account.delete", {
      dataEpoch: dataEpoch,
      confirmed: true,
      operationId: operationId
    }, { session: session, dataEpoch: dataEpoch }).then(function (res) {
      self.setData({ deleting: false });

      if (!res.ok) {
        var code = (res.error && res.error.code) || "";
        if (res.offline || code === "NETWORK_ERROR" || code === "CLOUD_UNAVAILABLE") {
          // 离线时严禁宣告删除成功，持久化仅用于完成删除的本机请求
          var queued = cloudState.savePendingDeletion({
            envId: session.envId || "default",
            accountId: accountId,
            dataEpoch: dataEpoch,
            operationId: operationId,
            requestedAt: Date.now(),
            state: "queued_offline"
          });
          self.refresh();
          wx.showToast({ title: "当前未联网，云端尚未收到删除请求", icon: "none" });
          return { ok: false, offline: true, pending: queued };
        }

        var retryRecord = cloudState.savePendingDeletion({
          envId: session.envId || "default",
          accountId: accountId,
          dataEpoch: dataEpoch,
          operationId: operationId,
          requestedAt: Date.now(),
          state: "retry_needed",
          lastCheckedAt: Date.now()
        });
        self.refresh();
        wx.showToast({ title: (res.error && res.error.message) || "删除提交失败，请重试", icon: "none" });
        return { ok: false, pending: retryRecord, error: res.error };
      }

      var d = res.data || {};
      var state = d.state || "processing";
      if (state === "completed") {
        cloudState.finalizeCompletedDeletion(session);
        self.setData({
          deletionCompletedNotice: "云端记录已删除完成，旧数据代次已失效。重新开启将从全新空库开始。"
        });
        self.refresh();
        wx.showToast({ title: "云端记录已删除完成", icon: "none" });
        return { ok: true, completed: true, state: "completed" };
      }

      var tracked = cloudState.savePendingDeletion({
        envId: session.envId || "default",
        accountId: accountId,
        dataEpoch: dataEpoch,
        operationId: operationId,
        requestedAt: Date.now(),
        jobId: d.jobId || "",
        receiptToken: d.receiptToken || "",
        state: state,
        lastCheckedAt: Date.now()
      });
      var curSession = cloudState.getCloudSession();
      curSession.status = "deleting";
      cloudState.saveCloudSession(curSession);
      self.refresh();
      if (state === "processing") {
        self.startPolling();
      }
      wx.showToast({ title: "删除请求已提交，正在处理", icon: "none" });
      return { ok: true, completed: false, state: state, pending: tracked };
    });
  },

  onRefreshDeletionStatus: function (opts) {
    var options = opts || {};
    if (this.data.checkingStatus) return Promise.resolve({ ok: false, busy: true });
    var self = this;
    var pending = cloudState.getPendingDeletion();
    if (!pending) {
      this.refresh();
      return Promise.resolve({ ok: false, error: { code: "NO_DELETION_JOB" } });
    }

    this.setData({ checkingStatus: true });

    // 若之前处于离线排队或需重试，先重新核验原微信身份并优先提交删除
    if (pending.state === "queued_offline" || (pending.state === "retry_needed" && !pending.jobId)) {
      return cloudState.processPendingDeletionIfOnline().then(function (res) {
        self.setData({ checkingStatus: false });
        if (res.completed) {
          self.setData({
            deletionCompletedNotice: "云端记录已删除完成，旧数据代次已失效。重新开启将从全新空库开始。"
          });
          if (!options.silent) wx.showToast({ title: "云端记录已删除完成", icon: "none" });
        } else if (res.offline) {
          if (!options.silent) wx.showToast({ title: "当前未联网，云端尚未收到删除请求", icon: "none" });
        } else if (res.identityMismatch) {
          if (!options.silent) wx.showToast({ title: "微信身份与原删除请求不匹配", icon: "none" });
        } else if (!options.silent) {
          wx.showToast({ title: "删除请求已提交，正在处理", icon: "none" });
        }
        self.refresh();
        return res;
      });
    }

    return cloudState.refreshDeletionStatus(pending).then(function (res) {
      self.setData({ checkingStatus: false });
      if (res.ok && res.completed) {
        self.stopPolling();
        self.setData({
          deletionCompletedNotice: "云端记录已删除完成，旧数据代次已失效。重新开启将从全新空库开始。"
        });
        if (!options.silent) wx.showToast({ title: "云端记录已删除完成", icon: "none" });
      } else if (!res.ok && !options.silent) {
        wx.showToast({ title: (res.error && res.error.message) || "刷新删除进度失败", icon: "none" });
      }
      self.refresh();
      return res;
    });
  }
});
