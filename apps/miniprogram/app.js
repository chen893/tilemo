// 小程序入口生命周期：
// 1. 启动仅准备本地方案与设备偏好，严禁在用户明确同意前调用 wx.cloud 或创建账户；
// 2. onHide 标记遮蔽历史内容，避免后台暴露隐私；
// 3. onShow 仅对已开启云端同步的会话触发身份重新核验与待提交队列补交。

var appStore = require("./utils/app-store");
var audio = require("./lib/audio");
var backup = require("./lib/backup");

App({
  onLaunch: function () {
    // 仅准备本地方案与设备偏好（tilemo:wx:v1），不调用 wx.cloud
    this.globalData.store = appStore.getStore();
    try {
      backup.removeInactive();
    } catch (e) {
      // 旧临时导出文件清理失败时，进入设置页会再次尝试。
    }
  },

  onShow: function () {
    audio.handleAppShow();
    appStore.handleAppShow();
  },

  onHide: function () {
    audio.handleAppHide();
    appStore.setHistoryMasked(true);
  },

  globalData: {
    store: null
  }
});
