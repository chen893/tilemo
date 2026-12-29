// 记录页（P3）：
// 1. 按月份调用 history.month 拉取月历汇总，点击某天分页调用 history.day 查询明细；
// 2. 完整训练与部分训练分开展示；热力图中仅有部分训练标「练过」，不标达标；
// 3. 本机待提交条目单列展示（可手动重试），绝不重复计入云端统计；
// 4. 查询失败保留本次会话上次结果并提示重试，不清空界面；支持隐私遮蔽与未开启引导。

var core = require("../../lib/core");
var appStore = require("../../utils/app-store");
var shareLib = require("../../lib/share");
var theme = require("../../lib/theme");

var DOW = ["日", "一", "二", "三", "四", "五", "六"];

function formatMonthKey(y, m) {
  return y + "-" + core.pad2(m + 1);
}

function parseDayKeyYearMonth(dayKey) {
  var parts = String(dayKey || "").split("-");
  return {
    y: Number(parts[0]),
    m: Number(parts[1]) - 1
  };
}

function isCurrentOrFutureMonth(cursor, ref) {
  var cy;
  var cm;
  if (typeof ref === "string") {
    var parsed = parseDayKeyYearMonth(ref);
    cy = parsed.y;
    cm = parsed.m;
  } else {
    var d = ref || new Date();
    cy = d.getFullYear();
    cm = d.getMonth();
  }
  return cursor.y > cy || (cursor.y === cy && cursor.m >= cm);
}

function outboxStatusLabel(status) {
  if (status === "submitting") return "提交中…";
  if (status === "blocked_conflict") return "冲突待处理";
  if (status === "blocked_auth") return "待核验身份";
  if (status === "paused_retry") return "已暂停自动重试";
  return "待联网提交";
}

Page({
  data: {
    themeClass: "",
    themeMode: "light",
    viewState: "idle", // idle | loading | active | error | masked | deleting
    errorText: "",
    streakCurrent: 0,
    totalDays: 0,
    totalSessions: 0,
    cursorLabel: "",
    isCurrentMonth: true,
    showJumpToday: false,
    monthActiveDays: 0,
    dow: DOW,
    cells: [],
    selectedKey: "",
    detail: null,
    showGoTrain: false,
    monthLoading: false,
    monthError: "",
    dayLoading: false,
    dayError: "",
    dayHasMore: false,
    pendingItems: [],
    outboxSyncing: false
  },

  onLoad: function () {
    var self = this;
    this._pageVisible = true;
    this._stateDirty = false;
    this._hasRendered = false;
    this._monthLoading = false;
    this._monthError = "";
    this._dayLoading = false;
    this._dayError = "";
    this.store = appStore.getStore();
    var todayStr = core.todayKey();
    this.cursor = parseDayKeyYearMonth(todayStr);
    this.lastGoodCells = [];
    this.lastGoodDetail = null;
    this._dayReqSeq = 0;
    this.setData({ selectedKey: todayStr });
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
    var self = this;
    this._pageVisible = true;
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
    if (state.historyMasked) {
      return appStore.verifyOnShow().then(function (res) {
        var next = appStore.getState();
        if (self._pageVisible && next.accountStatus === "active" && !next.historyMasked) {
          self.fetchCurrentMonth();
          if (self.data.selectedKey) {
            self.fetchDayDetail(self.data.selectedKey, false);
          }
        }
        return res;
      });
    }
    if (state.accountStatus === "active") {
      this.fetchCurrentMonth();
      if (this.data.selectedKey) {
        this.fetchDayDetail(this.data.selectedKey, false);
      }
    }
  },

  onHide: function () {
    this._pageVisible = false;
    var p = this.selectComponent("#player");
    if (p) p.pauseIfRunning();
    appStore.setHistoryMasked(true);
  },

  refresh: function () {
    this.renderFromState(appStore.getState());
  },

  fetchCurrentMonth: function () {
    var self = this;
    if (!appStore.isCloudRecordingEnabled()) return Promise.resolve({ ok: false });
    var monthKey = formatMonthKey(this.cursor.y, this.cursor.m);
    this._monthLoading = true;
    this._monthError = "";
    if (this._pageVisible) {
      this.setData({ monthLoading: true, monthError: "" });
    } else {
      this._stateDirty = true;
    }
    return appStore.loadMonth(monthKey).then(function (res) {
      var nextError = "";
      if (!(res && res.ok)) {
        // 查询失败保留本次会话上次结果并提示重试，绝不清空界面
        nextError =
          res && res.error && res.error.message
            ? res.error.message
            : "月历读取失败，已保留上次结果，可点击重试。";
      }
      self._monthLoading = false;
      self._monthError = nextError;
      if (self._pageVisible) {
        self.setData({ monthLoading: false, monthError: nextError });
      } else {
        self._stateDirty = true;
      }
      return res;
    });
  },

  fetchDayDetail: function (dayKey, loadMore) {
    var self = this;
    if (!dayKey || !appStore.isCloudRecordingEnabled()) return Promise.resolve({ ok: false });
    var cached = appStore.getDayCache(dayKey);
    var cursor = loadMore && cached ? cached.nextCursor : undefined;
    if (loadMore && !cursor) return Promise.resolve({ ok: true, done: true });

    var reqSeq = (this._dayReqSeq || 0) + 1;
    this._dayReqSeq = reqSeq;
    this._dayLoading = true;
    this._dayError = "";
    if (this._pageVisible) {
      this.setData({ dayLoading: true, dayError: "" });
    } else {
      this._stateDirty = true;
    }
    return appStore.loadDay(dayKey, cursor ? { cursor: cursor } : {}).then(function (res) {
      if (reqSeq !== self._dayReqSeq || dayKey !== self.data.selectedKey) {
        return res;
      }
      var nextError = "";
      if (!(res && res.ok)) {
        // 查询失败保留本次会话上次结果并提示重试，不清空界面
        nextError =
          res && res.error && res.error.message
            ? res.error.message
            : "当日明细读取失败，已保留上次结果，可点击重试。";
      }
      self._dayLoading = false;
      self._dayError = nextError;
      if (self._pageVisible) {
        self.setData({ dayLoading: false, dayError: nextError });
      } else {
        self._stateDirty = true;
      }
      return res;
    });
  },

  renderFromState: function (state) {
    this._hasRendered = true;
    var st = state || appStore.getState();
    var store = this.store || appStore.getStore();
    var plans = store.getPlans();
    var planMap = {};
    for (var p = 0; p < plans.length; p++) planMap[plans[p].id] = plans[p].name;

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

    if (viewState !== "active") {
      this.setData({
        viewState: viewState,
        errorText:
          (st.lastError && st.lastError.message) || "暂时无法读取云端记录，请检查网络后重试。",
        pendingItems: []
      });
      return;
    }

    var totals = (st.summary && st.summary.totals) || {
      totalDays: 0,
      completedSessions: 0,
      partialSessions: 0,
      metDays: 0
    };
    var streak = (st.summary && st.summary.streak) || { current: 0, longest: 0 };
    var y = this.cursor.y;
    var m = this.cursor.m;
    var firstDay = new Date(y, m, 1).getDay();
    var daysInMonth = new Date(y, m + 1, 0).getDate();
    var todayStr = core.todayKey();
    var isCurrentMonth = isCurrentOrFutureMonth(this.cursor, todayStr);
    var showJumpToday = !isCurrentMonth || this.data.selectedKey !== todayStr;
    var monthActiveDays = 0;
    var cells = [];
    var i;

    for (i = 0; i < firstDay; i++) {
      cells.push({ idx: "e" + i, empty: true, key: "", day: 0, level: 0, doneCount: 0, partialCount: 0, totalCount: 0 });
    }
    for (var d = 1; d <= daysInMonth; d++) {
      var key = core.ymd(new Date(y, m, d));
      var entry = store.getDay(key);
      var doneCount = core.completedCountOfDay(entry);
      var partialCount = entry && typeof entry.partialCount === "number" ? entry.partialCount : 0;
      var totalCount =
        entry && entry.sessions && entry.sessions.length
          ? entry.sessions.length
          : doneCount + partialCount;
      if (doneCount > 0 || partialCount > 0 || totalCount > 0) {
        monthActiveDays += 1;
      }
      // 热力图中仅有部分训练标「练过」，不标达标（level 固定为 1）
      var cntLabel = "";
      if (doneCount > 0) {
        cntLabel = doneCount + "组";
      } else if (partialCount > 0 || totalCount > 0) {
        cntLabel = "练过";
      }
      cells.push({
        idx: key,
        empty: false,
        key: key,
        day: d,
        level: core.levelOfDay(entry),
        doneCount: doneCount,
        partialCount: partialCount,
        totalCount: totalCount,
        cntLabel: cntLabel,
        isToday: key === todayStr,
        isFuture: key > todayStr,
        selected: key === this.data.selectedKey
      });
    }

    this.lastGoodCells = cells;

    // 本机待提交条目单列展示，绝不计入云端统计
    var outbox = st.outbox || { items: [], syncing: false };
    var rawPending = Array.isArray(outbox.items) ? outbox.items : [];
    var pendingItems = [];
    for (var k = 0; k < rawPending.length; k++) {
      var item = rawPending[k];
      pendingItems.push({
        sessionId: item.sessionId,
        planName: planMap[item.planId] || item.planId,
        reps: item.completedReps,
        finished: !!item.finished,
        dayKey: core.computeDayKey(item.endedAtMs, item.offsetMin),
        clock: core.formatClock(item.endedAtMs),
        status: item.status,
        statusLabel: outboxStatusLabel(item.status),
        errorMessage: item.lastErrorMessage || ""
      });
    }

    this.setData({
      viewState: "active",
      streakCurrent: streak.current || 0,
      totalDays: totals.totalDays || 0,
      totalSessions: totals.completedSessions || 0,
      cursorLabel: y + " · " + core.pad2(m + 1),
      isCurrentMonth: isCurrentMonth,
      showJumpToday: showJumpToday,
      monthActiveDays: monthActiveDays,
      cells: cells,
      pendingItems: pendingItems,
      outboxSyncing: !!outbox.syncing,
      monthLoading: !!this._monthLoading,
      monthError: this._monthError || "",
      dayLoading: !!this._dayLoading,
      dayError: this._dayError || ""
    });

    if (this.data.selectedKey) {
      this.applyDetail(this.data.selectedKey, planMap);
    }
  },

  applyDetail: function (key, planMap) {
    var store = this.store || appStore.getStore();
    var state = appStore.getState();
    var entry = store.getDay(key);
    var cachedDay = appStore.getDayCache(key);
    var settings = store.getSettings();
    var plans = store.getPlans();
    if (!planMap) {
      planMap = {};
      for (var p = 0; p < plans.length; p++) planMap[plans[p].id] = plans[p].name;
    }

    var completedSessions = [];
    var partialSessions = [];
    if (entry && entry.sessions) {
      for (var i = 0; i < entry.sessions.length; i++) {
        var ses = entry.sessions[i];
        var clock = core.formatClock(ses.ts);
        var durText = core.formatDuration(ses.durationSec);
        var row = {
          idx: ses.sessionId || key + "-" + i,
          planName: planMap[ses.planId] || "自定义",
          reps: ses.completedReps,
          subText: clock ? durText + " · " + clock : durText,
          finished: !!ses.finished
        };
        if (row.finished) {
          completedSessions.push(row);
        } else {
          partialSessions.push(row);
        }
      }
    }

    var isToday = key === core.todayKey();
    var doneCount = core.completedCountOfDay(entry);
    var partialCount = entry && typeof entry.partialCount === "number" ? entry.partialCount : partialSessions.length;
    var hasRecord = doneCount > 0 || partialCount > 0;
    // 有记录日读取 daily_stats.goalGroups 快照；无记录的今天读取当前偏好
    var goal =
      hasRecord && entry && typeof entry.goalGroups === "number" && entry.goalGroups > 0
        ? entry.goalGroups
        : isToday
          ? (state.preferences && state.preferences.dailyGoalGroups) || settings.dailyGoalGroups || 3
          : 0;
    var summaryText = "未训练";
    if (goal > 0) {
      summaryText =
        "已完成 " +
        doneCount +
        " / " +
        goal +
        " 组" +
        (partialCount > 0 ? " · 部分 " + partialCount + " 次" : "");
    } else if (partialCount > 0) {
      summaryText = "部分训练 " + partialCount + " 次";
    }

    var detailObj = {
      label: key.replace(/-/g, ".").slice(5) + (isToday ? " · 今天" : ""),
      count: doneCount,
      partialCount: partialCount,
      goal: goal,
      summaryText: summaryText,
      completedSessions: completedSessions,
      partialSessions: partialSessions
    };
    this.lastGoodDetail = detailObj;

    this.setData({
      detail: detailObj,
      dayHasMore: !!(cachedDay && cachedDay.nextCursor),
      showGoTrain:
        isToday &&
        completedSessions.length === 0 &&
        partialSessions.length === 0 &&
        doneCount === 0 &&
        partialCount === 0
    });
  },

  onTapDay: function (e) {
    var key = e.currentTarget.dataset.key;
    var future = e.currentTarget.dataset.future;
    if (future) return;
    var cells = this.data.cells;
    for (var i = 0; i < cells.length; i++) {
      if (!cells[i].empty) cells[i].selected = cells[i].key === key;
    }
    var todayStr = core.todayKey();
    var isCurrentMonth = isCurrentOrFutureMonth(this.cursor, todayStr);
    this._dayReqSeq = (this._dayReqSeq || 0) + 1;
    this._dayLoading = false;
    this._dayError = "";
    this.setData({
      cells: cells,
      selectedKey: key,
      isCurrentMonth: isCurrentMonth,
      showJumpToday: !isCurrentMonth || key !== todayStr,
      dayLoading: false,
      dayError: ""
    });
    this.applyDetail(key);
    if (appStore.isCloudRecordingEnabled()) {
      this.fetchDayDetail(key, false);
    }
  },

  onLoadMoreDay: function () {
    if (!this.data.selectedKey || this.data.dayLoading || !this.data.dayHasMore) return;
    return this.fetchDayDetail(this.data.selectedKey, true);
  },

  onRetryMonth: function () {
    return this.fetchCurrentMonth();
  },

  onRetryDay: function () {
    if (!this.data.selectedKey) return;
    return this.fetchDayDetail(this.data.selectedKey, false);
  },

  onRetryAccount: function () {
    return appStore.resumeAccount({ autoFlush: true });
  },

  onRetryOutbox: function () {
    return appStore.flushOutbox({ force: true });
  },

  onRetryPendingItem: function (e) {
    var sid = e.currentTarget.dataset.sid;
    if (!sid) return;
    return appStore.retryOutboxItem(sid);
  },

  onOpenConsent: function () {
    var modal = this.selectComponent("#consentModal");
    if (modal && typeof modal.open === "function") modal.open();
  },

  onConsentOpened: function () {
    this.fetchCurrentMonth();
    if (this.data.selectedKey) {
      this.fetchDayDetail(this.data.selectedKey, false);
    }
  },

  onPrevMonth: function () {
    var todayStr = core.todayKey();
    var m = this.cursor.m - 1;
    var y = this.cursor.y;
    if (m < 0) {
      m = 11;
      y -= 1;
    }
    this.cursor = { y: y, m: m };
    this._dayReqSeq = (this._dayReqSeq || 0) + 1;
    this._dayLoading = false;
    this._monthError = "";
    this._dayError = "";
    this.setData({
      selectedKey: "",
      detail: null,
      showGoTrain: false,
      isCurrentMonth: isCurrentOrFutureMonth(this.cursor, todayStr),
      showJumpToday: true,
      dayLoading: false,
      monthError: "",
      dayError: ""
    });
    this.refresh();
    if (appStore.isCloudRecordingEnabled()) {
      this.fetchCurrentMonth();
    }
  },

  onNextMonth: function () {
    var todayStr = core.todayKey();
    if (isCurrentOrFutureMonth(this.cursor, todayStr)) {
      return;
    }
    var m = this.cursor.m + 1;
    var y = this.cursor.y;
    if (m > 11) {
      m = 0;
      y += 1;
    }
    this.cursor = { y: y, m: m };
    this._dayReqSeq = (this._dayReqSeq || 0) + 1;
    this._dayLoading = false;
    this._monthError = "";
    this._dayError = "";
    this.setData({
      selectedKey: "",
      detail: null,
      showGoTrain: false,
      isCurrentMonth: isCurrentOrFutureMonth(this.cursor, todayStr),
      showJumpToday: true,
      dayLoading: false,
      monthError: "",
      dayError: ""
    });
    this.refresh();
    if (appStore.isCloudRecordingEnabled()) {
      this.fetchCurrentMonth();
    }
  },

  onJumpToday: function () {
    var todayStr = core.todayKey();
    this.cursor = parseDayKeyYearMonth(todayStr);
    this._dayReqSeq = (this._dayReqSeq || 0) + 1;
    this._dayLoading = false;
    this._monthError = "";
    this._dayError = "";
    this.setData({
      selectedKey: todayStr,
      isCurrentMonth: true,
      showJumpToday: false,
      dayLoading: false,
      monthError: "",
      dayError: ""
    });
    this.refresh();
    if (appStore.isCloudRecordingEnabled()) {
      this.fetchCurrentMonth();
      this.fetchDayDetail(todayStr, false);
    }
  },

  onGoTrain: function () {
    var plan = appStore.getActivePlan(this.store);
    var p = this.selectComponent("#player");
    if (!plan || !p) return;
    p.start(plan);
  },

  onPlayerClose: function (e) {
    this.refresh();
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

  openShare: function (type, milestone) {
    var st = appStore.getState();
    if (!shareLib.canBuildShareCard(st)) {
      wx.showToast({ title: "等待云端记录确认后可生成分享卡", icon: "none" });
      return;
    }
    var store = this.store || appStore.getStore();
    var snapshot = {
      summary: st.summary,
      preferences: st.preferences,
      getDay: function (key) {
        return store.getDay(key);
      }
    };
    var card = shareLib.buildCardData(snapshot, st.preferences, {
      type: type,
      theme: this.data.themeMode,
      milestone: milestone || null,
      quoteIndex: new Date().getDate()
    });
    var sc = this.selectComponent("#shareCard");
    if (sc) sc.open(card);
  },

  onShareAppMessage: function (event) {
    var card = this.selectComponent("#shareCard");
    return {
      title: "每天一分钟，攒出来的记录",
      path: "/pages/home/home",
      imageUrl: (card && card.shareImage(event)) || "/assets/share-cover.png"
    };
  }
});
