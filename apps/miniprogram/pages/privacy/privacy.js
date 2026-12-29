// 独立隐私保护指引与云同步说明子页：
// 仅承载完整隐私条款展示、本地/云端边界摘要与一键复制全文，
// 不承载账号开通、数据导出或删除触发动作。

var appStore = require("../../utils/app-store");
var theme = require("../../lib/theme");
var privacy = require("../../lib/privacy");

var BOUNDARY_ITEMS = [
  {
    tag: "仅存本机",
    desc: "外观主题、声音提示、触感反馈与每日一句开关保存在当前设备，离线随时可改。"
  },
  {
    tag: "按需上云",
    desc: "仅在你明确勾选同意开启云端记录后，才同步训练记录、每日目标与默认方案偏好。"
  }
];

Page({
  data: {
    themeClass: "",
    themeMode: "light",
    consentVersion: privacy.CONSENT_VERSION,
    boundaryItems: BOUNDARY_ITEMS,
    sections: privacy.PRIVACY_GUIDE_SECTIONS
  },

  onLoad: function () {
    var self = this;
    this.syncTheme();
    this.unwatch = theme.watch(function () {
      var st = appStore.getState();
      var devTheme = (st && st.devicePrefs && st.devicePrefs.theme) || "system";
      if (devTheme === "system") {
        self.setData(theme.apply("system"));
      }
    });
  },

  onShow: function () {
    this.syncTheme();
  },

  onUnload: function () {
    if (this.unwatch) {
      this.unwatch();
      this.unwatch = null;
    }
  },

  syncTheme: function () {
    var st = appStore.getState();
    var devTheme = (st && st.devicePrefs && st.devicePrefs.theme) || "system";
    this.setData(theme.apply(devTheme));
  },

  onCopyFullText: function () {
    var fullText = privacy.getPrivacyGuidePlainText();
    wx.setClipboardData({
      data: fullText,
      success: function () {
        wx.showToast({ title: "隐私说明全文已复制", icon: "none" });
      },
      fail: function () {
        wx.showToast({ title: "复制失败，请重试", icon: "none" });
      }
    });
  }
});
