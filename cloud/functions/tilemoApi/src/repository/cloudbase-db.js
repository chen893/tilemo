"use strict";

/**
 * 微信云开发（CloudBase 传统文档型数据库）事务仓储适配器。
 * 仅在真实微信云函数运行时使用 wx-server-sdk 实例化；本地测试通过 MemoryDb 替身替换。
 */
class CloudBaseDb {
  constructor(db) {
    this.db = db;
    this._ = db.command;
  }

  _buildWhere(filter) {
    if (!filter) return {};
    const out = {};
    let orCond = null;
    for (const [key, cond] of Object.entries(filter)) {
      if (key === "$or") {
        if (Array.isArray(cond) && cond.length > 0) {
          orCond = this._.or(cond.map((sub) => this._buildWhere(sub)));
        }
        continue;
      }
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
    if (orCond) {
      return Object.keys(out).length > 0 ? this._.and([out, orCond]) : orCond;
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
    return Object.assign({ _id: id }, payload);
  }

  async deleteDoc(collection, id) {
    try {
      await this.db.collection(collection).doc(id).remove();
      return true;
    } catch (err) {
      if (err && /not exist|does not exist|cannot find/i.test(String(err.message || err.errMsg || ""))) {
        return false;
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
        await transaction.collection(collection).doc(id).remove();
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

module.exports = {
  CloudBaseDb
};
