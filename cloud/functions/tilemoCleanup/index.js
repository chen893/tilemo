"use strict";

/**
 * 微信云开发受限清理云函数入口（tilemoCleanup）。
 * 严禁小程序客户端直接调用，仅允许定时触发器或受限内部运维调用。
 */

const {
  createCleanupRunner,
  rebuildDailyStats,
  replayDeletionManifest
} = require("./src/cleanup");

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
        if ("$in" in cond) parts.push(this._.in(cond.$in));
        if ("$lte" in cond) parts.push(this._.lte(cond.$lte));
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
      await this.db.collection(collection).doc(id).remove();
    } catch (err) {
      if (err && /not exist|does not exist|cannot find/i.test(String(err.message || err.errMsg || ""))) {
        return;
      }
      throw err;
    }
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

exports.main = async (event) => {
  const cloud = getCloudSdk();
  const wxContext = cloud.getWXContext();
  const isTimer = Boolean(event && (event.Type === "Timer" || event.TriggerName));
  const triggerContext = {
    OPENID: wxContext && wxContext.OPENID,
    SOURCE: wxContext && wxContext.SOURCE,
    triggerSource: isTimer ? "timer" : ""
  };
  const db = new CloudBaseCleanupDb(cloud.database());
  const runner = createCleanupRunner({ db });
  return runner(event, triggerContext);
};

exports.createCleanupRunner = createCleanupRunner;
exports.rebuildDailyStats = rebuildDailyStats;
exports.replayDeletionManifest = replayDeletionManifest;
