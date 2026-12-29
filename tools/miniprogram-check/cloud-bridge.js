"use strict";

/**
 * 共享合成云桥接层（零外部依赖，直连内存版 tilemoApi 与 tilemoCleanup）。
 *
 * 能力清单：
 * - 统一 wx 运行时与 wx.cloud.callFunction 模拟，直连 cloud/functions/tilemoApi 内存适配器；
 * - 多设备独立上下文（独立 storage / files / UI 记录 / 模块缓存），支持 device.use() 与 device.restart()；
 * - A/B 双账号隔离与同设备切换账号；
 * - 故障注入：断网（offline）、超时（timeout）、函数不可用（unavailable）、权限被拒（forbidden）、
 *   自定义拦截器（setCallInterceptor）、存储已满（setStorageFull）、迟到回包乱序投递（holdNextResponse）；
 * - envVersion / EnvId 通道不匹配拦截验证；
 * - DB 快照与恢复（供 T13 备份恢复与删除清单重放演练使用）。
 */

const path = require("path");

const MINIPROGRAM_ROOT = path.resolve(__dirname, "../../apps/miniprogram");
const CLOUD_API_ROOT = path.resolve(__dirname, "../../cloud/functions/tilemoApi");
const CLOUD_CLEANUP_ROOT = path.resolve(__dirname, "../../cloud/functions/tilemoCleanup");

const { MemoryDb } = require(path.join(CLOUD_API_ROOT, "src/repository/memory-db"));
const { createHandler } = require(path.join(CLOUD_API_ROOT, "src/handler"));
const { createLogger } = require(path.join(CLOUD_API_ROOT, "src/logger"));
const { createCleanupRunner } = require(path.join(CLOUD_CLEANUP_ROOT, "src/cleanup"));

const DEFAULT_APP_ID = "wx_syn_bridge_appid_001";
const OTHER_APP_ID = "wx_syn_untrusted_appid_999";
const DEFAULT_HMAC_SECRET = "syn_local_bridge_only_hmac_secret_32bytes";
const DEFAULT_DEV_ENV_ID = "tilemo-syn-dev-env-001";
const DEFAULT_PROD_ENV_ID = "tilemo-syn-prod-env-001";

function createDefaultEnvConfig(overrides) {
  const opts = overrides || {};
  const appId = opts.appId || DEFAULT_APP_ID;
  const devEnvId = opts.devEnvId || DEFAULT_DEV_ENV_ID;
  const prodEnvId = opts.prodEnvId || DEFAULT_PROD_ENV_ID;
  return {
    functionName: opts.functionName || "tilemoApi",
    consentVersion: opts.consentVersion || "2026-12-v1",
    channels: {
      develop: {
        envTier: "dev",
        envId: devEnvId,
        allowedAppIds: [appId]
      },
      trial: {
        envTier: "dev",
        envId: devEnvId,
        allowedAppIds: [appId]
      },
      release: {
        envTier: "prod",
        envId: prodEnvId,
        allowedAppIds: [appId]
      }
    },
    prodEnvIds: [prodEnvId]
  };
}

function makeCanvasCtx() {
  const calls = [];
  const noop = (name) => (...args) => calls.push([name, ...args]);
  return new Proxy(
    {
      __calls: calls,
      measureText: (t) => ({ width: String(t).length * 30 }),
      createRadialGradient: () => ({ addColorStop: () => {} })
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return noop(prop);
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      }
    }
  );
}

function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function normalizeBridgeResponse(action, apiResult) {
  if (!apiResult || typeof apiResult !== "object") return apiResult;
  const res = deepClone(apiResult);
  if (
    !res.ok &&
    res.error &&
    res.error.code === "VERSION_CONFLICT" &&
    res.error.details &&
    res.error.details.currentPreferences &&
    !res.error.details.preferences
  ) {
    res.error.details.preferences = deepClone(res.error.details.currentPreferences);
  }
  if (action === "data.export" && res.ok && res.data && typeof res.data === "object") {
    if (Array.isArray(res.data.items) && !Array.isArray(res.data.sessions)) {
      res.data.sessions = deepClone(res.data.items);
    }
    if (Array.isArray(res.data.dailyGoals) && !Array.isArray(res.data.dailyStats)) {
      res.data.dailyStats = deepClone(res.data.dailyGoals);
    }
  }
  return res;
}

function snapshotMiniprogramRequireCache() {
  const snap = new Map();
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(MINIPROGRAM_ROOT)) {
      snap.set(key, require.cache[key]);
    }
  }
  return snap;
}

function clearMiniprogramRequireCache() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(MINIPROGRAM_ROOT)) {
      delete require.cache[key];
    }
  }
}

function restoreMiniprogramRequireCache(snap) {
  clearMiniprogramRequireCache();
  if (!snap) return;
  for (const [key, mod] of snap.entries()) {
    require.cache[key] = mod;
  }
}

function createCloudBridge(options) {
  const opts = options || {};
  const db = new MemoryDb();
  let currentNowMs = typeof opts.initialNowMs === "number" ? opts.initialNowMs : Date.now();
  const logs = [];
  const callHistory = [];

  const config = Object.assign(
    {
      allowedAppIds: [DEFAULT_APP_ID],
      consentVersion: "2026-12-v1",
      defaultPageLimit: 30,
      maxPageLimit: 100,
      maxFutureSkewMs: 300000,
      txMaxRetries: 4,
      deletionReceiptTtlMs: 604800000,
      tokenHmacSecret: DEFAULT_HMAC_SECRET,
      writesDisabled: false,
      readsAndExportDisabled: false
    },
    opts.config || {}
  );

  const logger = createLogger((entry) => logs.push(entry));
  const nowFn = () => currentNowMs;

  const callApi = createHandler({ db, config, logger, nowFn });
  const runCleanup = createCleanupRunner({
    db,
    batchSize: opts.cleanupBatchSize || 2,
    nowFn
  });

  let activeDevice = null;

  function snapshotDb() {
    const collections = {};
    for (const [colName, colMap] of db.collections.entries()) {
      collections[colName] = Array.from(colMap.entries()).map(([id, doc]) => [id, deepClone(doc)]);
    }
    const versions = Array.from(db.docVersions.entries());
    return { collections, versions };
  }

  function restoreDb(snapshot) {
    db.collections.clear();
    db.docVersions.clear();
    for (const [colName, entries] of Object.entries(snapshot.collections || {})) {
      const colMap = new Map();
      for (const [id, doc] of entries) {
        colMap.set(id, deepClone(doc));
      }
      db.collections.set(colName, colMap);
    }
    for (const [k, v] of snapshot.versions || []) {
      db.docVersions.set(k, v);
    }
  }

  function makeDeviceStorageAdapter(wxObj) {
    return {
      getItem: (key) => {
        const raw = wxObj.getStorageSync(key);
        return raw === "" || raw === null || raw === undefined ? null : raw;
      },
      setItem: (key, value) => {
        wxObj.setStorageSync(key, value);
      },
      removeItem: (key) => {
        wxObj.removeStorageSync(key);
      },
      keys: () => {
        const info = wxObj.getStorageInfoSync();
        return info && Array.isArray(info.keys) ? info.keys : [];
      }
    };
  }

  function createDevice(deviceName, deviceOpts) {
    const dOpts = deviceOpts || {};
    const storage = new Map();
    const files = new Map();
    const clipboard = [];
    const toasts = [];
    const modals = [];
    const actionSheets = [];
    const tabCalls = [];
    const log = [];
    const cloudCalls = [];
    const cloudInitCalls = [];
    const heldResponses = [];

    let openId = dOpts.openId || "openid_syn_A";
    let source = dOpts.source || "wx_client";
    let accountInfo = dOpts.accountInfo || {
      miniProgram: {
        appId: dOpts.appId || DEFAULT_APP_ID,
        envVersion: dOpts.envVersion || "develop"
      }
    };
    let envConfig = dOpts.envConfig ? deepClone(dOpts.envConfig) : createDefaultEnvConfig({
      appId: (accountInfo.miniProgram && accountInfo.miniProgram.appId) || DEFAULT_APP_ID
    });
    let storageFull = false;
    let networkMode = "online"; // online | offline | timeout | unavailable | forbidden
    let callInterceptor = null;
    let nextModalResult = { confirm: true, cancel: false };
    let nextActionSheetResult = { tapIndex: 0 };
    let shareFileHandler = null;
    let pageCfg = null;
    let compCfg = null;
    let appCfg = null;
    let moduleCacheSnap = null;
    let initializedEnvId = "";

    const device = {
      name: deviceName || "device_1",
      storage,
      files,
      clipboard,
      toasts,
      modals,
      actionSheets,
      tabCalls,
      log,
      cloudCalls,
      cloudInitCalls
    };

    function createHoldEntry(predicate) {
      let resolveHold;
      let rejectHold;
      let resolveReady;
      const readyPromise = new Promise((r) => {
        resolveReady = r;
      });
      const gatePromise = new Promise((resolve, reject) => {
        resolveHold = resolve;
        rejectHold = reject;
      });
      const entry = {
        predicate: typeof predicate === "function" ? predicate : () => true,
        matched: false,
        request: null,
        response: null,
        gatePromise,
        waitUntilHeld: () => readyPromise,
        release: (overrideResponse) => {
          resolveHold(overrideResponse !== undefined ? overrideResponse : entry.response);
        },
        reject: (err) => {
          rejectHold(err || new Error("mock held response rejected"));
        },
        _markReady: (req, res) => {
          entry.matched = true;
          entry.request = req;
          entry.response = res;
          resolveReady({ req, res });
        }
      };
      heldResponses.push(entry);
      return entry;
    }

    async function dispatchCloudCall(req) {
      const envelope = deepClone(req.data || {});
      const capturedOpenId = openId;
      const capturedAppId = (accountInfo.miniProgram && accountInfo.miniProgram.appId) || "";
      const capturedSource = source;
      const record = {
        device: device.name,
        openId: capturedOpenId,
        appId: capturedAppId,
        envVersion: (accountInfo.miniProgram && accountInfo.miniProgram.envVersion) || "",
        name: req.name,
        envelope
      };
      cloudCalls.push(record);
      callHistory.push(record);

      if (callInterceptor) {
        const intercepted = await callInterceptor(record, async () =>
          normalizeBridgeResponse(
            envelope.action,
            await callApi(envelope, {
              APPID: capturedAppId,
              OPENID: capturedOpenId,
              SOURCE: capturedSource
            })
          )
        );
        if (intercepted !== undefined) {
          return { result: intercepted };
        }
      }

      if (networkMode === "offline") {
        const err = new Error("cloud.callFunction:fail network offline");
        err.errMsg = "cloud.callFunction:fail network offline";
        throw err;
      }
      if (networkMode === "timeout") {
        const err = new Error("cloud.callFunction:fail ETIMEDOUT request timeout");
        err.errMsg = "cloud.callFunction:fail ETIMEDOUT request timeout";
        throw err;
      }
      if (networkMode === "unavailable") {
        return {
          result: {
            ok: false,
            requestId: envelope.requestId,
            error: {
              code: "TEMPORARY",
              message: "云函数暂时不可用，请稍后重试",
              retryAfterMs: 2000
            }
          }
        };
      }
      if (networkMode === "forbidden") {
        return {
          result: {
            ok: false,
            requestId: envelope.requestId,
            error: {
              code: "FORBIDDEN",
              message: "当前请求权限被拒绝"
            }
          }
        };
      }

      const rawApiResult = await callApi(envelope, {
        APPID: capturedAppId,
        OPENID: capturedOpenId,
        SOURCE: capturedSource
      });
      const apiResult = normalizeBridgeResponse(envelope.action, rawApiResult);

      const holdIdx = heldResponses.findIndex((h) => !h.matched && h.predicate(record, apiResult));
      if (holdIdx !== -1) {
        const hold = heldResponses.splice(holdIdx, 1)[0];
        hold._markReady(record, apiResult);
        const delivered = await hold.gatePromise;
        return { result: delivered };
      }

      return { result: apiResult };
    }

    const wxMock = {
      getAccountInfoSync: () => deepClone(accountInfo),
      getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ""),
      setStorageSync: (k, v) => {
        if (storageFull) {
          const err = new Error("setStorageSync:fail exceed storage item max length");
          err.errMsg = "setStorageSync:fail exceed storage item max length";
          throw err;
        }
        storage.set(k, v);
      },
      removeStorageSync: (k) => storage.delete(k),
      getStorageInfoSync: () => ({ keys: Array.from(storage.keys()) }),
      setNavigationBarColor: () => {},
      setBackgroundColor: () => {},
      setTabBarStyle: () => {},
      hideTabBar: () => tabCalls.push("hide"),
      showTabBar: () => tabCalls.push("show"),
      nextTick: (cb) => setTimeout(cb, 0),
      getSystemInfoSync: () => ({ theme: "light", pixelRatio: 2 }),
      getWindowInfo: () => ({ pixelRatio: 2 }),
      getAppBaseInfo: () => ({ theme: "light" }),
      onThemeChange: () => {},
      vibrateShort: () => {},
      showToast: (o) => {
        toasts.push(o && o.title);
        log.push(["toast", o && o.title]);
      },
      showModal: (o) => {
        modals.push(o);
        const res = typeof nextModalResult === "function" ? nextModalResult(o) : nextModalResult;
        if (o && o.success) o.success(res);
      },
      showActionSheet: (o) => {
        actionSheets.push(o);
        const res =
          typeof nextActionSheetResult === "function" ? nextActionSheetResult(o) : nextActionSheetResult;
        if (o && o.success) o.success(res);
      },
      setClipboardData: (o) => {
        clipboard.push(o && o.data);
        if (o && o.success) o.success({});
      },
      switchTab: () => {},
      createInnerAudioContext: () => ({
        src: "",
        volume: 1,
        play() {},
        stop() {},
        destroy() {},
        onError() {}
      }),
      setInnerAudioOption: () => {},
      canvasToTempFilePath: (o) => o && o.success && o.success({ tempFilePath: "/tmp/card.png" }),
      saveImageToPhotosAlbum: (o) => o && o.success && o.success({}),
      getSetting: (o) => o && o.success && o.success({ authSetting: {} }),
      env: { USER_DATA_PATH: "/tmp/" + device.name },
      getFileSystemManager: () => ({
        writeFileSync: (filePath, data) => files.set(filePath, data),
        readdirSync: () => Array.from(files.keys(), (p) => path.basename(p)),
        unlinkSync: (filePath) => files.delete(filePath)
      }),
      shareFileMessage: (o) => {
        if (shareFileHandler) return shareFileHandler(o);
        if (o && o.success) o.success({ errMsg: "shareFileMessage:ok" });
        if (o && o.complete) o.complete({ errMsg: "shareFileMessage:ok" });
      },
      cloud: {
        init: (cfg) => {
          cloudInitCalls.push(deepClone(cfg));
        },
        callFunction: (req) => {
          const p = dispatchCloudCall(req);
          if (req && (typeof req.success === "function" || typeof req.fail === "function")) {
            p.then(
              (res) => {
                if (typeof req.success === "function") req.success(res);
                if (typeof req.complete === "function") req.complete(res);
              },
              (err) => {
                if (typeof req.fail === "function") req.fail(err);
                if (typeof req.complete === "function") req.complete(err);
              }
            );
            return;
          }
          return p;
        }
      }
    };

    function bindDeviceModules() {
      const cloudEnv = require(path.join(MINIPROGRAM_ROOT, "config/cloud-env.js"));
      const cloudService = require(path.join(MINIPROGRAM_ROOT, "services/cloud.js"));
      const appStore = require(path.join(MINIPROGRAM_ROOT, "utils/app-store.js"));
      const core = require(path.join(MINIPROGRAM_ROOT, "lib/core.js"));
      const backup = require(path.join(MINIPROGRAM_ROOT, "lib/backup.js"));
      const share = require(path.join(MINIPROGRAM_ROOT, "lib/share.js"));

      cloudEnv.setRuntimeEnvConfig(envConfig);

      // 将本设备 cloudService 绑定到本设备 wx.cloud.callFunction，避免多设备并发 Promise.all 时串用 global.wx
      cloudService.setTransport((callParams) => {
        if (!wxMock.cloud || typeof wxMock.cloud.callFunction !== "function") {
          return Promise.resolve({
            ok: false,
            requestId: callParams.envelope.requestId,
            error: {
              code: "TEMPORARY",
              message: "当前基础库暂不支持云开发调用，请稍后重试。"
            }
          });
        }
        if (initializedEnvId !== callParams.envId) {
          if (typeof wxMock.cloud.init === "function") {
            wxMock.cloud.init({ env: callParams.envId, traceUser: false });
          }
          initializedEnvId = callParams.envId;
        }
        return wxMock.cloud
          .callFunction({
            name: callParams.functionName,
            data: callParams.envelope
          })
          .then(
            (res) => (res && res.result ? res.result : res),
            (err) => ({
              ok: false,
              requestId: callParams.envelope.requestId,
              error: cloudService.normalizeError(err)
            })
          );
      });

      // 将本设备 AppStoreContainer 与 OutboxManager 绑定到本设备存储适配器
      const container = appStore.getContainer();
      const devAdapter = makeDeviceStorageAdapter(wxMock);
      container.adapter = devAdapter;
      container.deviceStore.storage = devAdapter;
      container.outbox.storage = devAdapter;

      device.cloudEnv = cloudEnv;
      device.cloudService = cloudService;
      device.appStore = appStore;
      device.core = core;
      device.backup = backup;
      device.share = share;
    }

    function use() {
      if (activeDevice && activeDevice !== device) {
        activeDevice._saveCache();
      }
      activeDevice = device;
      global.wx = wxMock;
      global.getApp = () => ({ globalData: {} });
      global.Page = (cfg) => {
        pageCfg = cfg;
      };
      global.Component = (cfg) => {
        compCfg = cfg;
      };
      global.App = (cfg) => {
        appCfg = cfg;
        global.__app = cfg;
      };

      if (moduleCacheSnap) {
        restoreMiniprogramRequireCache(moduleCacheSnap);
      } else {
        clearMiniprogramRequireCache();
        bindDeviceModules();
        moduleCacheSnap = snapshotMiniprogramRequireCache();
      }
      return device;
    }

    function restart() {
      if (activeDevice === device) {
        clearMiniprogramRequireCache();
      }
      moduleCacheSnap = null;
      initializedEnvId = "";
      return use();
    }

    function makePage(relPath, components) {
      use();
      pageCfg = null;
      const fullPath = path.join(MINIPROGRAM_ROOT, relPath);
      delete require.cache[require.resolve(fullPath)];
      require(fullPath);
      const cfg = pageCfg;
      const inst = Object.assign({}, cfg);
      inst.data = deepClone(cfg.data || {});
      inst.setData = function (patch, cb) {
        Object.assign(this.data, patch);
        if (cb) cb();
      };
      const comps = components || {};
      inst.selectComponent = (id) => {
        if (typeof comps === "function") return comps(id);
        return comps[id] || null;
      };
      moduleCacheSnap = snapshotMiniprogramRequireCache();
      return inst;
    }

    function makeComponent(relPath, compOptions) {
      use();
      compCfg = null;
      const fullPath = path.join(MINIPROGRAM_ROOT, relPath);
      delete require.cache[require.resolve(fullPath)];
      require(fullPath);
      const cfg = compCfg;
      const inst = Object.assign({}, cfg.methods);
      inst.data = deepClone(cfg.data || {});
      inst.events = [];
      inst.setData = function (patch, cb) {
        Object.assign(this.data, patch);
        if (cb) cb();
      };
      inst.triggerEvent = (name, detail) => {
        inst.events.push({ name, detail });
        log.push(["event", name, detail]);
      };
      const skipCanvasExec = compOptions && compOptions.skipCanvasExec;
      inst.createSelectorQuery = () => ({
        select: () => ({
          fields: () => ({
            exec: (cb) => {
              if (skipCanvasExec) return;
              const ctx = makeCanvasCtx();
              cb([{ node: { width: 0, height: 0, getContext: () => ctx } }]);
            }
          })
        })
      });
      if (cfg.lifetimes && cfg.lifetimes.attached) {
        cfg.lifetimes.attached.call(inst);
      }
      moduleCacheSnap = snapshotMiniprogramRequireCache();
      return inst;
    }

    function loadApp() {
      use();
      appCfg = null;
      const fullPath = path.join(MINIPROGRAM_ROOT, "app.js");
      delete require.cache[require.resolve(fullPath)];
      require(fullPath);
      moduleCacheSnap = snapshotMiniprogramRequireCache();
      return appCfg;
    }

    Object.assign(device, {
      wx: wxMock,
      use,
      restart,
      makePage,
      makeComponent,
      loadApp,
      _saveCache: () => {
        moduleCacheSnap = snapshotMiniprogramRequireCache();
      },
      setOpenId: (nextOpenId) => {
        openId = nextOpenId;
      },
      getOpenId: () => openId,
      setSource: (nextSource) => {
        source = nextSource;
      },
      setAccountInfo: (nextInfo) => {
        accountInfo = deepClone(nextInfo);
      },
      setEnvConfig: (nextCfg) => {
        envConfig = deepClone(nextCfg);
        if (device.cloudEnv) {
          device.cloudEnv.setRuntimeEnvConfig(envConfig);
        }
      },
      setStorageFull: (flag) => {
        storageFull = !!flag;
      },
      setNetworkMode: (mode) => {
        networkMode = mode || "online";
      },
      setCallInterceptor: (fn) => {
        callInterceptor = typeof fn === "function" ? fn : null;
      },
      holdNextResponse: (predicate) => createHoldEntry(predicate),
      setNextModalResult: (res) => {
        nextModalResult = res;
      },
      setNextActionSheetResult: (res) => {
        nextActionSheetResult = res;
      },
      setShareFileHandler: (fn) => {
        shareFileHandler = typeof fn === "function" ? fn : null;
      },
      getStorageKeys: () => Array.from(storage.keys()),
      clearCallLogs: () => {
        cloudCalls.length = 0;
        cloudInitCalls.length = 0;
      }
    });

    if (dOpts.autoUse !== false) {
      use();
    }
    return device;
  }

  return {
    MINIPROGRAM_ROOT,
    DEFAULT_APP_ID,
    OTHER_APP_ID,
    DEFAULT_DEV_ENV_ID,
    DEFAULT_PROD_ENV_ID,
    db,
    config,
    logs,
    callHistory,
    callApi,
    runCleanup,
    createDevice,
    createDefaultEnvConfig,
    makeCanvasCtx,
    snapshotDb,
    restoreDb,
    getNow: () => currentNowMs,
    setNow: (ms) => {
      currentNowMs = ms;
    },
    advanceNow: (deltaMs) => {
      currentNowMs += deltaMs;
    }
  };
}

module.exports = {
  MINIPROGRAM_ROOT,
  DEFAULT_APP_ID,
  OTHER_APP_ID,
  DEFAULT_DEV_ENV_ID,
  DEFAULT_PROD_ENV_ID,
  createDefaultEnvConfig,
  makeCanvasCtx,
  createCloudBridge
};
