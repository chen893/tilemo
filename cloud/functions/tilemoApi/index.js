"use strict";

/**
 * 微信云开发业务入口云函数（tilemoApi）。
 * 仅在真实微信云函数运行时加载 wx-server-sdk；本地测试直接注入 MemoryDb 与可信上下文。
 */

const { loadConfig } = require("./config");
const { CloudBaseDb } = require("./src/repository/cloudbase-db");
const { createHandler } = require("./src/handler");

let cachedHandler = null;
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
  if (!cachedHandler) {
    const config = loadConfig();
    const db = new CloudBaseDb(cloud.database());
    cachedHandler = createHandler({ db, config });
  }
  return cachedHandler(event, wxContext);
};

exports.createHandler = createHandler;
exports.loadConfig = loadConfig;
