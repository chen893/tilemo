// 训练播放层：全屏覆盖，驱动 lib/core 的 Metro 状态机。
// 双通道视觉编码：收紧（暖红向心） vs 放松（鼠尾草绿舒展）；
// 暂停态中央明确标注「已暂停」，完成回执停留至用户主动操作。

var core = require("../../lib/core");
var appStore = require("../../utils/app-store");
var audio = require("../../lib/audio");
var themeUtil = require("../../lib/theme");
var panda = require("../../lib/panda");

function safe(fn) {
  try {
    fn();
  } catch (e) {
    // 静默
  }
}

Component({
  options: {
    styleIsolation: "apply-shared"
  },

  properties: {},

  data: {
    visible: false,
    stage: "prep",
    phase: "contract",
    phaseText: "",
    cueText: "",
    remaining: 3,
    prepN: 3,
    planSummary: "",
    planDetail: "",
    progressText: "",
    pauseLabel: "",
    doneSummary: "",
    progressPct: 0,
    phaseSec: 1,
    doneSub: "",
    saveState: "idle",
    saveStatusText: "",
    paused: false,
    confirmingEnd: false
  },

  lifetimes: {
    attached: function () {
      this.metro = null;
      this.currentPlan = null;
      this.currentSessionId = "";
      this.sessionSubmitted = false;
      this.sessionRunSeq = 0;
      this.unsubscribe = null;
      this.lastPhase = "";
      this.cueTracker = audio.createCueTracker();
      this.pendingMilestone = null;
      this.wantShare = "";
      this.wantOpenConsent = false;
      this.pandaEngine = new panda.PandaEngine();
      this.pandaCanvas = null;
      this.pandaCtx = null;
      this.pandaSize = 240;
      this.pandaTimer = null;
      this.pandaInitTimer = null;
      this.pandaLoopSeq = 0;
      this.pandaUseTimeout = false;
      this.pandaLastTs = 0;
      this.themeMode = "light";
      this.endConfirmTimer = null;
    },
    detached: function () {
      this.clearEndConfirm();
      this.stopPandaLoop();
      this.teardown();
      audio.dispose();
      this.setTabBarHidden(false);
    }
  },

  methods: {
    clearEndConfirm: function () {
      if (this.endConfirmTimer) {
        clearTimeout(this.endConfirmTimer);
        this.endConfirmTimer = null;
      }
      if (this.data && this.data.confirmingEnd) {
        this.setData({ confirmingEnd: false });
      }
    },

    teardown: function () {
      this.clearEndConfirm();
      if (this.unsubscribe) {
        this.unsubscribe();
        this.unsubscribe = null;
      }
      if (this.metro) {
        this.metro.dispose();
        this.metro = null;
      }
    },

    ensureMetro: function () {
      if (this.metro) return this.metro;
      var self = this;
      this.metro = new core.Metro({
        onRecord: function (plan, reps, dur, finished) {
          self._handleSessionRecord(plan, reps, dur, finished);
        },
        onAfterClose: function (completion) {
          var milestone = self.pendingMilestone;
          var share = self.wantShare;
          var openConsent = !!self.wantOpenConsent;
          var finalSaveState = self.data.saveState;
          var finalSaveStatusText = self.data.saveStatusText;
          var cloudConfirmed = finalSaveState === "saved_cloud";
          self.pendingMilestone = null;
          self.wantShare = "";
          self.wantOpenConsent = false;
          self.clearEndConfirm();
          self.stopPandaLoop();
          audio.stopAll();
          self.setData({
            visible: false,
            paused: false,
            confirmingEnd: false,
            doneSub: "",
            doneSummary: "",
            saveState: "idle",
            saveStatusText: ""
          });
          self.setTabBarHidden(false);
          self.triggerEvent("close", {
            finished: !!completion,
            milestone: cloudConfirmed ? milestone : null,
            share: cloudConfirmed ? share : "",
            openConsent: openConsent,
            saveState: finalSaveState,
            saveStatusText: finalSaveStatusText,
            cloudConfirmed: cloudConfirmed
          });
        }
      });
      return this.metro;
    },

    // 仅在最终结束回调执行一次：准备阶段取消、0 次动作、关闭弹窗/返回/分享均不重复提交。
    _handleSessionRecord: function (plan, reps, dur, finished) {
      if (this.sessionSubmitted) return;
      var completedReps = Math.round(Number(reps || 0));
      if (!plan || completedReps < 1) return;

      this.sessionSubmitted = true;
      this.pendingMilestone = null;

      var totalReps = (plan.reps || 0) * (plan.sets || 1);
      var isFinished = !!finished && completedReps >= totalReps;
      var endedAtMs = Date.now();
      var offsetMin = core.getLocalOffsetMin(new Date(endedAtMs));
      var durationSec = Math.max(1, Math.round(Number(dur || 1)));
      var sessionId = this.currentSessionId || core.generateSessionId();
      this.currentSessionId = sessionId;

      // T01：未开启云端记录时可正常体验节拍训练，但不入队、不发云请求、不持久化训练记录。
      if (!appStore.isCloudRecordingEnabled()) {
        this.setData({
          saveState: "completed_local",
          saveStatusText: "已完成训练（未开启云端记录，本次不保存）"
        });
        return;
      }

      var payload = {
        sessionId: sessionId,
        planId: plan.id,
        planVersion: plan.planVersion || 1,
        endedAtMs: endedAtMs,
        offsetMin: offsetMin,
        completedReps: completedReps,
        durationSec: durationSec,
        finished: isFinished
      };
      this.lastSubmittedPayload = payload;

      var self = this;
      var runSeq = this.sessionRunSeq;
      this.setData({
        saveState: "saving",
        saveStatusText: "正在保存到云端…"
      });

      this.lastSubmitPromise = appStore.submitSession(payload).then(function (res) {
        if (runSeq !== self.sessionRunSeq) return res;
        if (res && res.ok && res.state === "saved_cloud") {
          if (isFinished && res.milestone) {
            self.pendingMilestone = res.milestone;
          }
          var prog = appStore.getTodayProgress(appStore.getStore());
          self.setData({
            saveState: "saved_cloud",
            saveStatusText: "已保存到云端",
            doneSummary: "今日 " + prog.done + " / " + prog.goal + " 组"
          });
          return res;
        }
        if (res && res.state === "queued_offline") {
          self.setData({
            saveState: "queued_offline",
            saveStatusText: "已暂存，联网后提交"
          });
          return res;
        }
        var errMsg =
          res && res.error && res.error.message ? res.error.message : "暂存失败或保存失败，请稍后重试";
        self.setData({
          saveState: "save_failed",
          saveStatusText: errMsg
        });
        return res;
      });
    },

    onRetrySave: function () {
      var self = this;
      if (!this.currentSessionId || !appStore.isCloudRecordingEnabled()) return;
      var runSeq = this.sessionRunSeq;
      this.setData({
        saveState: "saving",
        saveStatusText: "正在重新提交到云端…"
      });
      var hasOutboxItem = false;
      var snap = appStore.getState().outbox;
      if (snap && Array.isArray(snap.items)) {
        for (var i = 0; i < snap.items.length; i++) {
          if (snap.items[i].sessionId === this.currentSessionId) {
            hasOutboxItem = true;
            break;
          }
        }
      }
      var req = hasOutboxItem
        ? appStore.retryOutboxItem(this.currentSessionId)
        : this.lastSubmittedPayload
          ? appStore.submitSession(this.lastSubmittedPayload)
          : Promise.resolve({ ok: false, error: { message: "无可重试记录" } });

      this.lastSubmitPromise = req.then(function (res) {
        if (runSeq !== self.sessionRunSeq) return res;
        if (res && res.ok && (res.state === "saved_cloud" || res.data)) {
          if (self.lastSubmittedPayload && self.lastSubmittedPayload.finished && res.milestone) {
            self.pendingMilestone = res.milestone;
          }
          var prog = appStore.getTodayProgress(appStore.getStore());
          self.setData({
            saveState: "saved_cloud",
            saveStatusText: "已保存到云端",
            doneSummary: "今日 " + prog.done + " / " + prog.goal + " 组"
          });
          return res;
        }
        if (res && res.state === "queued_offline") {
          self.setData({
            saveState: "queued_offline",
            saveStatusText: "已暂存，联网后提交"
          });
          return res;
        }
        var errMsg =
          res && res.error && res.error.message ? res.error.message : "暂存失败或保存失败，请稍后重试";
        self.setData({
          saveState: "save_failed",
          saveStatusText: errMsg
        });
        return res;
      });
      return this.lastSubmitPromise;
    },

    start: function (plan) {
      if (!plan) return;
      var metro = this.ensureMetro();
      var self = this;
      this.currentPlan = plan;
      // 每次开始训练生成稳定随机 sessionId，同一次训练（含暂停/继续）全程复用。
      this.currentSessionId = core.generateSessionId();
      this.sessionSubmitted = false;
      this.sessionRunSeq += 1;
      this.lastSubmitPromise = null;
      this.lastPhase = "";
      this.cueTracker.reset();
      this.pendingMilestone = null;
      this.wantShare = "";
      this.wantOpenConsent = false;
      this.settings = appStore.getStore().getSettings();
      if (this.settings && this.settings.sound) {
        safe(function () { audio.preload(null, { enabled: true }); });
      }
      this.themeMode = themeUtil.resolve(this.settings && this.settings.theme);
      this.pandaEngine.reset();
      this.clearEndConfirm();

      if (this.unsubscribe) this.unsubscribe();
      this.unsubscribe = metro.subscribe(function (s) {
        self.sync(s);
      });

      this.setData({
        visible: true,
        paused: false,
        confirmingEnd: false,
        doneSub: "",
        doneSummary: "",
        saveState: "idle",
        saveStatusText: "",
        planSummary: plan.name + " · " + core.formatPlanDuration(plan),
        planDetail:
          "收紧 " +
          plan.contract +
          " 秒 · 放松 " +
          plan.relax +
          " 秒 · " +
          plan.reps +
          " 次 × " +
          plan.sets +
          " 组"
      }, function () {
        if (typeof wx !== "undefined" && wx.nextTick) {
          wx.nextTick(function () { self.initPandaCanvas(0); });
        } else {
          setTimeout(function () { self.initPandaCanvas(0); }, 16);
        }
      });
      this.setTabBarHidden(true);
      metro.open(plan);
    },

    initPandaCanvas: function (retry) {
      var self = this;
      var attempt = retry || 0;
      if (!this.data.visible) return;
      this.stopPandaLoop();
      var seq = ++this.pandaLoopSeq;

      function scheduleRetry() {
        if (!self.data.visible || seq !== self.pandaLoopSeq) return;
        if (attempt >= 15) return;
        self.pandaInitTimer = setTimeout(function () {
          self.pandaInitTimer = null;
          self.initPandaCanvas(attempt + 1);
        }, 60);
      }

      safe(function () {
        var query = self.createSelectorQuery();
        query
          .select("#pandaCanvas")
          .fields({ node: true, size: true })
          .exec(function (res) {
            if (!self.data.visible || seq !== self.pandaLoopSeq) return;
            var item = res && res[0];
            if (!item || !item.node || !item.width || !item.height) {
              scheduleRetry();
              return;
            }
            var canvas = item.node;
            var size = Math.min(item.width, item.height);
            var dpr = 2;
            try {
              dpr = (wx.getWindowInfo ? wx.getWindowInfo().pixelRatio : wx.getSystemInfoSync().pixelRatio) || 2;
            } catch (e) {}
            dpr = Math.min(3, Math.max(1, dpr));
            canvas.width = Math.round(size * dpr);
            canvas.height = Math.round(size * dpr);
            var ctx = canvas.getContext("2d");
            if (!ctx) {
              scheduleRetry();
              return;
            }
            if (ctx.setTransform) {
              ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            } else {
              ctx.scale(dpr, dpr);
            }
            self.pandaCanvas = canvas;
            self.pandaCtx = ctx;
            self.pandaSize = size;
            self.pandaUseTimeout = false;
            self.pandaLastTs = Date.now();
            self.startPandaLoop(seq);
          });
      });
    },

    startPandaLoop: function (seq) {
      var self = this;
      var runSeq = seq != null ? seq : ++this.pandaLoopSeq;
      function scheduleNext() {
        if (!self.data.visible || runSeq !== self.pandaLoopSeq) return;
        if (!self.pandaUseTimeout && self.pandaCanvas && typeof self.pandaCanvas.requestAnimationFrame === "function") {
          try {
            self.pandaTimer = self.pandaCanvas.requestAnimationFrame(tick);
            return;
          } catch (e) {
            self.pandaUseTimeout = true;
          }
        }
        self.pandaTimer = setTimeout(tick, 33);
      }
      function tick() {
        if (!self.pandaCtx || !self.data.visible || runSeq !== self.pandaLoopSeq) return;
        var now = Date.now();
        var dt = Math.min(0.05, Math.max(0.001, (now - self.pandaLastTs) / 1000));
        self.pandaLastTs = now;
        try {
          var frame = self.pandaEngine.step(dt, self.themeMode);
          panda.drawPandaCanvas(self.pandaCtx, self.pandaSize, frame, self.themeMode);
        } catch (e) {
          // 单帧容错，不中断后续渲染循环
        }
        scheduleNext();
      }
      tick();
    },

    stopPandaLoop: function () {
      this.pandaLoopSeq++;
      if (this.pandaInitTimer) {
        clearTimeout(this.pandaInitTimer);
        this.pandaInitTimer = null;
      }
      if (this.pandaTimer) {
        if (this.pandaCanvas && typeof this.pandaCanvas.cancelAnimationFrame === "function") {
          try {
            this.pandaCanvas.cancelAnimationFrame(this.pandaTimer);
          } catch (e) {}
        }
        clearTimeout(this.pandaTimer);
        this.pandaTimer = null;
      }
    },

    sync: function (s) {
      var plan = this.currentPlan || {};
      var copy = panda.getPandaCopy(s, plan.contract || 3);
      var phaseText = copy.pillText;
      var cueText = copy.cueText;

      this.pandaEngine.sync({
        stage: s.stage,
        state: s.state,
        phase: s.phase,
        remaining: s.remaining,
        startedReps: s.startedReps,
        contractSec: plan.contract || 3,
        relaxSec: plan.relax || 3
      });

      var progressText =
        (s.sets || 1) > 1
          ? "第 " + (s.setIdx + 1) + "/" + s.sets + " 组 · " + s.startedReps + " / " + (s.totalReps || 0) + " 次"
          : s.startedReps + " / " + (s.totalReps || 0) + " 次";
      var paused = s.state === "paused";
      var pauseLabel = paused ? "已暂停" : "";
      var pct = s.totalReps ? Math.round((s.startedReps / s.totalReps) * 100) : 0;
      var phaseSec = s.phase === "contract" ? plan.contract || 1 : plan.relax || 1;
      var latestState = appStore.getState();
      var settings = (latestState && latestState.devicePrefs) || this.settings || appStore.getStore().getSettings();
      this.settings = settings;

      // 仅在云端记录已开启且收到云端确认回执（saved_cloud）后才显示今日进度摘要，避免保存中/未同意/暂存失败时展示虚假或过期统计。
      var doneSummary = "";
      if (s.stage === "done" && appStore.isCloudRecordingEnabled() && this.data.saveState === "saved_cloud") {
        var prog = appStore.getTodayProgress(appStore.getStore());
        doneSummary = "今日 " + prog.done + " / " + prog.goal + " 组";
      }

      if (s.stage !== "breath") {
        this.clearEndConfirm();
      }

      this.setData({
        stage: s.stage,
        phase: s.phase,
        phaseText: phaseText,
        cueText: cueText,
        remaining: s.remaining,
        prepN: s.prepN,
        progressText: progressText,
        pauseLabel: pauseLabel,
        doneSummary: doneSummary,
        progressPct: pct,
        phaseSec: phaseSec,
        doneSub: s.doneSub,
        paused: paused
      });

      var cueAction = this.cueTracker.next(s);
      if (cueAction.type === "stop") {
        safe(function () { audio.stopAll(); });
      } else if (cueAction.type === "play") {
        if (settings.sound) {
          safe(function () { audio.play(cueAction.cue, { enabled: true }); });
        } else {
          safe(function () { audio.stopAll(); });
        }
      }

      if (s.stage === "breath" && s.state === "running" && s.phase !== this.lastPhase) {
        this.lastPhase = s.phase;
        if (settings.haptics) {
          safe(function () {
            if (wx.vibrateShort) {
              wx.vibrateShort({ type: s.phase === "contract" ? "medium" : "light", fail: function () {} });
            }
          });
        }
      } else if (cueAction.type === "play" && cueAction.cue === "session_complete" && settings.haptics) {
        safe(function () {
          if (wx.vibrateShort) {
            wx.vibrateShort({ type: "light", fail: function () {} });
          }
        });
      }
    },

    setTabBarHidden: function (hidden) {
      function call(retried) {
        safe(function () {
          if (hidden) {
            if (!wx.hideTabBar) return;
            wx.hideTabBar({
              animation: false,
              fail: function () {
                if (!retried) setTimeout(function () { call(true); }, 120);
              }
            });
          } else if (wx.showTabBar) {
            wx.showTabBar({ animation: false, fail: function () {} });
          }
        });
      }
      call(false);
    },

    onTogglePause: function () {
      this.clearEndConfirm();
      if (this.metro) this.metro.togglePause();
    },

    pauseIfRunning: function () {
      this.clearEndConfirm();
      safe(function () { audio.stopAll(); });
      if (this.metro && this.metro._state === "running") {
        this.metro.pause();
        return true;
      }
      return false;
    },

    onTapEnd: function () {
      if (this.data.stage !== "breath") {
        this.clearEndConfirm();
        this.onEnd();
        return;
      }
      if (this.data.confirmingEnd) {
        this.clearEndConfirm();
        this.onEnd();
        return;
      }
      var self = this;
      this.clearEndConfirm();
      this.setData({ confirmingEnd: true });
      this.endConfirmTimer = setTimeout(function () {
        self.endConfirmTimer = null;
        if (self.data && self.data.confirmingEnd) {
          self.setData({ confirmingEnd: false });
        }
      }, 3000);
    },

    onEnd: function () {
      this.clearEndConfirm();
      safe(function () { audio.stopAll(); });
      if (this.metro) this.metro.endEarly();
    },

    onCloseTap: function () {
      this.clearEndConfirm();
      if (!this.metro) return;
      if (this.data.stage === "done") this.metro.close(true);
      else this.metro.endEarly();
    },

    onShare: function () {
      if (!appStore.isCloudRecordingEnabled()) {
        if (typeof wx !== "undefined" && wx.showToast) {
          wx.showToast({ title: "未开启云端记录，暂无法生成分享卡", icon: "none" });
        }
        return;
      }
      if (this.data.saveState === "saving") {
        if (typeof wx !== "undefined" && wx.showToast) {
          wx.showToast({ title: "正在保存到云端，请稍候再分享", icon: "none" });
        }
        return;
      }
      if (this.data.saveState !== "saved_cloud") {
        if (typeof wx !== "undefined" && wx.showToast) {
          wx.showToast({ title: "等待云端保存完成后可分享", icon: "none" });
        }
        return;
      }
      this.wantShare = "daily";
      if (this.metro) this.metro.close(true);
    },

    onOpenConsent: function () {
      this.wantOpenConsent = true;
      if (this.metro) this.metro.close(true);
    },

    onDoneOk: function () {
      if (this.metro) this.metro.close(true);
    },

    noop: function () {}
  }
});
