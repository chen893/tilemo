// 设置页（P3）：
// 1. 在线修改每日目标（1–8 组）与默认方案（带 expectedVersion 乐观锁）：
//    - 当日已有记录时提示「今日仍按原目标，下一训练日生效」；
//    - 遇 VERSION_CONFLICT 展示最新云端值供核对后重新提交；
//    - 保存失败保留已确认的值；
// 2. 设备偏好（主题、声音、触感、每日一句）独立存于本机 tilemo:wx:v1，离线可改且支持独立重置；
// 3. 展示云同步状态（待提交数量、最近一次成功同步时间、手动重试）；
// 4. 明确区分三类清理/删除入口：清理本机缓存 / 丢弃待提交项（二次确认） / 撤回同意并删除云端记录（先导出选项 + 二次确认 + 离线待删意向）；
// 5. 展示完整隐私保护指引，彻底移除“数据保存在本机”旧承诺。

var backup = require("../../lib/backup");
var core = require("../../lib/core");
var audio = require("../../lib/audio");
var appStore = require("../../utils/app-store");
var theme = require("../../lib/theme");
var privacy = require("../../lib/privacy");

var GOAL_MIN = 1;
var GOAL_MAX = 8;
var GITHUB_URL = "https://github.com/chen893/tilemo";
var VERSION = "0.1.0";

var THEME_OPTS = [
  { v: "light", label: "浅色" },
  { v: "dark", label: "深色" },
  { v: "system", label: "跟随系统" }
];

function formatSyncTime(ts) {
  if (!ts || ts <= 0) return "尚未同步";
  var d = new Date(ts);
  return (
    core.pad2(d.getMonth() + 1) +
    "-" +
    core.pad2(d.getDate()) +
    " " +
    core.pad2(d.getHours()) +
    ":" +
    core.pad2(d.getMinutes())
  );
}

function accountStatusText(status) {
  if (status === "active") return "已开启云端记录";
  if (status === "loading") return "正在核验云端身份…";
  if (status === "deleting") return "云端删除处理中";
  if (status === "deletion_pending_offline") return "待联网办理云端删除";
  if (status === "auth_failed") return "云端核验失败，请重试";
  return "未开启（本地体验模式）";
}

function deletionStateText(state) {
  if (state === "completed") return "已完成删除";
  if (state === "running") return "云端正在清理记录…";
  if (state === "queued") return "已受理，排队清理中";
  return state || "处理中";
}

Page({
  data: {
    themeClass: "",
    themeMode: "light",
    accountStatus: "idle",
    accountStatusLabel: "未开启（本地体验模式）",
    cloudEnabled: false,
    outboxCount: 0,
    outboxSyncing: false,
    lastSyncLabel: "尚未同步",
    goal: 3,
    prefVersion: 1,
    prefSaving: false,
    goalNotice: "",
    prefError: "",
    prefConflict: null, // { pendingPatch, latestGoal, latestPlanId, latestPlanName, latestVersion }
    plans: [],
    defaultPlanId: "plan_beginner",
    sound: true,
    haptics: true,
    dailyQuote: true,
    themeValue: "system",
    themeOpts: THEME_OPTS,
    canExport: false,
    exportBusy: false,
    storageHint: "",
    deletion: null,
    deletionStateLabel: "",
    pendingDeletion: null,
    deletionNotice: "",
    showPrivacyGuide: false,
    privacySections: privacy.PRIVACY_GUIDE_SECTIONS,
    consentVersion: privacy.CONSENT_VERSION,
    version: VERSION,
    github: GITHUB_URL.replace("https://", "")
  },

  onLoad: function () {
    var self = this;
    this._pageVisible = true;
    this._stateDirty = false;
    this._hasRendered = false;
    this.store = appStore.getStore();
    var s = this.store.getSettings();
    this.setData(theme.apply(s.theme));
    this.unwatch = theme.watch(function () {
      var cur = self.store.getSettings();
      if (cur.theme === "system") self.setData(theme.apply("system"));
    });
    this.unsubscribeStore = appStore.subscribe(function (state) {
      if (self._pageVisible || state.historyMasked || state.accountStatus !== "active") {
        self._stateDirty = false;
        self.renderFromState(state);
      } else {
        self._stateDirty = true;
      }
    });
  },

  onUnload: function () {
    if (this.unwatch) this.unwatch();
    if (this.unsubscribeStore) this.unsubscribeStore();
  },

  onShow: function () {
    this._pageVisible = true;
    try {
      backup.removeInactive();
    } catch (e) {
      // 清理失败时下次进入设置或主动清理缓存会重试
    }
    var state = appStore.getState();
    var nextTheme = theme.apply(state.devicePrefs.theme);
    var themeChanged =
      nextTheme.themeClass !== this.data.themeClass ||
      nextTheme.themeMode !== this.data.themeMode;
    if (themeChanged) {
      this.setData(nextTheme);
    }
    if (this._stateDirty || themeChanged || !this._hasRendered) {
      this._stateDirty = false;
      this.renderFromState(state);
    }
  },

  onHide: function () {
    this._pageVisible = false;
  },

  refresh: function () {
    this.renderFromState(appStore.getState());
  },

  renderFromState: function (state) {
    this._hasRendered = true;
    var st = state || appStore.getState();
    var store = this.store || appStore.getStore();
    var plans = store.getPlans();
    var prefs = st.preferences || {};
    var dev = st.devicePrefs || {};
    var outbox = st.outbox || { totalCount: 0, syncing: false };
    var cloudEnabled = st.accountStatus === "active";
    var totals = (st.summary && st.summary.totals) || {};
    var totalSessions = (totals.completedSessions || 0) + (totals.partialSessions || 0);

    var chips = [];
    for (var i = 0; i < plans.length; i++) {
      chips.push({
        id: plans[i].id,
        name: plans[i].name,
        active: plans[i].id === prefs.defaultPlanId
      });
    }

    var storageHint = "";
    if (!cloudEnabled) {
      storageHint = "开启云端记录后，可按一致性快照分页导出完整云端 JSON 数据";
    } else if (totalSessions > 0) {
      storageHint =
        "云端已确认 " +
        (totals.totalDays || 0) +
        " 天、完成 " +
        (totals.completedSessions || 0) +
        " 组（支持分页全量导出）";
    } else {
      storageHint = "已开启云端记录，可随时按快照分页导出云端账号与偏好数据";
    }

    var deletionNotice = this.data.deletionNotice;
    if (st.pendingDeletion) {
      deletionNotice =
        "当前未联网或网络异常，云端尚未收到删除请求。已停止采集与重试并保存待删除意向，联网核验原身份后将优先办理。";
    } else if (st.deletion) {
      deletionNotice =
        "云端删除任务（" +
        (st.deletion.jobId || "-") +
        "）：" +
        deletionStateText(st.deletion.state);
    }

    this.setData({
      accountStatus: st.accountStatus || "idle",
      accountStatusLabel: accountStatusText(st.accountStatus),
      cloudEnabled: cloudEnabled,
      outboxCount: outbox.totalCount || 0,
      outboxSyncing: !!outbox.syncing,
      lastSyncLabel: formatSyncTime(st.lastSyncAt),
      goal: prefs.dailyGoalGroups || 3,
      prefVersion: prefs.version || 1,
      plans: chips,
      defaultPlanId: prefs.defaultPlanId || "plan_beginner",
      sound: !!dev.sound,
      haptics: !!dev.haptics,
      dailyQuote: !!dev.dailyQuote,
      themeValue: dev.theme || "system",
      canExport: cloudEnabled,
      storageHint: storageHint,
      deletion: st.deletion || null,
      deletionStateLabel: st.deletion ? deletionStateText(st.deletion.state) : "",
      pendingDeletion: st.pendingDeletion || null,
      deletionNotice: deletionNotice
    });
  },

  findPlanName: function (planId) {
    var plans = this.store.getPlans();
    for (var i = 0; i < plans.length; i++) {
      if (plans[i].id === planId) return plans[i].name;
    }
    return planId || "";
  },

  // ---------- 在线账号偏好（每日目标 & 默认方案） ----------
  submitCloudPreference: function (patch) {
    var self = this;
    if (!appStore.isCloudRecordingEnabled()) {
      wx.showToast({ title: "请先开启云端记录后再修改在线目标与默认方案", icon: "none" });
      return Promise.resolve({ ok: false, consentRequired: true });
    }
    if (this.data.prefSaving) return Promise.resolve({ ok: false, busy: true });

    this.setData({ prefSaving: true, prefError: "" });
    return appStore.updateCloudPreferences(patch).then(function (res) {
      self.setData({ prefSaving: false });
      if (res && res.ok) {
        var goalNotice = "";
        if (typeof patch.dailyGoalGroups === "number" && res.todayHasRecords) {
          goalNotice = "今日仍按原目标，下一训练日生效";
          wx.showToast({ title: goalNotice, icon: "none" });
        }
        self.setData({
          prefConflict: null,
          prefError: "",
          goalNotice: goalNotice
        });
        return res;
      }

      if (res && res.conflict && res.latestPreferences) {
        var latest = res.latestPreferences;
        self.setData({
          prefConflict: {
            pendingPatch: Object.assign({}, patch),
            latestGoal: latest.dailyGoalGroups,
            latestPlanId: latest.defaultPlanId,
            latestPlanName: self.findPlanName(latest.defaultPlanId),
            latestVersion: latest.version
          },
          prefError: "检测到云端偏好已被其他设备更新，请核对最新值后重新提交。"
        });
        return res;
      }

      // 保存失败保留已确认的值
      var errMsg =
        res && res.error && res.error.message ? res.error.message : "偏好保存失败，已保留原确认值。";
      self.setData({ prefError: errMsg });
      wx.showToast({ title: errMsg, icon: "none" });
      return res;
    });
  },

  onGoalMinus: function () {
    var next = this.data.goal - 1;
    if (next < GOAL_MIN) return;
    return this.submitCloudPreference({ dailyGoalGroups: next });
  },

  onGoalPlus: function () {
    var next = this.data.goal + 1;
    if (next > GOAL_MAX) return;
    return this.submitCloudPreference({ dailyGoalGroups: next });
  },

  onPickPlan: function (e) {
    var id = e.currentTarget.dataset.id;
    if (!id || id === this.data.defaultPlanId) return;
    return this.submitCloudPreference({ defaultPlanId: id });
  },

  onResolveConflictRetry: function () {
    var conflict = this.data.prefConflict;
    if (!conflict || !conflict.pendingPatch) return;
    return this.submitCloudPreference(conflict.pendingPatch);
  },

  onResolveConflictKeepCloud: function () {
    this.setData({ prefConflict: null, prefError: "" });
    this.renderFromState(appStore.getState());
  },

  // ---------- 本地设备偏好（离线可修改、独立重置） ----------
  saveDevicePrefs: function (patch) {
    try {
      var next = appStore.updateDevicePrefs(patch);
      return next;
    } catch (e) {
      wx.showToast({ title: "本机存储空间不足，偏好未能保存", icon: "none" });
      this.renderFromState(appStore.getState());
      return appStore.getState().devicePrefs;
    }
  },

  onToggleSound: function () {
    var nextSound = !this.data.sound;
    this.saveDevicePrefs({ sound: nextSound });
    if (nextSound) {
      audio.play("toggle_soft", { enabled: true });
    } else {
      audio.stopAll();
    }
  },

  onToggleHaptics: function () {
    this.saveDevicePrefs({ haptics: !this.data.haptics });
  },

  onToggleQuote: function () {
    this.saveDevicePrefs({ dailyQuote: !this.data.dailyQuote });
  },

  onPickTheme: function (e) {
    var v = e.currentTarget.dataset.v;
    var next = this.saveDevicePrefs({ theme: v });
    this.setData(theme.apply(next.theme));
  },

  onResetDevicePrefs: function () {
    var next = appStore.resetDevicePrefs();
    this.setData(theme.apply(next.theme));
    wx.showToast({ title: "已重置本机体验偏好", icon: "none" });
  },

  // ---------- 云同步状态与单独同意 ----------
  onOpenConsent: function () {
    var modal = this.selectComponent("#consentModal");
    if (modal && typeof modal.open === "function") modal.open();
  },

  onConsentOpened: function () {
    this.renderFromState(appStore.getState());
  },

  onRetrySync: function () {
    var st = appStore.getState();
    if (st.accountStatus === "auth_failed" || st.accountStatus === "deletion_pending_offline") {
      return appStore.handleAppShow();
    }
    return appStore.flushOutbox({ force: true });
  },

  // ---------- 分页全量导出（含待提交分流） ----------
  onExport: function () {
    var self = this;
    if (!appStore.isCloudRecordingEnabled()) {
      wx.showToast({ title: "请先开启云端记录后再导出", icon: "none" });
      return;
    }
    if (this.data.exportBusy || backup.isSharing()) {
      wx.showToast({ title: "正在导出，请稍候", icon: "none" });
      return;
    }

    var pendingCount = appStore.getState().outbox.totalCount || 0;
    if (pendingCount > 0) {
      wx.showModal({
        title: "存在待提交训练记录",
        content:
          "当前还有 " +
          pendingCount +
          " 条本机待提交训练记录尚未上云。建议先重试提交后再导出，以免导出文件遗漏最新训练。",
        confirmText: "先重试提交",
        cancelText: "仅导出云端",
        success: function (res) {
          if (res.confirm) {
            appStore.flushOutbox({ force: true }).then(function () {
              self.chooseExportChannel();
            });
          } else {
            self.chooseExportChannel();
          }
        }
      });
      return;
    }

    this.chooseExportChannel();
  },

  chooseExportChannel: function () {
    var self = this;
    wx.showActionSheet({
      itemList: ["发送导出文件到聊天", "复制导出文本"],
      success: function (res) {
        if (res.tapIndex === 0) self.exportFile();
        else self.exportClipboard();
      }
    });
  },

  exportFile: function (options) {
    var self = this;
    this.setData({ exportBusy: true });
    return backup.shareCloudExport(appStore.getContainer(), options).then(function (res) {
      self.setData({ exportBusy: false });
      return res;
    });
  },

  exportClipboard: function (options) {
    var self = this;
    this.setData({ exportBusy: true });
    return backup.copyCloudExport(appStore.getContainer(), options).then(function (res) {
      self.setData({ exportBusy: false });
      return res;
    });
  },

  // ---------- 三类清晰区分的清理 / 删除入口 ----------
  // 1. 清理本机缓存（T13）：仅清理内存视图与临时导出文件，保留待提交项及云端数据
  onClearLocalCache: function () {
    if (backup.isSharing()) {
      wx.showToast({ title: "请先结束导出分享", icon: "none" });
      return { ok: false, busy: true };
    }
    try {
      backup.removeInactive();
      appStore.clearLocalCache();
      wx.showToast({ title: "已清理本机缓存", icon: "none" });
      return { ok: true };
    } catch (e) {
      wx.showToast({ title: "缓存清理失败，请重试", icon: "none" });
      return { ok: false, error: e };
    }
  },

  // 2. 丢弃待提交项：需单独二次确认
  onDiscardOutbox: function () {
    var self = this;
    var count = appStore.getState().outbox.totalCount || 0;
    if (count <= 0) {
      wx.showToast({ title: "当前没有待提交记录", icon: "none" });
      return;
    }
    wx.showModal({
      title: "确认丢弃待提交项？",
      content: "将永久放弃本机尚未上传的 " + count + " 条训练记录，云端已有记录不受影响。",
      confirmText: "确认丢弃",
      confirmColor: "#C83328",
      cancelText: "取消",
      success: function (res) {
        if (!res.confirm) return;
        appStore.discardPendingOutbox();
        wx.showToast({ title: "已丢弃待提交项", icon: "none" });
      }
    });
  },

  // 3. 撤回同意并删除云端记录（T11）：告知范围与未提交数、提供先导出、二次确认、离线严禁宣告成功
  onWithdrawAndDelete: function () {
    var self = this;
    var st = appStore.getState();
    if (!appStore.isCloudRecordingEnabled() && !st.pendingDeletion) {
      wx.showToast({ title: "当前没有可删除的云端记录", icon: "none" });
      return;
    }
    var pendingCount = (st.outbox && st.outbox.totalCount) || 0;
    var scopeMsg =
      "将删除当前微信账号下的全部云端训练记录、每日统计、云端偏好与账号关联；当前本机还有 " +
      pendingCount +
      " 条未提交记录将停止上传。删除后无法恢复。";

    wx.showActionSheet({
      itemList: ["先导出我的云端数据", "继续撤回并删除云端记录"],
      success: function (sheetRes) {
        if (sheetRes.tapIndex === 0) {
          self.onExport();
          return;
        }
        wx.showModal({
          title: "二次确认：撤回同意并删除",
          content: scopeMsg,
          confirmText: "确认删除",
          confirmColor: "#C83328",
          cancelText: "取消",
          success: function (modalRes) {
            if (!modalRes.confirm) return;
            self.executeWithdrawAndDelete();
          }
        });
      }
    });
  },

  executeWithdrawAndDelete: function (callOptions) {
    var self = this;
    return appStore
      .requestAccountDeletion({ confirmed: true }, callOptions)
      .then(function (res) {
        self.renderFromState(appStore.getState());
        if (res && res.ok) {
          var statusText = deletionStateText(res.data && res.data.state);
          self.setData({
            deletionNotice:
              "云端已受理删除请求（任务 " + (res.data.jobId || "-") + "：" + statusText + "）"
          });
          wx.showToast({ title: "已提交云端删除申请", icon: "none" });
          return res;
        }
        if (res && res.offlinePending) {
          // 离线严禁宣告删除成功
          var warn =
            (res.error && res.error.message) ||
            "当前未联网，云端尚未收到删除请求。已停止采集并保存待删除意向，联网核验原身份后将优先办理。";
          self.setData({ deletionNotice: warn });
          wx.showToast({ title: "未联网，云端尚未收到删除请求", icon: "none" });
          return res;
        }
        var msg = (res && res.error && res.error.message) || "删除请求失败，请稍后重试。";
        self.setData({ deletionNotice: msg });
        wx.showToast({ title: msg, icon: "none" });
        return res;
      });
  },

  onCheckDeletionStatus: function (callOptions) {
    var self = this;
    return appStore.checkDeletionStatus(null, callOptions).then(function (res) {
      self.renderFromState(appStore.getState());
      if (res && res.ok) {
        wx.showToast({
          title: "删除进度：" + deletionStateText(res.data && res.data.state),
          icon: "none"
        });
      } else {
        wx.showToast({
          title: (res && res.error && res.error.message) || "暂无法查询删除进度",
          icon: "none"
        });
      }
      return res;
    });
  },

  // ---------- 隐私说明与开源 ----------
  onOpenPrivacyPage: function () {
    if (typeof wx.navigateTo === "function") {
      wx.navigateTo({
        url: "/pages/privacy/privacy",
        fail: function () {
          wx.showToast({ title: "页面打开失败，请重试", icon: "none" });
        }
      });
    }
  },

  onTogglePrivacyGuide: function () {
    this.setData({ showPrivacyGuide: !this.data.showPrivacyGuide });
  },

  onGithub: function () {
    wx.setClipboardData({
      data: GITHUB_URL,
      success: function () {
        wx.showToast({ title: "仓库地址已复制", icon: "none" });
      }
    });
  }
});
