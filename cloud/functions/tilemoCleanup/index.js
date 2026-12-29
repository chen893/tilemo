"use strict";

/**
 * 微信云开发受限清理云函数入口（tilemoCleanup）。
 * 严禁小程序客户端直接调用，仅允许定时触发器或受限内部运维调用。
 */

const crypto = require("node:crypto");
const {
  TRUSTED_TIMER_SOURCES,
  TRUSTED_ADMIN_SOURCES,
  createCleanupRunner,
  rebuildDailyStats,
  replayDeletionManifest
} = require("./src/cleanup");

const ADMIN_SECRET_ENV_VAR = "TILEMO_CLEANUP_ADMIN_SECRET";
const MIN_ADMIN_SECRET_LENGTH = 32;

class CloudBaseCleanupDb {
  constructor(db) {
    this.db = db;
    this._ = db.command;
  }

  _buildWhere(filter) {
    if (!filter) return {};
    const out = {};
    for (const [key, cond] of Object.entries(filter)) {
      if (cond !== null && typeof cond === "object" && !Array.isArray(cond)) {
        const parts = [];
        if ("$gte" in cond) parts.push(this._.gte(cond.$gte));
        if ("$gt" in cond) parts.push(this._.gt(cond.$gt));
        if ("$lte" in cond) parts.push(this._.lte(cond.$lte));
        if ("$lt" in cond) parts.push(this._.lt(cond.$lt));
        if ("$in" in cond) parts.push(this._.in(cond.$in));
        out[key] = parts.length === 1 ? parts[0] : this._.and(parts);
      } else {
        out[key] = cond;
      }
    }
    return out;
  }

  async getDoc(collection, id) {
    try {
      const res = await this.db.collection(collection).doc(id).get();
      return res && res.data ? res.data : null;
    } catch (err) {
      if (err && /not exist|does not exist|cannot find/i.test(String(err.message || err.errMsg || ""))) {
        return null;
      }
      throw err;
    }
  }

  async setDoc(collection, id, data) {
    const payload = Object.assign({}, data);
    delete payload._id;
    await this.db.collection(collection).doc(id).set({ data: payload });
  }

  async deleteDoc(collection, id) {
    try {
      const res = await this.db.collection(collection).doc(id).remove();
      if (res && res.stats && typeof res.stats.removed === "number") {
        return res.stats.removed > 0;
      }
      return true;
    } catch (err) {
      if (err && /not exist|does not exist|cannot find/i.test(String(err.message || err.errMsg || ""))) {
        return false;
      }
      throw err;
    }
  }

  async deleteByFilter(collection, where, limit) {
    if (limit !== undefined && limit <= 0) {
      return 0;
    }
    let q = this.db.collection(collection).where(this._buildWhere(where));
    if (limit) {
      q = q.limit(limit);
    }
    const res = await q.remove();
    return res && res.stats && typeof res.stats.removed === "number" ? res.stats.removed : 0;
  }

  async query(collection, options) {
    const opts = options || {};
    let q = this.db.collection(collection).where(this._buildWhere(opts.where));
    for (const [field, dir] of opts.orderBy || []) {
      q = q.orderBy(field, dir === "desc" ? "desc" : "asc");
    }
    if (opts.skip) q = q.skip(opts.skip);
    if (opts.limit) q = q.limit(opts.limit);
    const res = await q.get();
    return (res && res.data) || [];
  }

  async runTransaction(fn) {
    const transaction = await this.db.startTransaction();
    const tx = {
      getDoc: async (collection, id) => {
        try {
          const res = await transaction.collection(collection).doc(id).get();
          return res && res.data ? res.data : null;
        } catch (err) {
          if (err && /not exist|does not exist|cannot find/i.test(String(err.message || err.errMsg || ""))) {
            return null;
          }
          throw err;
        }
      },
      setDoc: async (collection, id, data) => {
        const payload = Object.assign({}, data);
        delete payload._id;
        await transaction.collection(collection).doc(id).set({ data: payload });
        return Object.assign({ _id: id }, payload);
      },
      deleteDoc: async (collection, id) => {
        try {
          await transaction.collection(collection).doc(id).remove();
        } catch (err) {
          if (err && /not exist|does not exist|cannot find/i.test(String(err.message || err.errMsg || ""))) {
            return;
          }
          throw err;
        }
      }
    };

    try {
      const result = await fn(tx);
      await transaction.commit();
      return result;
    } catch (err) {
      try {
        await transaction.rollback();
      } catch (_rollbackErr) {
        // 回滚异常不掩盖原始错误
      }
      throw err;
    }
  }
}

let cachedCloud = null;

function getCloudSdk() {
  if (!cachedCloud) {
    const cloud = require("wx-server-sdk");
    cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
    cachedCloud = cloud;
  }
  return cachedCloud;
}

function verifyAdminSecret(providedSecret, expectedSecret) {
  if (typeof providedSecret !== "string" || typeof expectedSecret !== "string") {
    return false;
  }
  if (expectedSecret.length < MIN_ADMIN_SECRET_LENGTH || providedSecret.length === 0) {
    return false;
  }
  const expectedDigest = crypto.createHash("sha256").update(expectedSecret, "utf8").digest();
  const providedDigest = crypto.createHash("sha256").update(providedSecret, "utf8").digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function resolveTriggerContext(event, wxContext, env) {
  const runtimeEnv = env || process.env || {};
  const openId =
    wxContext && typeof wxContext.OPENID === "string"
      ? wxContext.OPENID.trim()
      : wxContext && wxContext.OPENID
        ? String(wxContext.OPENID)
        : "";
  const fromOpenId =
    wxContext && typeof wxContext.FROM_OPENID === "string"
      ? wxContext.FROM_OPENID.trim()
      : wxContext && wxContext.FROM_OPENID
        ? String(wxContext.FROM_OPENID)
        : "";
  const platformSource = wxContext && typeof wxContext.SOURCE === "string" ? wxContext.SOURCE.trim() : "";
  const platformSourceLower = platformSource.toLowerCase();

  // 严禁客户端身份、公网 HTTP（wx_http*）或客户端来源（wx_client）提升为内部触发角色
  if (
    openId ||
    fromOpenId ||
    platformSourceLower.startsWith("wx_http") ||
    platformSourceLower === "wx_client"
  ) {
    return {
      OPENID: openId || fromOpenId,
      SOURCE: platformSource,
      triggerSource: ""
    };
  }

  // 定时触发器：仅信任平台背书的 wxContext.SOURCE，绝不读取 untrusted event.Type / event.TriggerName
  if (TRUSTED_TIMER_SOURCES.has(platformSource)) {
    return {
      OPENID: "",
      SOURCE: platformSource,
      triggerSource: "timer"
    };
  }

  // 未知的非空平台来源一律拒绝，即使携带有效 adminSecret 也不得提升为 internal_admin
  if (platformSource && !TRUSTED_ADMIN_SOURCES.has(platformSource)) {
    return {
      OPENID: "",
      SOURCE: platformSource,
      triggerSource: ""
    };
  }

  // 手动内部运维操作：仅允许空 SOURCE 或显式白名单内部来源，且必须通过环境变量配置的服务端管理员密钥校验
  const providedSecret = event && typeof event.adminSecret === "string" ? event.adminSecret : "";
  const expectedSecret = runtimeEnv[ADMIN_SECRET_ENV_VAR];
  if (providedSecret && verifyAdminSecret(providedSecret, expectedSecret)) {
    return {
      OPENID: "",
      SOURCE: platformSource,
      triggerSource: "internal_admin"
    };
  }

  // 密钥未通过校验时 fail closed，不得透传 internal_admin 来源绕过鉴权
  return {
    OPENID: "",
    SOURCE: TRUSTED_ADMIN_SOURCES.has(platformSource) ? "" : platformSource,
    triggerSource: ""
  };
}

exports.main = async (event) => {
  const cloud = getCloudSdk();
  const wxContext = cloud.getWXContext();
  const triggerContext = resolveTriggerContext(event, wxContext);
  const db = new CloudBaseCleanupDb(cloud.database());
  const runner = createCleanupRunner({ db });
  return runner(event, triggerContext);
};

exports.CloudBaseCleanupDb = CloudBaseCleanupDb;
exports.createCleanupRunner = createCleanupRunner;
exports.rebuildDailyStats = rebuildDailyStats;
exports.replayDeletionManifest = replayDeletionManifest;
exports.resolveTriggerContext = resolveTriggerContext;
exports.verifyAdminSecret = verifyAdminSecret;
