// 今日页（P3）：
// 1. 订阅 app-store.js 云状态，展示今日完成组数、当日目标（读 daily_stats.goalGroups，无记录日用当前偏好）、连续天数与默认方案；
// 2. 严格区分「尚无训练」「正在加载」「暂时无法读取（提供重试）」「隐私遮蔽」「未开启云端记录」，严禁把请求失败显示为 0；
// 3. 后台切换返回（onHide 遮蔽 / onShow 核验）时遮蔽历史内容，核验后再展示；
// 4. 未开启云端记录时展示清晰引导与「开启云端记录」入口，同时允许直接本地体验节拍训练。

var core = require("../../lib/core");
var appStore = require("../../utils/app-store");
var shareLib = require("../../lib/share");
var theme = require("../../lib/theme");

var WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function themeFields(setting) {
  var fields = theme.apply(setting);
  fields.shareIcon = theme.icon("share", fields.themeMode);
  return fields;
}

Page({
  data: {
    themeClass: "",
    themeMode: "light",
    shareIcon: "/assets/icons/share.png",
    dateLabel: "",
    quote: "",
    viewState: "idle", // idle | loading | active | error | masked | deleting
    errorText: "",
    deletingText: "",
    done: 0,
    goal: 3,
    doneDisplay: "—",
    goalDisplay: "—",
    partialToday: 0,
    isEmptyToday: false,
    isDone: false,
    streakCurrent: 0,
    streakLongest: 0,
    week: [],
    pendingOutboxCount: 0,
    outboxSyncing: false,
    planName: "",
    planDuration: "",
    planRhythm: "",
    ctaText: "开始训练"
  },

  onLoad: function () {
    var self = this;
    this._pageVisible = true;
    this._stateDirty = false;
    this._hasRendered = false;
    this._lastRenderedDayKey = "";
    this.store = appStore.getStore();
    var s = this.store.getSettings();
    this.setData(themeFields(s.theme));
    this.unwatch = theme.watch(function () {
      var cur = self.store.getSettings();
      if (cur.theme === "system") self.setData(themeFields("system"));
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
    var self = this;
    this._pageVisible = true;
    var state = appStore.getState();
    var nextTheme = themeFields(state.devicePrefs.theme);
    var themeChanged =
      nextTheme.themeClass !== this.data.themeClass ||
      nextTheme.themeMode !== this.data.themeMode ||
      nextTheme.shareIcon !== this.data.shareIcon;
    if (themeChanged) {
      this.setData(nextTheme);
    }
    var dayChanged = core.todayKey() !== this._lastRenderedDayKey;
    if (this._stateDirty || themeChanged || !this._hasRendered || dayChanged) {
      this._stateDirty = false;
      this.renderFromState(state);
    }
    if (state.historyMasked) {
      return appStore.verifyOnShow().then(function (res) {
        var next = appStore.getState();
        if (next.accountStatus === "active" && !next.historyMasked) {
          self._ensureRecentMonths();
        }
        return res;
      });
    }
    if (state.accountStatus === "active") {
      this._ensureRecentMonths();
    }
  },

  onHide: function () {
    this._pageVisible = false;
    var p = this.selectComponent("#player");
    if (p) p.pauseIfRunning();
    appStore.setHistoryMasked(true);
  },

  _ensureRecentMonths: function () {
    var days = core.lastDays(7);
    var months = {};
    for (var i = 0; i < days.length; i++) {
      months[days[i].key.slice(0, 7)] = true;
    }
    var keys = Object.keys(months);
    for (var j = 0; j < keys.length; j++) {
      if (!appStore.getMonthCache(keys[j])) {
        appStore.loadMonth(keys[j]);
      }
    }
  },

  loadAll: function () {
    this.renderFromState(appStore.getState());
  },

  renderFromState: function (state) {
    this._hasRendered = true;
    var st = state || appStore.getState();
    var store = this.store || appStore.getStore();
    var devicePrefs = st.devicePrefs || store.getSettings();
    var activePlan = appStore.getActivePlan(store);
    var now = new Date();
    var dateLabel = now.getMonth() + 1 + "." + core.pad2(now.getDate()) + " " + WEEK[now.getDay()];
    var planName = activePlan ? activePlan.name : "";
    var planDuration = activePlan ? core.formatPlanDuration(activePlan) : "";
    var planRhythm = activePlan
      ? "收紧 " +
        activePlan.contract +
        " 秒 · 放松 " +
        activePlan.relax +
        " 秒 · " +
        activePlan.reps +
        " 次" +
        (activePlan.sets && activePlan.sets > 1 ? " × " + activePlan.sets + " 组" : "")
      : "";
    var outbox = st.outbox || { totalCount: 0, syncing: false };
    var days = core.lastDays(7);
    var todayStr = core.todayKey();
    this._lastRenderedDayKey = todayStr;

    var viewState = "idle";
    if (st.historyMasked) {
      viewState = "masked";
    } else if (st.accountStatus === "loading") {
      viewState = "loading";
    } else if (st.accountStatus === "auth_failed") {
      viewState = "error";
    } else if (
      st.accountStatus === "deleting" ||
      st.accountStatus === "deletion_pending_offline"
    ) {
      viewState = "deleting";
    } else if (st.accountStatus === "active") {
      viewState = "active";
    }

    var done = 0;
    var partialToday = 0;
    var goal = (st.preferences && st.preferences.dailyGoalGroups) || 3;
    var streakCurrent = 0;
    var streakLongest = 0;
    var week = [];
    var isDone = false;
    var isEmptyToday = false;
    var doneDisplay = "—";
    var goalDisplay = "—";

    if (viewState === "active") {
      var todaySummary = st.summary && st.summary.today;
      var cachedToday = store.getDay(todayStr);
      var todayObj = cachedToday || (todaySummary && todaySummary.dayKey === todayStr ? todaySummary : null);
      done = core.completedCountOfDay(todayObj);
      partialToday =
        todayObj && typeof todayObj.partialCount === "number" ? todayObj.partialCount : 0;
      var hasTodayRecord = done > 0 || partialToday > 0;
      // 当日有记录时严格读 daily_stats.goalGroups 快照；无记录日读当前偏好
      goal =
        hasTodayRecord && todayObj && typeof todayObj.goalGroups === "number" && todayObj.goalGroups > 0
          ? todayObj.goalGroups
          : (st.preferences && st.preferences.dailyGoalGroups) || 3;
      isDone = done >= goal && done > 0;
      isEmptyToday = done === 0 && partialToday === 0;
      doneDisplay = String(done);
      goalDisplay = String(goal);
      streakCurrent = (st.summary && st.summary.streak && st.summary.streak.current) || 0;
      streakLongest =
        (st.summary && st.summary.streak && st.summary.streak.longest) || streakCurrent;

      for (var i = 0; i < days.length; i++) {
        var d = days[i];
        var entry = store.getDay(d.key);
        week.push({
          key: d.key,
          label: d.label,
          level: core.levelOfDay(entry),
          isToday: d.key === todayStr
        });
      }
    } else {
      for (var j = 0; j < days.length; j++) {
        week.push({
          key: days[j].key,
          label: days[j].label,
          level: 0,
          isToday: days[j].key === todayStr
        });
      }
    }

    var quote = "";
    if (devicePrefs.dailyQuote && viewState !== "masked") {
      if (viewState === "active" && isDone) {
        quote = "今日目标已达成，想加练随时再来一组。";
      } else {
        var seed = now.getDate() + now.getMonth() * 31;
        quote = core.pickQuote(seed);
      }
    }

    var errorText =
      st.lastError && st.lastError.message
        ? st.lastError.message
        : "暂时无法读取云端记录，请检查网络后重试。";
    var deletingText =
      st.accountStatus === "deletion_pending_offline"
        ? "你已申请撤回同意并删除云端记录（等待联网核验原身份后优先办理）。"
        : "你的云端账号正在删除中，历史记录已冻结，可在设置页查看删除进度。";

    this.setData({
      dateLabel: dateLabel,
      quote: quote,
      viewState: viewState,
      errorText: errorText,
      deletingText: deletingText,
      done: done,
      goal: goal,
      doneDisplay: doneDisplay,
      goalDisplay: goalDisplay,
      partialToday: partialToday,
      isEmptyToday: isEmptyToday,
      isDone: isDone,
      streakCurrent: streakCurrent,
      streakLongest: streakLongest,
      week: week,
      pendingOutboxCount: outbox.totalCount || 0,
      outboxSyncing: !!outbox.syncing,
      planName: planName,
      planDuration: planDuration,
      planRhythm: planRhythm,
      ctaText: viewState === "active" && isDone ? "再练一组" : "开始训练"
    });
  },

  onOpenConsent: function () {
    var modal = this.selectComponent("#consentModal");
    if (modal && typeof modal.open === "function") {
      modal.open();
    }
  },

  onConsentOpened: function () {
    var monthKey = core.todayKey().slice(0, 7);
    appStore.loadMonth(monthKey);
    this.loadAll();
  },

  onRetryLoad: function () {
    return appStore.resumeAccount({ autoFlush: true });
  },

  onRetryOutbox: function () {
    return appStore.flushOutbox({ force: true });
  },

  onGoSettings: function () {
    wx.switchTab({ url: "/pages/settings/settings" });
  },

  onStart: function () {
    var plan = appStore.getActivePlan(this.store);
    if (!plan) return;
    this.selectComponent("#player").start(plan);
  },

  onSwitchPlan: function () {
    wx.switchTab({ url: "/pages/train/train" });
  },

  onPlayerClose: function (e) {
    this.loadAll();
    var d = e.detail || {};
    var self = this;
    if (d.openConsent === true) {
      this.onOpenConsent();
      return;
    }
    if (d.cloudConfirmed === false || !shareLib.canBuildShareCard(appStore.getState())) {
      return;
    }
    if (d.share === "daily") {
      this.openShare("daily");
    } else if (d.milestone) {
      var m = d.milestone;
      setTimeout(function () {
        self.openShare("milestone", m);
      }, 280);
    }
  },

  onShare: function () {
    if (this.data.viewState !== "active" || !shareLib.canBuildShareCard(appStore.getState())) {
      wx.showToast({ title: "开启云端记录后可生成进度分享卡", icon: "none" });
      return;
    }
    this.openShare("review");
  },

  openShare: function (type, milestone) {
    var self = this;
    var st = appStore.getState();
    if (!shareLib.canBuildShareCard(st)) {
      wx.showToast({ title: "等待云端记录确认后可生成分享卡", icon: "none" });
      return;
    }
    var store = this.store || appStore.getStore();
    var openWithSnapshot = function () {
      var latest = appStore.getState();
      if (!shareLib.canBuildShareCard(latest)) return;
      var snapshot = {
        summary: latest.summary,
        preferences: latest.preferences,
        getDay: function (key) {
          return store.getDay(key);
        }
      };
      var card = shareLib.buildCardData(snapshot, latest.preferences, {
        type: type,
        theme: self.data.themeMode,
        milestone: milestone || null,
        quoteIndex: new Date().getDate()
      });
      var sc = self.selectComponent("#shareCard");
      if (sc) sc.open(card);
    };
    if (type === "review") {
      var now = new Date();
      var startDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
      var startMonth = core.ymd(startDay).slice(0, 7);
      var curMonth = core.todayKey().slice(0, 7);
      var missing = [];
      if (!appStore.getMonthCache(curMonth)) missing.push(curMonth);
      if (startMonth !== curMonth && !appStore.getMonthCache(startMonth)) missing.push(startMonth);
      if (missing.length > 0) {
        Promise.all(
          missing.map(function (mk) {
            return appStore.loadMonth(mk);
          })
        ).then(openWithSnapshot);
        return;
      }
    }
    openWithSnapshot();
  },

  onShareAppMessage: function (event) {
    var card = this.selectComponent("#shareCard");
    return {
      title: "今天，提了么？",
      path: "/pages/home/home",
      imageUrl: (card && card.shareImage(event)) || "/assets/share-cover.png"
    };
  }
});
