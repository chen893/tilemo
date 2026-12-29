// 小程序单独同意与隐私保护指引文案（P3）：
// 集中维护上传字段、用途、保存期限与运营主体占位说明、导出/删除方式，
// 确保首页引导弹窗与设置页隐私指引口径完全一致，绝不包含“数据仅保存在本机”等旧承诺。

var cloudEnv = require("../config/cloud-env");

var CONSENT_SUMMARY_ITEMS = [
  {
    title: "上传字段",
    desc: "训练结束时间与时区偏差、所选训练方案与版本、完成次数、训练时长、完成情况（完整或部分），以及每日目标组数与默认方案偏好。"
  },
  {
    title: "使用用途",
    desc: "仅用于按当前微信账号在微信云开发中保存与跨设备恢复你的训练记录、月历与统计进度。"
  },
  {
    title: "保存期限与主体",
    desc: "保存至你主动撤回同意并删除云端记录为止。运营主体名称、联系邮箱及法定保留说明（如适用）将在正式上线前由运营主体确认并填入。"
  },
  {
    title: "导出与删除方式",
    desc: "你可随时在「设置」页导出全量 JSON 训练记录、清理本机缓存，或撤回同意并申请删除全部云端记录。"
  }
];

var PRIVACY_GUIDE_SECTIONS = [
  {
    heading: "1. 未开启云端记录时的本地体验",
    body: "在你明确勾选并点击「开启云端记录」之前，小程序不会初始化云开发环境、不会创建云端账户，也不会持久化训练记录。你可以直接体验节拍训练，结束后不落库。"
  },
  {
    heading: "2. 收集与同步的数据字段",
    body: "开启云端记录后，我们仅在训练结束或你主动修改账号偏好时同步以下必要数据：训练结束时间（endedAtMs）与时区偏差（offsetMin）、训练方案编号与版本、完成次数、训练时长、是否完整完成、每日目标组数与默认方案。本机外观主题、声音、触感与每日一句偏好仅保存在当前设备的 tilemo:wx:v1 本地存储中。"
  },
  {
    heading: "3. 使用目的与存储方式",
    body: "上述数据仅用于为你提供按当前微信账号隔离的训练记录保存、跨设备恢复、月历热力统计与进度展示。网络异常时，待提交记录会按环境、账号与数据代次隔离暂存于本机，联网确认成功后自动清理暂存。"
  },
  {
    heading: "4. 保存期限与运营主体（上线前样板占位）",
    body: "你的云端训练记录将在开启期间持续保存，直至你主动撤回同意并完成删除。正式上架前，运营主体需在此处补充真实运营主体名称、隐私联系渠道及适用法律法规要求的最短保留期限说明。"
  },
  {
    heading: "5. 你的权利：导出、清理与撤回删除",
    body: "在「设置」页中，你可以随时按一致性快照分页导出全量云端 JSON 数据（不含 openId、userId 或密钥）；可随时清理本机缓存（不影响云端数据与待提交项）；也可随时撤回同意并申请删除全部云端记录，离线发起时系统会立即停止采集并记录待删除意向，联网核验原身份后优先办理。"
  }
];

function getPrivacyGuidePlainText() {
  var lines = ["《提了么微信小程序隐私与云同步说明》（版本 " + cloudEnv.CONSENT_VERSION + "）"];
  for (var i = 0; i < PRIVACY_GUIDE_SECTIONS.length; i++) {
    lines.push("");
    lines.push(PRIVACY_GUIDE_SECTIONS[i].heading);
    lines.push(PRIVACY_GUIDE_SECTIONS[i].body);
  }
  return lines.join("\n");
}

module.exports = {
  CONSENT_VERSION: cloudEnv.CONSENT_VERSION,
  CONSENT_SUMMARY_ITEMS: CONSENT_SUMMARY_ITEMS,
  PRIVACY_GUIDE_SECTIONS: PRIVACY_GUIDE_SECTIONS,
  getPrivacyGuidePlainText: getPrivacyGuidePlainText
};
