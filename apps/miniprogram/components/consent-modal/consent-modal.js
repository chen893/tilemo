// 单独同意引导弹窗：
// 1. 勾选框绝不预选（每次打开重置 agreed = false）；
// 2. 展示上传字段、用途、保存期限与运营主体占位说明、导出/删除方式与详细说明入口；
// 3. 提供“查看详细说明”“开启云端记录”“暂不开启”，拒绝或暂不开启仍可直接体验节拍训练。

var appStore = require("../../utils/app-store");
var privacy = require("../../lib/privacy");

Component({
  options: {
    styleIsolation: "apply-shared"
  },

  data: {
    visible: false,
    agreed: false,
    showDetail: false,
    submitting: false,
    errorText: "",
    consentVersion: privacy.CONSENT_VERSION,
    summaryItems: privacy.CONSENT_SUMMARY_ITEMS,
    guideSections: privacy.PRIVACY_GUIDE_SECTIONS
  },

  methods: {
    open: function () {
      // 每次打开严格重置为未勾选，绝不预选
      this.setData({
        visible: true,
        agreed: false,
        showDetail: false,
        submitting: false,
        errorText: ""
      });
    },

    close: function () {
      if (this.data.submitting) return;
      this.setData({
        visible: false,
        agreed: false,
        showDetail: false,
        errorText: ""
      });
      this.triggerEvent("defer");
    },

    onToggleAgree: function () {
      if (this.data.submitting) return;
      this.setData({
        agreed: !this.data.agreed,
        errorText: ""
      });
    },

    onToggleDetail: function () {
      this.setData({
        showDetail: !this.data.showDetail
      });
    },

    onOpenPrivacyPage: function () {
      if (typeof wx.navigateTo === "function") {
        wx.navigateTo({
          url: "/pages/privacy/privacy",
          fail: function () {
            wx.showToast({ title: "页面打开失败，请重试", icon: "none" });
          }
        });
      }
    },

    onDefer: function () {
      this.close();
    },

    onConfirm: function () {
      var self = this;
      if (this.data.submitting) return;
      if (!this.data.agreed) {
        this.setData({
          errorText: "请先手动勾选同意上述云端记录与隐私说明。"
        });
        return;
      }

      this.setData({ submitting: true, errorText: "" });
      return appStore
        .openAccount({
          consented: true,
          consentVersion: privacy.CONSENT_VERSION
        })
        .then(function (res) {
          if (res && res.ok) {
            self.setData({
              visible: false,
              agreed: false,
              showDetail: false,
              submitting: false,
              errorText: ""
            });
            self.triggerEvent("opened", { account: res.data });
            return res;
          }
          var msg =
            res && res.error && res.error.message
              ? res.error.message
              : "开启云端记录失败，请检查网络后重试。";
          self.setData({
            submitting: false,
            errorText: msg
          });
          return res;
        });
    },

    noop: function () {}
  }
});
