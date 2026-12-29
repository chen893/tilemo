var backup = require("../../lib/backup");
var theme = require("../../lib/theme");
var cloudState = require("./cloud-state");

var GOAL_MIN = 1;
var GOAL_MAX = 8;
var GITHUB_URL = "https://github.com/chen893/tilemo";
var VERSION = "0.2.0";

var THEME_OPTS = [
  { v: "light", label: "浅色" },
  { v: "dark", label: "深色" },
  { v: "system", label: "跟随系统" }
];

function buildPlanChips(activeId) {
  var list = cloudState.DEFAULT_PLANS;
  var chips = [];
  for (var i = 0; i < list.length; i++) {
    chips.push({
      id: list[i].id,
      name: list[i].name,
      active: list[i].id === activeId
    });
  }
  return chips;
}

function deriveSyncStatus(session, pendingCount, pendingDeletion, syncing, syncFailed) {
  if (pendingDeletion) {
    if (pendingDeletion.state === "queued_offline") {
      return {
        label: "待联网提交删除",
        tone: "danger",
        hint: "当前未联网，云端尚未收到删除请求；恢复联网并核验原身份后将优先提交删除"
      };
    }
    if (pendingDeletion.state === "retry_needed") {
      return {
        label: "删除需重试",
        tone: "danger",
        hint: "云端删除任务需要重试，可前往隐私与删除页刷新或重试"
      };
    }
    return {
      label: "删除处理中",
      tone: "danger",
      hint: "账号已冻结，正在按代次清理云端记录"
    };
  }
  if (!cloudState.isCloudReady(session)) {
    return {
      label: "未开启云端记录",
      tone: "muted",
      hint: "当前为未开启云端记录模式，仅可修改本机设备偏好；开启后可跨设备同步与导出"
    };
  }
  if (syncing) {
    return {
      label: "同步中…",
      tone: "normal",
      hint: "正在与云端核对状态与待提交记录"
    };
  }
  if (pendingCount > 0) {
    return {
      label: "待提交 " + pendingCount + " 条",
      tone: "warn",
      hint: "本机仍有未上传的训练记录，联网后可点击重试上传"
    };
  }
  if (syncFailed) {
    return {
      label: "同步暂不可用",
      tone: "warn",
      hint: "最近一次云端同步失败，不影响本机设备偏好调整，可手动重试"
    };
  }
  return {
    label: "已同步",
    tone: "ok",
    hint: "云端记录与账号偏好已保持一致"
  };
}

Page({
  data: {
    themeClass: "",
    themeMode: "light",

    // 云端账号偏好
    cloudReady: false,
    cloudEnabled: false,
    cloudStatus: "idle",
    goal: 3,
    plans: buildPlanChips("plan_beginner"),
    defaultPlanId: "plan_beginner",
    prefVersion: 0,
    prefSaving: false,
    prefError: "",
    goalNextDayNotice: "",
    todayHasRecords: false,
    todayGoalGroups: 3,

    // 本机设备偏好（tilemo:wx:v1）
    sound: true,
    haptics: true,
    dailyQuote: true,
    themeValue: "system",
    themeOpts: THEME_OPTS,

    // 同步状态与数据管理
    syncStatusLabel: "未开启云端记录",
    syncStatusTone: "muted",
    syncStatusHint: "",
    pendingCount: 0,
    lastSyncLabel: "尚未同步",
    syncing: false,
    exporting: false,
    hasPendingDeletion: false,
    pendingDeletionState: "",
    cloudSummaryHint: "未开启云端记录，开启后可导出完整云端训练快照",

    version: VERSION,
    github: GITHUB_URL.replace("https://", "")
  },

  onLoad: function () {
    var self = this;
    this.memoryViewCache = {};
    this.lastFailedPrefPatch = null;
    this.syncFailed = false;
    var device = cloudState.getDevicePrefs();
    this.setData(theme.apply(device.theme));
    this.unwatch = theme.watch(function () {
      var cur = cloudState.getDevicePrefs();
      if (cur.theme === "system") self.setData(theme.apply("system"));
    });
  },

  onUnload: function () {
    if (this.unwatch) this.unwatch();
  },

  onShow: function () {
    try {
      backup.removeInactive();
    } catch (e) {
      // 下次进入设置或清理本机缓存时会兜底重试
    }
    var device = cloudState.getDevicePrefs();
    this.setData(theme.apply(device.theme));
    this.refresh();

    // 若存在离线排队的删除请求，恢复联网后优先核验原身份并提交删除
    var pendingDeletion = cloudState.getPendingDeletion();
    if (pendingDeletion && (pendingDeletion.state === "queued_offline" || pendingDeletion.state === "retry_needed")) {
      var self = this;
      cloudState.processPendingDeletionIfOnline().then(function () {
        self.refresh();
      });
    }
  },

  refresh: function () {
    var device = cloudState.getDevicePrefs();
    var session = cloudState.getCloudSession();
    var pendingDeletion = cloudState.getPendingDeletion();
    var outbox = cloudState.getOutboxItems(session);
    var pendingCount = outbox.length;
    var cloudReady = cloudState.isCloudReady(session) && !pendingDeletion;
    var prefs = session.preferences || cloudState.DEFAULT_CLOUD_PREFS;
    var today = session.today || {};
    var todayHasRecords = !!(today.hasRecords || today.completedCount > 0 || today.partialCount > 0);
    var syncInfo = deriveSyncStatus(session, pendingCount, pendingDeletion, this.data.syncing, this.syncFailed);

    this.confirmedCloudPrefs = {
      dailyGoalGroups: prefs.dailyGoalGroups,
      defaultPlanId: prefs.defaultPlanId,
      version: prefs.version || 0
    };

    var summaryHint = "当前为未开启云端记录模式，请先前往隐私与云同步设置开启";
    if (pendingDeletion) {
      summaryHint = pendingDeletion.state === "queued_offline"
        ? "删除请求已暂存本机，恢复联网并核验原身份后将优先提交"
        : "云端账号删除流程进行中，请前往隐私与删除页查看进度";
    } else if (cloudReady) {
      var stats = session.stats || {};
      if (stats.totalSessions > 0) {
        summaryHint = "云端已确认 " + (stats.totalDays || 0) + " 天、完成 " + (stats.completedSessions || 0) + " 组";
      } else {
        summaryHint = "云端已开启，可按快照修订上限导出完整记录";
      }
    }

    var goalNextDayNotice = this.data.goalNextDayNotice;
    if (!cloudReady || !todayHasRecords) {
      goalNextDayNotice = "";
    } else if (today.goalGroups && today.goalGroups !== prefs.dailyGoalGroups) {
      goalNextDayNotice = "今日仍按原目标，下一训练日生效";
    }

    this.memoryViewCache = {
      refreshedAt: Date.now(),
      revision: session.revision || 0
    };

    this.setData({
      cloudReady: cloudReady,
      cloudEnabled: !!session.enabled,
      cloudStatus: session.status || "idle",
      goal: prefs.dailyGoalGroups,
      plans: buildPlanChips(prefs.defaultPlanId),
      defaultPlanId: prefs.defaultPlanId,
      prefVersion: prefs.version || 0,
      todayHasRecords: todayHasRecords,
      todayGoalGroups: today.goalGroups || prefs.dailyGoalGroups,
      goalNextDayNotice: goalNextDayNotice,

      sound: !!device.sound,
      haptics: !!device.haptics,
      dailyQuote: !!device.dailyQuote,
      themeValue: device.theme,

      syncStatusLabel: syncInfo.label,
      syncStatusTone: syncInfo.tone,
      syncStatusHint: syncInfo.hint,
      pendingCount: pendingCount,
      lastSyncLabel: cloudState.formatSyncTime(session.lastSyncedAt),
      hasPendingDeletion: !!pendingDeletion,
      pendingDeletionState: pendingDeletion ? pendingDeletion.state : "",
      cloudSummaryHint: summaryHint
    });
  },

  // ---------- 云端账号偏好（每日目标 / 默认方案） ----------
  ensureCloudReadyForPref: function () {
    if (this.data.hasPendingDeletion) {
      wx.showToast({ title: "账号正在删除中，无法修改云端偏好", icon: "none" });
      return false;
    }
    if (!this.data.cloudReady) {
      wx.showToast({ title: "当前为未开启云端记录模式，请先开启云端记录", icon: "none" });
      return false;
    }
    if (this.data.prefSaving) {
      return false;
    }
    return true;
  },

  updateCloudPreferences: function (patch) {
    if (!this.ensureCloudReadyForPref()) return Promise.resolve({ ok: false, blocked: true });
    var self = this;
    var session = cloudState.getCloudSession();
    var confirmed = this.confirmedCloudPrefs || session.preferences || cloudState.DEFAULT_CLOUD_PREFS;
    var nextGoal = patch.dailyGoalGroups !== undefined ? patch.dailyGoalGroups : confirmed.dailyGoalGroups;
    var nextPlanId = patch.defaultPlanId !== undefined ? patch.defaultPlanId : confirmed.defaultPlanId;

    if (nextGoal === confirmed.dailyGoalGroups && nextPlanId === confirmed.defaultPlanId) {
      return Promise.resolve({ ok: true, noop: true });
    }

    var reqPayload = {
      expectedVersion: confirmed.version || 0
    };
    if (patch.dailyGoalGroups !== undefined) reqPayload.dailyGoalGroups = nextGoal;
    if (patch.defaultPlanId !== undefined) reqPayload.defaultPlanId = nextPlanId;

    this.lastFailedPrefPatch = null;
    this.setData({
      prefSaving: true,
      prefError: "",
      goal: nextGoal,
      defaultPlanId: nextPlanId,
      plans: buildPlanChips(nextPlanId)
    });

    return cloudState.callTilemoApi("preferences.update", reqPayload, { session: session }).then(function (res) {
      if (res.ok) {
        var d = res.data || {};
        var savedPrefs = {
          dailyGoalGroups: typeof d.dailyGoalGroups === "number" ? d.dailyGoalGroups : nextGoal,
          defaultPlanId: d.defaultPlanId || nextPlanId,
          version: typeof d.version === "number" ? d.version : (confirmed.version || 0) + 1
        };
        var updatedSession = cloudState.applyAccountPayload(session, {
          preferences: savedPrefs,
          revision: typeof d.revision === "number" ? d.revision : session.revision
        }, true);
        self.confirmedCloudPrefs = savedPrefs;
        self.syncFailed = false;

        var goalChanged = patch.dailyGoalGroups !== undefined && savedPrefs.dailyGoalGroups !== confirmed.dailyGoalGroups;
        var hasTodayRecords = !!(
          d.effectiveNextDay ||
          d.todayHasRecords ||
          self.data.todayHasRecords ||
          (updatedSession.today && updatedSession.today.hasRecords)
        );
        var notice = goalChanged && hasTodayRecords ? "今日仍按原目标，下一训练日生效" : self.data.goalNextDayNotice;

        self.setData({
          prefSaving: false,
          prefError: "",
          goalNextDayNotice: notice
        });
        self.refresh();
        if (goalChanged && hasTodayRecords) {
          wx.showToast({ title: "今日仍按原目标，下一训练日生效", icon: "none" });
        }
        return { ok: true, preferences: savedPrefs };
      }

      var err = res.error || {};
      if (err.code === "VERSION_CONFLICT") {
        var latest = err.current || (res.data && res.data.current) || err.preferences || confirmed;
        var latestPrefs = {
          dailyGoalGroups: typeof latest.dailyGoalGroups === "number" ? latest.dailyGoalGroups : confirmed.dailyGoalGroups,
          defaultPlanId: latest.defaultPlanId || confirmed.defaultPlanId,
          version: typeof latest.version === "number" ? latest.version : confirmed.version
        };
        cloudState.applyAccountPayload(session, { preferences: latestPrefs }, false);
        self.confirmedCloudPrefs = latestPrefs;
        self.setData({
          prefSaving: false,
          prefError: "设置已在其他设备修改，已更新为云端最新值",
          goal: latestPrefs.dailyGoalGroups,
          defaultPlanId: latestPrefs.defaultPlanId,
          plans: buildPlanChips(latestPrefs.defaultPlanId),
          prefVersion: latestPrefs.version
        });

        var latestPlanName = cloudState.getPlanNameById(latestPrefs.defaultPlanId);
        return new Promise(function (resolve) {
          wx.showModal({
            title: "设置已在其他设备修改",
            content:
              "云端最新设置为：每日目标 " +
              latestPrefs.dailyGoalGroups +
              " 组、默认方案「" +
              latestPlanName +
              "」。是否基于最新版本重新提交你的修改？",
            confirmText: "基于新版本提交",
            cancelText: "保留最新值",
            success: function (modalRes) {
              if (modalRes && modalRes.confirm) {
                self.updateCloudPreferences(patch).then(resolve);
              } else {
                self.refresh();
                resolve({ ok: false, conflictResolvedWithServer: true, preferences: latestPrefs });
              }
            },
            fail: function () {
              self.refresh();
              resolve({ ok: false, conflictResolvedWithServer: true, preferences: latestPrefs });
            }
          });
        });
      }

      // 失败立即回滚至云端已确认值，不阻塞本机偏好修改
      self.lastFailedPrefPatch = patch;
      self.syncFailed = true;
      self.setData({
        prefSaving: false,
        goal: confirmed.dailyGoalGroups,
        defaultPlanId: confirmed.defaultPlanId,
        plans: buildPlanChips(confirmed.defaultPlanId),
        prefError: (err.message || "保存云端偏好失败") + "，已恢复已确认值"
      });
      self.refresh();
      wx.showToast({ title: "保存失败，已恢复云端已确认设置", icon: "none" });
      return { ok: false, error: err };
    });
  },

  onRetryPrefSave: function () {
    if (!this.lastFailedPrefPatch) return;
    this.updateCloudPreferences(this.lastFailedPrefPatch);
  },

  onGoalMinus: function () {
    if (!this.ensureCloudReadyForPref()) return;
    var next = this.data.goal - 1;
    if (next < GOAL_MIN) return;
    this.updateCloudPreferences({ dailyGoalGroups: next });
  },

  onGoalPlus: function () {
    if (!this.ensureCloudReadyForPref()) return;
    var next = this.data.goal + 1;
    if (next > GOAL_MAX) return;
    this.updateCloudPreferences({ dailyGoalGroups: next });
  },

  onPickPlan: function (e) {
    if (!this.ensureCloudReadyForPref()) return;
    var id = e.currentTarget.dataset.id;
    if (!id || id === this.data.defaultPlanId) return;
    this.updateCloudPreferences({ defaultPlanId: id });
  },

  // ---------- 本机设备偏好（仅读写 tilemo:wx:v1，不触发云端请求） ----------
  saveDevicePref: function (patch) {
    var next = cloudState.setDevicePrefs(patch);
    this.setData({
      sound: !!next.sound,
      haptics: !!next.haptics,
      dailyQuote: !!next.dailyQuote,
      themeValue: next.theme
    });
    return next;
  },

  onToggleSound: function () {
    this.saveDevicePref({ sound: !this.data.sound });
  },

  onToggleHaptics: function () {
    this.saveDevicePref({ haptics: !this.data.haptics });
  },

  onToggleQuote: function () {
    this.saveDevicePref({ dailyQuote: !this.data.dailyQuote });
  },

  onPickTheme: function (e) {
    var v = e.currentTarget.dataset.v;
    var next = this.saveDevicePref({ theme: v });
    this.setData(theme.apply(next.theme));
  },

  onResetDevicePrefs: function () {
    var self = this;
    wx.showModal({
      title: "重置本机偏好？",
      content: "仅恢复当前手机的声音、触感反馈、每日一句与外观主题为默认值，不影响云端账号偏好与训练记录。",
      confirmText: "重置",
      cancelText: "取消",
      success: function (res) {
        if (!res || !res.confirm) return;
        var next = cloudState.resetDevicePrefs();
        self.setData(Object.assign({
          sound: !!next.sound,
          haptics: !!next.haptics,
          dailyQuote: !!next.dailyQuote,
          themeValue: next.theme
        }, theme.apply(next.theme)));
        wx.showToast({ title: "已重置本机偏好", icon: "none" });
      }
    });
  },

  // ---------- 同步状态与手动重试 ----------
  onRetrySync: function () {
    if (this.data.syncing) return Promise.resolve({ ok: false, busy: true });
    var self = this;
    var pendingDeletion = cloudState.getPendingDeletion();
    if (pendingDeletion) {
      this.setData({ syncing: true });
      return cloudState.processPendingDeletionIfOnline().then(function (res) {
        self.setData({ syncing: false });
        self.refresh();
        if (res.offline) {
          wx.showToast({ title: "当前未联网，云端尚未收到删除请求", icon: "none" });
        } else if (res.completed) {
          wx.showToast({ title: "云端记录已删除完成", icon: "none" });
        } else if (res.identityMismatch) {
          wx.showToast({ title: "请使用发起删除的原微信账号核验", icon: "none" });
        } else {
          wx.showToast({ title: "已刷新删除任务状态", icon: "none" });
        }
        return res;
      });
    }

    var session = cloudState.getCloudSession();
    if (!cloudState.isCloudReady(session)) {
      this.onOpenPrivacy();
      return Promise.resolve({ ok: false, unverified: true });
    }

    this.setData({ syncing: true });
    return cloudState.retryOutbox(session).then(function (outboxRes) {
      var offsetMin = -new Date().getTimezoneOffset();
      return cloudState.callTilemoApi("account.resume", {
        offsetMin: offsetMin,
        lastDataEpoch: session.dataEpoch
      }, { session: session }).then(function (resumeRes) {
        if (resumeRes.ok) {
          cloudState.applyAccountPayload(cloudState.getCloudSession(), resumeRes.data, true);
          self.syncFailed = false;
        } else {
          self.syncFailed = true;
        }
        self.setData({ syncing: false });
        self.refresh();
        if (outboxRes.sent > 0 && outboxRes.remaining === 0) {
          wx.showToast({ title: "已同步 " + outboxRes.sent + " 条待提交记录", icon: "none" });
        } else if (resumeRes.ok) {
          wx.showToast({ title: "云端状态已刷新", icon: "none" });
        } else {
          wx.showToast({ title: (resumeRes.error && resumeRes.error.message) || "同步暂不可用，请稍后重试", icon: "none" });
        }
        return { ok: resumeRes.ok && outboxRes.remaining === 0, outbox: outboxRes, resume: resumeRes };
      });
    });
  },

  // ---------- 云端分页快照导出（T10） ----------
  onExport: function () {
    if (this.data.exporting) return Promise.resolve({ ok: false, busy: true });
    if (!this.data.cloudReady) {
      wx.showToast({ title: "当前为未开启云端记录模式，暂无可导出的云端记录", icon: "none" });
      return Promise.resolve({ ok: false, unverified: true });
    }

    var self = this;
    var session = cloudState.getCloudSession();
    var pendingCount = cloudState.getOutboxItems(session).length;
    if (pendingCount > 0) {
      return new Promise(function (resolve) {
        wx.showModal({
          title: "存在未上传的待提交记录",
          content: "本机当前有 " + pendingCount + " 条训练记录尚未上传到云端。导出仅包含云端已确认记录，是否先重试上传？",
          confirmText: "先重试上传",
          cancelText: "仅导出云端记录",
          success: function (res) {
            if (res && res.confirm) {
              self.onRetrySync().then(function (syncRes) {
                if (syncRes && syncRes.outbox && syncRes.outbox.remaining === 0) {
                  self.runCloudExport().then(resolve);
                } else {
                  resolve({ ok: false, pendingAfterRetry: true });
                }
              });
            } else {
              self.runCloudExport().then(resolve);
            }
          },
          fail: function () {
            resolve({ ok: false, cancelled: true });
          }
        });
      });
    }

    return this.runCloudExport();
  },

  runCloudExport: function (exportOptions) {
    var self = this;
    var session = cloudState.getCloudSession();
    this.setData({ exporting: true });
    var opts = Object.assign({
      dataEpoch: session.dataEpoch,
      callExport: function (params) {
        return cloudState.callTilemoApi("data.export", params, { session: session });
      }
    }, exportOptions || {});
    return backup.exportCloudSnapshot(opts).then(function (res) {
      self.setData({ exporting: false });
      self.refresh();
      return res;
    });
  },

  // ---------- 清理本机缓存与丢弃待提交彻底隔离（T13） ----------
  onClearLocalCache: function () {
    var self = this;
    wx.showModal({
      title: "清理本机缓存？",
      content: "仅清理页面内存视图与导出临时文件，不会删除待提交队列、本机设备偏好或云端训练记录。",
      confirmText: "清理缓存",
      cancelText: "取消",
      success: function (res) {
        if (!res || !res.confirm) return;
        if (backup.isSharing()) {
          wx.showToast({ title: "请先结束导出分享", icon: "none" });
          return;
        }
        try {
          backup.removeInactive();
          self.memoryViewCache = {};
          self.syncFailed = false;
          self.setData({ prefError: "" });
          self.refresh();
          wx.showToast({ title: "已清理本机缓存", icon: "none" });
        } catch (e) {
          wx.showToast({ title: "清理临时文件失败，请重试", icon: "none" });
        }
      }
    });
  },

  onDiscardPending: function () {
    var self = this;
    var session = cloudState.getCloudSession();
    var count = cloudState.getOutboxItems(session).length;
    if (count === 0) {
      wx.showToast({ title: "当前没有待提交记录", icon: "none" });
      return;
    }
    wx.showModal({
      title: "丢弃待提交记录？",
      content: "本机当前有 " + count + " 条尚未上传的训练记录。丢弃后这些记录将永久丢失且无法找回，云端已确认记录不受影响。",
      confirmText: "确认丢弃",
      confirmColor: "#C83328",
      cancelText: "取消",
      success: function (res) {
        if (!res || !res.confirm) return;
        cloudState.discardOutboxItems(session);
        self.refresh();
        wx.showToast({ title: "已丢弃待提交记录", icon: "none" });
      }
    });
  },

  // ---------- 隐私说明与撤回删除入口（T11） ----------
  onOpenPrivacy: function () {
    wx.navigateTo({ url: "/pages/privacy/privacy" });
  },

  onOpenDeletePage: function () {
    if (!this.data.cloudReady && !this.data.hasPendingDeletion) {
      wx.showToast({ title: "当前为未开启云端记录模式", icon: "none" });
      return;
    }
    wx.navigateTo({ url: "/pages/privacy/privacy?mode=delete" });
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
