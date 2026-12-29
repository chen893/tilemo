// 小程序本地设备偏好与内置方案模块（P2）：
// 1. 彻底剥离旧 tgm:* 本地训练库、整天覆写与本地权威统计，严禁读取或迁移旧键、严禁双写；
// 2. 统一使用 tilemo:wx:v1 存储前缀，仅持久化本机设备偏好（theme / sound / haptics / dailyQuote）；
// 3. 内置方案严格对齐 v1 契约校验表（10 / 12 / 15 / 8，附带 planVersion: 1）。

var cloudEnv = require("../config/cloud-env");

var STORAGE_NAMESPACE = cloudEnv.STORAGE_NAMESPACE;
var K_DEVICE_PREFS = STORAGE_NAMESPACE + ":device_prefs";

var DEFAULT_PLANS = [
  {
    id: "plan_beginner",
    planVersion: 1,
    name: "入门",
    desc: "从最短的 3 秒开始，建立感觉。",
    contract: 3,
    relax: 3,
    reps: 10,
    sets: 1,
    totalReps: 10,
    builtin: true
  },
  {
    id: "plan_steady",
    planVersion: 1,
    name: "巩固",
    desc: "稍长一些，让肌肉记住收紧。",
    contract: 5,
    relax: 5,
    reps: 12,
    sets: 1,
    totalReps: 12,
    builtin: true
  },
  {
    id: "plan_advanced",
    planVersion: 1,
    name: "进阶",
    desc: "长收紧短放松，挑战耐力。",
    contract: 8,
    relax: 4,
    reps: 15,
    sets: 1,
    totalReps: 15,
    builtin: true
  },
  {
    id: "plan_quick",
    planVersion: 1,
    name: "快速一组",
    desc: "忙的时候，40 秒也好过不做。",
    contract: 3,
    relax: 2,
    reps: 8,
    sets: 1,
    totalReps: 8,
    builtin: true
  }
];

var DEFAULT_DEVICE_PREFS = {
  theme: "system",
  sound: true,
  haptics: true,
  dailyQuote: true
};

var DEFAULT_ACCOUNT_PREFS = {
  dailyGoalGroups: 3,
  defaultPlanId: "plan_beginner",
  version: 1,
  updatedAt: 0
};

var DEFAULT_SETTINGS = Object.assign({}, DEFAULT_ACCOUNT_PREFS, DEFAULT_DEVICE_PREFS);

function clonePlans() {
  var out = [];
  for (var i = 0; i < DEFAULT_PLANS.length; i++) {
    out.push(Object.assign({}, DEFAULT_PLANS[i]));
  }
  return out;
}

function pickDevicePrefs(input) {
  var src = input && typeof input === "object" ? input : {};
  var theme = src.theme === "light" || src.theme === "dark" || src.theme === "system"
    ? src.theme
    : DEFAULT_DEVICE_PREFS.theme;
  return {
    theme: theme,
    sound: typeof src.sound === "boolean" ? src.sound : DEFAULT_DEVICE_PREFS.sound,
    haptics: typeof src.haptics === "boolean" ? src.haptics : DEFAULT_DEVICE_PREFS.haptics,
    dailyQuote: typeof src.dailyQuote === "boolean" ? src.dailyQuote : DEFAULT_DEVICE_PREFS.dailyQuote
  };
}

function DeviceStore(adapter) {
  this.adapter = adapter || createWxAdapter();
}

DeviceStore.prototype.getPlans = function () {
  return clonePlans();
};

DeviceStore.prototype.getPlanById = function (planId) {
  for (var i = 0; i < DEFAULT_PLANS.length; i++) {
    if (DEFAULT_PLANS[i].id === planId) {
      return Object.assign({}, DEFAULT_PLANS[i]);
    }
  }
  return Object.assign({}, DEFAULT_PLANS[0]);
};

DeviceStore.prototype.getDevicePrefs = function () {
  var raw = this.adapter.getItem(K_DEVICE_PREFS);
  if (!raw) return Object.assign({}, DEFAULT_DEVICE_PREFS);
  try {
    var parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return pickDevicePrefs(parsed);
  } catch (e) {
    return Object.assign({}, DEFAULT_DEVICE_PREFS);
  }
};

DeviceStore.prototype.setDevicePrefs = function (patch) {
  var merged = pickDevicePrefs(Object.assign({}, this.getDevicePrefs(), patch || {}));
  this.adapter.setItem(K_DEVICE_PREFS, JSON.stringify(merged));
  return merged;
};

DeviceStore.prototype.clearDevicePrefs = function () {
  this.adapter.removeItem(K_DEVICE_PREFS);
};

// 清理当前命名空间（tilemo:wx:v1:*）下的所有本地键，不触碰无关键。
DeviceStore.prototype.clearNamespace = function () {
  var keys = this.adapter.getAllKeys(true);
  var prefix = STORAGE_NAMESPACE + ":";
  for (var i = 0; i < keys.length; i++) {
    if (typeof keys[i] === "string" && keys[i].indexOf(prefix) === 0) {
      this.adapter.removeItem(keys[i]);
    }
  }
};

function createWxAdapter() {
  var inFlight = {};
  var pendingOps = {};
  var syncSupersede = {};
  var keyGen = {};

  function nextGen(key) {
    keyGen[key] = (keyGen[key] || 0) + 1;
    return keyGen[key];
  }

  function settlePendingAsync(key, err) {
    if (pendingOps[key]) {
      var waiters = pendingOps[key].waiters;
      delete pendingOps[key];
      for (var i = 0; i < waiters.length; i++) {
        if (err) {
          waiters[i].reject(err);
        } else {
          waiters[i].resolve();
        }
      }
    }
  }

  function applySyncOpBestEffort(key, op) {
    try {
      if (op.type === "remove") {
        wx.removeStorageSync(key);
      } else {
        wx.setStorageSync(key, op.value);
      }
    } catch (e) {
      // 补偿写盘失败不抛出未捕获异常
    }
  }

  function runAsyncOp(key, op) {
    return new Promise(function (resolve, reject) {
      if (op.type === "remove") {
        if (typeof wx !== "undefined" && typeof wx.removeStorage === "function") {
          wx.removeStorage({
            key: key,
            success: function () {
              resolve();
            },
            fail: function (err) {
              reject(err || new Error("removeStorage failed"));
            }
          });
        } else {
          try {
            wx.removeStorageSync(key);
            resolve();
          } catch (e) {
            reject(e);
          }
        }
      } else {
        if (typeof wx !== "undefined" && typeof wx.setStorage === "function") {
          wx.setStorage({
            key: key,
            data: op.value,
            success: function () {
              resolve();
            },
            fail: function (err) {
              reject(err || new Error("setStorage failed"));
            }
          });
        } else {
          try {
            wx.setStorageSync(key, op.value);
            resolve();
          } catch (e) {
            reject(e);
          }
        }
      }
    });
  }

  function enqueueAsync(key, op) {
    var gen = nextGen(key);
    if (inFlight[key]) {
      var waiters = pendingOps[key] ? pendingOps[key].waiters : [];
      var coalescedPromise = new Promise(function (resolve, reject) {
        waiters.push({ resolve: resolve, reject: reject });
      });
      pendingOps[key] = { op: op, gen: gen, waiters: waiters };
      return coalescedPromise;
    }

    function drain(currentOp, currentGen, currentWaiters) {
      inFlight[key] = { gen: currentGen, op: currentOp };
      return runAsyncOp(key, currentOp).then(
        function () {
          var superseded = syncSupersede[key];
          var isStale = !!(superseded && currentGen < superseded.gen);
          var next = pendingOps[key];
          var hasNewerPending = !!(next && next.gen === keyGen[key]);

          if (isStale) {
            delete syncSupersede[key];
            if (!hasNewerPending) {
              applySyncOpBestEffort(key, superseded.op);
            }
          }

          var staleErr = isStale ? new Error("async storage op superseded by sync mutation") : null;
          for (var i = 0; i < currentWaiters.length; i++) {
            if (staleErr) {
              currentWaiters[i].reject(staleErr);
            } else {
              currentWaiters[i].resolve();
            }
          }

          if (hasNewerPending) {
            delete pendingOps[key];
            drain(next.op, next.gen, next.waiters).catch(function () {});
          } else {
            delete pendingOps[key];
            delete inFlight[key];
          }

          if (staleErr) {
            throw staleErr;
          }
        },
        function (err) {
          var superseded = syncSupersede[key];
          var isStale = !!(superseded && currentGen < superseded.gen);
          var next = pendingOps[key];
          var hasNewerPending = !!(next && next.gen === keyGen[key]);

          if (isStale) {
            delete syncSupersede[key];
          }

          for (var i = 0; i < currentWaiters.length; i++) {
            currentWaiters[i].reject(err);
          }

          if (hasNewerPending) {
            delete pendingOps[key];
            drain(next.op, next.gen, next.waiters).catch(function () {});
          } else {
            delete pendingOps[key];
            delete inFlight[key];
          }
          throw err;
        }
      );
    }

    return drain(op, gen, []);
  }

  return {
    getItem: function (key) {
      try {
        var v = wx.getStorageSync(key);
        return v === "" || v === null || v === undefined ? null : v;
      } catch (e) {
        return null;
      }
    },
    setItem: function (key, value) {
      try {
        wx.setStorageSync(key, value);
      } catch (e) {
        settlePendingAsync(key, e);
        throw e;
      }
      var gen = nextGen(key);
      if (inFlight[key]) {
        syncSupersede[key] = { gen: gen, op: { type: "set", value: value } };
      } else {
        delete syncSupersede[key];
      }
      settlePendingAsync(key, null);
    },
    removeItem: function (key) {
      try {
        wx.removeStorageSync(key);
      } catch (e) {
        settlePendingAsync(key, e);
        throw e;
      }
      var gen = nextGen(key);
      if (inFlight[key]) {
        syncSupersede[key] = { gen: gen, op: { type: "remove" } };
      } else {
        delete syncSupersede[key];
      }
      settlePendingAsync(key, null);
    },
    setItemAsync: function (key, value) {
      return enqueueAsync(key, { type: "set", value: value });
    },
    removeItemAsync: function (key) {
      return enqueueAsync(key, { type: "remove" });
    },
    getAllKeys: function (strict) {
      try {
        var keys = wx.getStorageInfoSync().keys;
        if (!Array.isArray(keys)) throw new Error("无法读取本地存储键");
        var seen = {};
        var merged = [];
        for (var i = 0; i < keys.length; i++) {
          if (!seen[keys[i]]) {
            seen[keys[i]] = true;
            merged.push(keys[i]);
          }
        }
        var activeMaps = [inFlight, pendingOps];
        for (var m = 0; m < activeMaps.length; m++) {
          var map = activeMaps[m];
          for (var k in map) {
            if (Object.prototype.hasOwnProperty.call(map, k) && !seen[k]) {
              seen[k] = true;
              merged.push(k);
            }
          }
        }
        return merged;
      } catch (e) {
        if (strict) throw e;
        return [];
      }
    }
  };
}

module.exports = {
  STORAGE_NAMESPACE: STORAGE_NAMESPACE,
  K_DEVICE_PREFS: K_DEVICE_PREFS,
  DEFAULT_PLANS: DEFAULT_PLANS,
  DEFAULT_DEVICE_PREFS: DEFAULT_DEVICE_PREFS,
  DEFAULT_ACCOUNT_PREFS: DEFAULT_ACCOUNT_PREFS,
  DEFAULT_SETTINGS: DEFAULT_SETTINGS,
  DeviceStore: DeviceStore,
  pickDevicePrefs: pickDevicePrefs,
  createWxAdapter: createWxAdapter
};
