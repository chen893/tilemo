"use strict";

const { TxConflictError } = require("../errors");

function deepClone(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

function matchesFilter(doc, filter) {
  if (!filter) return true;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") {
      if (!Array.isArray(cond) || !cond.some((subFilter) => matchesFilter(doc, subFilter))) {
        return false;
      }
      continue;
    }
    const val = doc[key];
    if (cond !== null && typeof cond === "object" && !Array.isArray(cond)) {
      if ("$gte" in cond && !(val >= cond.$gte)) return false;
      if ("$gt" in cond && !(val > cond.$gt)) return false;
      if ("$lte" in cond && !(val <= cond.$lte)) return false;
      if ("$lt" in cond && !(val < cond.$lt)) return false;
      if ("$in" in cond && !cond.$in.includes(val)) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function compareDocs(a, b, orderBy) {
  for (const [field, dir] of orderBy || []) {
    const av = a[field];
    const bv = b[field];
    if (av === bv) continue;
    const cmp = av < bv ? -1 : 1;
    return dir === "desc" ? -cmp : cmp;
  }
  return 0;
}

/**
 * 事务型内存测试替身：
 * - 支持确定性文档 ID 读写；
 * - 支持乐观并发冲突检测与失败整体回滚；
 * - 支持在测试中注入可控并发冲突（failNextCommitCount）或故障，用于验证有限重试与回滚。
 */
class MemoryDb {
  constructor() {
    this.collections = new Map();
    this.docVersions = new Map();
    this.failNextCommitCount = 0;
    this.failNextCommitError = null;
    this.yieldBeforeCommit = false;
  }

  _ensureCollection(name) {
    if (!this.collections.has(name)) {
      this.collections.set(name, new Map());
    }
    return this.collections.get(name);
  }

  _versionKey(collection, id) {
    return `${collection}::${id}`;
  }

  _getVersion(collection, id) {
    return this.docVersions.get(this._versionKey(collection, id)) || 0;
  }

  async getDoc(collection, id) {
    const col = this._ensureCollection(collection);
    const doc = col.get(id);
    return doc ? deepClone(doc) : null;
  }

  async setDoc(collection, id, data) {
    const col = this._ensureCollection(collection);
    const stored = Object.assign({}, deepClone(data), { _id: id });
    col.set(id, stored);
    const vKey = this._versionKey(collection, id);
    this.docVersions.set(vKey, (this.docVersions.get(vKey) || 0) + 1);
    return deepClone(stored);
  }

  async deleteDoc(collection, id) {
    const col = this._ensureCollection(collection);
    const existed = col.delete(id);
    const vKey = this._versionKey(collection, id);
    this.docVersions.set(vKey, (this.docVersions.get(vKey) || 0) + 1);
    return existed;
  }

  async deleteByFilter(collection, where, limit) {
    const col = this._ensureCollection(collection);
    const maxDelete = limit !== undefined ? limit : Infinity;
    if (maxDelete <= 0) {
      return 0;
    }
    const matchedIds = [];
    for (const [id, doc] of col.entries()) {
      if (matchesFilter(doc, where)) {
        matchedIds.push(id);
        if (matchedIds.length >= maxDelete) break;
      }
    }
    let removed = 0;
    try {
      for (const id of matchedIds) {
        const existed = await this.deleteDoc(collection, id);
        if (existed) removed += 1;
      }
    } catch (err) {
      if (err && typeof err === "object") {
        err.deletedCount = removed;
      }
      throw err;
    }
    return removed;
  }

  async query(collection, options) {
    const opts = options || {};
    const col = this._ensureCollection(collection);
    const out = [];
    for (const doc of col.values()) {
      if (matchesFilter(doc, opts.where)) {
        out.push(deepClone(doc));
      }
    }
    if (opts.orderBy && opts.orderBy.length > 0) {
      out.sort((a, b) => compareDocs(a, b, opts.orderBy));
    }
    const skip = opts.skip || 0;
    const limit = opts.limit;
    if (limit !== undefined) {
      return out.slice(skip, skip + limit);
    }
    return skip > 0 ? out.slice(skip) : out;
  }

  async runTransaction(fn) {
    const readVersions = new Map();
    const stagedWrites = new Map(); // key -> { collection, id, op: 'set'|'delete', data }

    const tx = {
      getDoc: async (collection, id) => {
        const key = this._versionKey(collection, id);
        if (stagedWrites.has(key)) {
          const w = stagedWrites.get(key);
          return w.op === "delete" ? null : deepClone(w.data);
        }
        if (!readVersions.has(key)) {
          readVersions.set(key, this._getVersion(collection, id));
        }
        const col = this._ensureCollection(collection);
        const doc = col.get(id);
        return doc ? deepClone(doc) : null;
      },
      setDoc: async (collection, id, data) => {
        const key = this._versionKey(collection, id);
        if (!readVersions.has(key)) {
          readVersions.set(key, this._getVersion(collection, id));
        }
        const stored = Object.assign({}, deepClone(data), { _id: id });
        stagedWrites.set(key, { collection, id, op: "set", data: stored });
        return deepClone(stored);
      },
      deleteDoc: async (collection, id) => {
        const key = this._versionKey(collection, id);
        if (!readVersions.has(key)) {
          readVersions.set(key, this._getVersion(collection, id));
        }
        stagedWrites.set(key, { collection, id, op: "delete", data: null });
      }
    };

    const result = await fn(tx);

    // 模拟真实云数据库异步提交窗口，便于测试并发首次开户与写冲突
    if (this.yieldBeforeCommit) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    if (this.failNextCommitCount > 0) {
      this.failNextCommitCount -= 1;
      throw this.failNextCommitError || new TxConflictError("模拟事务提交冲突");
    }

    // 校验所有读过或写过的文档版本未被其他事务修改（OCC）
    for (const [key, expectedVersion] of readVersions.entries()) {
      const currentVersion = this.docVersions.get(key) || 0;
      if (currentVersion !== expectedVersion) {
        throw new TxConflictError(`文档并发冲突: ${key}`);
      }
    }

    // 原子提交全部暂存写入（任何异常前不触碰主存储，天然支持失败整体回滚）
    for (const [key, write] of stagedWrites.entries()) {
      const col = this._ensureCollection(write.collection);
      if (write.op === "delete") {
        col.delete(write.id);
      } else {
        col.set(write.id, deepClone(write.data));
      }
      this.docVersions.set(key, (this.docVersions.get(key) || 0) + 1);
    }

    return result;
  }

  count(collection) {
    return this._ensureCollection(collection).size;
  }

  allDocs(collection) {
    return Array.from(this._ensureCollection(collection).values()).map(deepClone);
  }
}

module.exports = {
  MemoryDb
};
