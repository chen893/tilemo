// 训练页（P3）：
// 本地选方案、计时、暂停、继续，仅在最终回调提交一次；
// 订阅云状态，清晰展示未开启本地体验提示与待提交项手动重试入口。

var core = require("../../lib/core");
var appStore = require("../../utils/app-store");
var shareLib = require("../../lib/share");
var theme = require("../../lib/theme");

Page({
  data: {
    themeClass: "",
    themeMode: "light",
    plans: [],
    defaultPlanId: "",
    showGuide: false,
    prefSaving: false,
    savingPlanId: "",
    cloudEnabled: false,
    accountStatus: "idle",
    pendingOutboxCount: 0,
    outboxSyncing: false,
    lastSaveState: "",
    lastSaveText: ""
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
    var p = this.selectComponent("#player");
    if (p) p.pauseIfRunning();
  },

  loadAll: function () {
    this.renderFromState(appStore.getState());
  },

  renderFromState: function (state) {
    this._hasRendered = true;
    var st = state || appStore.getState();
    var store = this.store || appStore.getStore();
    var raw = store.getPlans();
    var plans = [];
    for (var i = 0; i < raw.length; i++) {
      var p = raw[i];
      plans.push({
        id: p.id,
        planVersion: p.planVersion || 1,
        name: p.name,
        desc: p.desc,
        contract: p.contract,
        relax: p.relax,
        reps: p.reps,
        sets: p.sets,
        idxLabel: core.pad2(i + 1) + " / " + core.pad2(raw.length),
        durationLabel: core.formatPlanDuration(p)
      });
    }
    var outbox = st.outbox || { totalCount: 0, syncing: false };
    this.setData({
      plans: plans,
      defaultPlanId: (st.preferences && st.preferences.defaultPlanId) || "plan_beginner",
      cloudEnabled: st.accountStatus === "active",
      accountStatus: st.accountStatus || "idle",
      pendingOutboxCount: outbox.totalCount || 0,
      outboxSyncing: !!outbox.syncing
    });
  },

  onOpenConsent: function () {
    var modal = this.selectComponent("#consentModal");
    if (modal && typeof modal.open === "function") modal.open();
  },

  onConsentOpened: function () {
    this.loadAll();
  },

  onRetryOutbox: function () {
    var self = this;
    return appStore.retryPending({ force: true }).then(function (res) {
      if (res && res.ok && res.remaining === 0) {
        self.setData({ lastSaveState: "saved_cloud", lastSaveText: "已保存到云端" });
      }
      return res;
    });
  },

  onToggleGuide: function () {
    this.setData({ showGuide: !this.data.showGuide });
  },

  _showToast: function (title) {
    if (typeof wx !== "undefined" && wx.showToast) {
      wx.showToast({ title: title, icon: "none" });
    }
  },

  onSetDefault: function (e) {
    var self = this;
    var id = e && e.currentTarget && e.currentTarget.dataset ? e.currentTarget.dataset.id : "";
    if (!id || id === this.data.defaultPlanId) {
      return Promise.resolve({ ok: false, noop: true });
    }
    if (!appStore.isCloudRecordingEnabled()) {
      this._showToast("开启云端记录后可切换默认方案");
      this.onOpenConsent();
      return Promise.resolve({ ok: false, consentRequired: true });
    }
    if (this.data.prefSaving) {
      return Promise.resolve({ ok: false, busy: true });
    }

    this.setData({ prefSaving: true, savingPlanId: id });
    return Promise.resolve(appStore.updateCloudPreferences({ defaultPlanId: id }))
      .then(function (res) {
        self.setData({ prefSaving: false, savingPlanId: "" });
        if (res && res.ok) {
          self._showToast("已设为默认方案");
          return res;
        }
        if (res && res.conflict) {
          self._showToast("云端偏好已更新，请核对后重试");
          return res;
        }
        var errMsg =
          res && res.error && res.error.message ? res.error.message : "设置失败，请稍后重试";
        self._showToast(errMsg);
        return res;
      })
      .catch(function (err) {
        self.setData({ prefSaving: false, savingPlanId: "" });
        self.renderFromState(appStore.getState());
        var errMsg = err && err.message ? err.message : "设置失败，请稍后重试";
        self._showToast(errMsg);
        return { ok: false, error: { message: errMsg } };
      });
  },

  onPick: function (e) {
    var id = e.currentTarget.dataset.id;
    var plans = this.data.plans;
    var plan = null;
    for (var i = 0; i < plans.length; i++) {
      if (plans[i].id === id) plan = plans[i];
    }
    if (!plan) return;
    this.setData({ lastSaveState: "", lastSaveText: "" });
    this.selectComponent("#player").start(plan);
  },

  onPlayerClose: function (e) {
    this.loadAll();
    var d = e.detail || {};
    if (d.saveState) {
      this.setData({
        lastSaveState: d.saveState,
        lastSaveText: d.saveStatusText || ""
      });
    }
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
      var self = this;
      setTimeout(function () {
        self.openShare("milestone", m);
      }, 280);
    }
  },

  openShare: function (type, milestone) {
    var st = appStore.getState();
    if (!shareLib.canBuildShareCard(st)) {
      wx.showToast({ title: "等待云端保存完成后可生成分享卡", icon: "none" });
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
      title: "一组一分钟，试一个方案",
      path: "/pages/home/home",
      imageUrl: (card && card.shareImage(event)) || "/assets/share-cover.png"
    };
  }
});
