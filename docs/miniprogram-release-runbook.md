# 提了么 · 微信小程序云开发（CloudBase）发布与回滚手册

> 适用范围：微信小程序端（`apps/miniprogram`）与微信云开发后端（`cloud/functions/tilemoApi`、`cloud/functions/tilemoCleanup`、`cloud/schema/`）。  
> 关联文档：[`docs/miniprogram-acceptance.md`](./miniprogram-acceptance.md)（v1 验收手册）、[`docs/wechat-cloud-v1-release-and-rollback.md`](./wechat-cloud-v1-release-and-rollback.md)（详细运维与监控补充）、[`cloud/config.example.json`](../cloud/config.example.json)。
>
> **安全红线**：本手册与代码仓库**严禁包含任何真实 AppID、EnvId、AppSecret、HMAC 密钥、数据库凭据或真实用户数据**。所有生产配置必须由发布负责人在腾讯云 CloudBase 控制台环境变量或受控构建管道中注入。

---

## 1. 上线前置校验与状态边界

在进入真实 CloudBase 操作前，先在本地执行统一校验命令并确认 100% 通过：

```bash
pnpm check:miniprogram:all
```

核对输出满足以下门槛：
- `T01–T13 Coverage` 为 `13/13`（PASS 13）；
- `Duplicate Submit Failures` 为 `0`；
- `Cross-Account IDOR Failures` 为 `0`；
- `player-canvas` 10 项 Canvas 2D 回归、契约校验（`contracts`）与云函数测试（`cloud`）全部 `PASS`。

> **状态区分**：上述命令仅代表**本地合成已验**；**云端环境实测**与**双机双账号真机验收**必须在下方步骤中于真实环境逐项完成并留档，严禁将本地合成结果冒充真机/云端通过。

---

## 2. AppID / EnvId / 发布通道隔离核对表

开发版（`develop`）、体验版（`trial`）与正式版（`release`）必须严格隔离，**禁止开发版或体验版指向生产 EnvId，禁止正式版指向非生产 EnvId**（客户端在 `apps/miniprogram/config/cloud-env.js` 中强制拦截，触发 `CHANNEL_ENV_MISMATCH` 且零云调用，见 T12）：

| 运行通道（`envVersion`） | 目标环境类型 | `envId` 占位 | `allowedAppIds` 占位 | 强隔离约束 | 核对状态 |
|---|---|---|---|---|---|
| `develop` | 开发测试环境（`dev`） | `REPLACE_WITH_DEV_CLOUDBASE_ENV_ID` | `REPLACE_WITH_MINIPROGRAM_APPID` | 仅限开发与合成测试；严禁指向生产库 | `[ ] 待现场核对` |
| `trial` | 独立体验/预发环境（`dev`） | `REPLACE_WITH_TRIAL_CLOUDBASE_ENV_ID` | `REPLACE_WITH_MINIPROGRAM_APPID` | 严禁与生产共用 EnvId；体验包误指生产须立即报错阻断 | `[ ] 待现场核对` |
| `release` | 生产环境（`prod`） | `REPLACE_WITH_PROD_CLOUDBASE_ENV_ID` | `REPLACE_WITH_MINIPROGRAM_APPID` | 仅允许正式 AppID 白名单；禁止含占位符或 `touristappid` | `[ ] 待现场核对` |

### 服务端必填与应急环境变量核对（CloudBase 云函数控制台注入）

| 环境变量 | 目标函数 | 类型 | 说明 |
|---|---|---|---|
| `TILEMO_ALLOWED_APPIDS` | `tilemoApi` | **必填** | 正式小程序 AppID 白名单（逗号分隔）；非白名单或非 `wx_client` 来源一律返回 `FORBIDDEN` |
| `TILEMO_TOKEN_HMAC_SECRET` | `tilemoApi` | **必填** | 32+ 字节高熵随机密钥，用于签发分页游标与删除回执凭证；严禁入库或打入小程序包 |
| `TILEMO_CONSENT_VERSION` | `tilemoApi` | 推荐 | 当前有效单独同意版本（默认 `2026-12-v1`） |
| `TILEMO_WRITES_DISABLED` | `tilemoApi` | **止血开关** | 默认 `false`；设为 `true` 立即拒绝写入，保留只读查询与独立删除通道 |
| `TILEMO_READS_AND_EXPORT_DISABLED` | `tilemoApi` | **应急隔离开关** | 默认 `false`；疑似串号/越权时设为 `true`，暂停读取与导出并保持鉴权拦截 |

---

## 3. 微信云开发部署顺序（严禁跳步或倒序）

每次新环境开通或生产发布，严格按以下 8 步顺序执行：

1. **建库（创建 6 个业务集合）**
   - 确认目标 CloudBase 环境为**传统文档型云数据库**（支持事务 `db.startTransaction()` 与 JSON 安全规则）。
   - 按 [`cloud/schema/collections.json`](../cloud/schema/collections.json) 创建：`identities`、`accounts`、`preferences`、`sessions`、`daily_stats`、`deletion_jobs`。
2. **先锁死安全规则（禁止客户端直连）**
   - 按 [`cloud/schema/security-rules.json`](../cloud/schema/security-rules.json) 为全部 6 个集合配置 `{ "read": false, "write": false }`。
   - 必须在导入任何测试或线上数据前完成锁死，确保小程序端 `wx.cloud.database()` 无法直连任何集合。
3. **建索引**
   - 按 `cloud/schema/collections.json` 为 `identities`、`sessions`、`daily_stats`、`deletion_jobs` 创建全部复合索引与过期扫描索引。
4. **配置环境变量并部署云函数**
   - 部署 `cloud/functions/tilemoApi`：关闭公网 HTTP 触发，仅允许小程序云调用，注入第 2 节环境变量。
   - 部署 `cloud/functions/tilemoCleanup`：**禁止客户端直接调用**，仅配置定时触发器（如每 5–10 分钟）与受限内部运维触发通道；核对云函数运行时的 `cloud.getWXContext()` 返回字段（`APPID` / `OPENID` / `SOURCE`）。
5. **生产专用测试账号最小闭环验证与清零**
   - 验证客户端直连 6 个集合均被拒绝；
   - 使用专用测试账号按序实测：T01（拒同意零落库）→ T02（开户）→ T03–T05（写入与幂等去重）→ T08（偏好乐观锁）→ T10（分页导出）→ T11（撤回删除并由 `tilemoCleanup` 清理完毕）；
   - 核查生产库全部 6 个集合中该测试账号残留记录为 **0 条**，确认空库干净首发。
6. **体验版双机双账号真机验收**
   - 按 [`docs/miniprogram-acceptance.md`](./miniprogram-acceptance.md) 在独立体验环境完成 T01–T13 与 A–I 全部双机实测并留档。
7. **隐私指引审核与小程序正式发布**
   - 在微信公众平台更新《微信小程序用户隐私保护指引》并等待通过；
   - 确认正式版构建已绑定生产 `EnvId`、无占位符、无旧「仅保存在本机」文案后提交审核并发布。
8. **上线后首 24 小时巡检**
   - 重点观测 `tilemoApi` 成功率与 P95/P99 耗时、`TEMPORARY` / `ID_CONFLICT` / `STALE_EPOCH` / `FORBIDDEN` 错误码分布、`deletion_jobs` 定时清理积压情况及 CloudBase 配额账单。

---

## 4. 线上故障止血开关与只读降级指引

> **回滚红线**：
> 1. 严禁回退旧 `tgm:*` 本机权威库（避免双写与数据分裂）；
> 2. 严禁清空生产数据库；
> 3. 严禁跳过 `replayDeletionManifest` 直接开放备份恢复库的读写。

### 4.1 场景一：写入异常 / 重复计组 / 维护窗口（降级级别 1：只读模式）

1. 在 CloudBase 控制台将 `tilemoApi` 环境变量 `TILEMO_WRITES_DISABLED` 设为 `true`（秒级生效）；
2. **生效行为**：
   - `account.open`、`session.create`、`preferences.update` 立即返回 `TEMPORARY`（附 `retryAfterMs`），客户端待提交队列按退避机制暂存待恢复后自动补交；
   - 只读查询（`account.resume`、`history.month`、`history.day`、`data.export`）与**独立删除通道**（`account.delete`、`deletion.status`）保持可用。
3. 若问题源自新发布云函数版本，在 CloudBase 云函数版本管理中将流量切回上一已验证稳定版本。
4. 排查并修复后，先用测试账号验证恢复正常，再将 `TILEMO_WRITES_DISABLED` 改回 `false`，观察客户端待提交队列补交是否平稳收敛。

### 4.2 场景二：疑似串号 / 越权风险（降级级别 2：全量应急隔离）

1. 在 CloudBase 控制台同时设置：
   - `TILEMO_WRITES_DISABLED=true`
   - `TILEMO_READS_AND_EXPORT_DISABLED=true`
2. **生效行为**：暂停所有写入、读取与导出请求并返回 `TEMPORARY`，同时 AppID 白名单与身份鉴权继续优先拦截非法请求。
3. 核查脱敏日志（`ts`/`action`/`requestId`/`ok`/`errorCode`/`durationMs`，严禁记录 `openId`/`userId`/训练明细）定位根因，确认安全后分阶段恢复（先恢复只读核验，再恢复写入）。

### 4.3 汇总偏差修复（`rebuildDailyStats`）

若个别账户 `daily_stats` 与 `sessions` 明细不一致，通过**受限内部运维通道**（`triggerSource: "internal_admin"`，禁止客户端调用）触发 `tilemoCleanup`：

```json
{
  "operation": "rebuildDailyStats",
  "userId": "<目标 userId>",
  "dataEpoch": "<目标 dataEpoch>",
  "dayKey": "可选 YYYY-MM-DD，省略则重建该代次全部日期"
}
```

该函数严格按 `sessions` 重算 `completedCount`/`partialCount`、保留原有 `goalGroups` 快照，并在事务内校验 `accounts.revision` 防止覆盖并发新写入。

---

## 5. 带删除清单重放的备份恢复演练步骤（T13）

当需要从 CloudBase 历史备份快照恢复数据时，**严禁直接覆盖生产库或直接开放访问**，必须严格按以下 5 步执行：

1. **在独立隔离环境恢复备份**
   - 将目标时间点的 CloudBase 备份恢复至独立隔离环境；
   - 保持隔离环境 `TILEMO_WRITES_DISABLED=true` 且 `TILEMO_READS_AND_EXPORT_DISABLED=true`。
2. **先重放有效删除清单（防已删记录“复活”）**
   - 收集备份时间点之后至故障发生前的全部有效 `deletion_jobs` 清单（`manifest`）；
   - 通过受限内部运维通道（`triggerSource: "internal_admin"`）调用 `tilemoCleanup` 执行 `replayDeletionManifest`：
     ```json
     {
       "operation": "replayDeletionManifest",
       "manifest": [
         {
           "jobId": "<删除任务ID>",
           "userId": "<已删除用户ID>",
           "dataEpoch": "<已删除代次>"
         }
       ]
     }
     ```
   - 确认返回 `ok: true`，并抽检已删除用户在 `identities`、`accounts`、`preferences`、`sessions`、`daily_stats` 中的文档数均为 **0**，同时有效在网用户数据完好无损。
3. **明细与每日汇总校对**
   - 对备份点前后受影响的账户执行 `rebuildDailyStats`，确保明细与 `daily_stats` 一致且不篡改历史 `goalGroups` 快照。
4. **隔离环境关键用例复测**
   - 使用测试账号在隔离环境复测 **T02（并发开户唯一性）**、**T05（幂等去重与 `ID_CONFLICT`）**、**T09（跨账号隔离）**、**T11（删除冻结与换代）**、**T13（已删数据零复活）**，全部通过并留档。
5. **分阶段恢复对外服务**
   - 切换确认无误后，先关闭 `TILEMO_READS_AND_EXPORT_DISABLED` 开放只读抽检；
   - 指标平稳后再关闭 `TILEMO_WRITES_DISABLED` 恢复写入，并持续监控待提交队列补交与错误率。

---

## 6. 上线前现场核实清单（对应方案第 10 章）

正式上线前，须由运营主体、法务/合规负责人与发布负责人逐项现场核实并留档（严禁由自动化脚本编造或提前勾选）：

| 序号 | 核实项 | 上线前必须现场确认的内容 | 核实状态 | 负责人 / 日期 |
|---|---|---|---|---|
| 1 | **服务主体信息** | 确认小程序运营主体全称、主体资质与公众平台主体一致 | `[ ] 待现场核实` | |
| 2 | **隐私联系渠道** | 确认有效的个人信息保护负责人/客服邮箱或反馈渠道，并同步写入 `apps/miniprogram/lib/privacy.js` 与公众平台隐私指引 | `[ ] 待现场核实` | |
| 3 | **受托处理范围** | 明确告知用户数据托管于腾讯云 CloudBase，仅用于训练记录同步、偏好同步、导出与删除，不向第三方共享或用于广告画像 | `[ ] 待现场核实` | |
| 4 | **未成年人保护策略** | 确认面向未成年人的提示条款及监护人同意/联系删除通道 | `[ ] 待现场核实` | |
| 5 | **数据保留周期** | 确认活跃账户训练记录与偏好的保存期限，以及撤回同意/注销后的保留上限 | `[ ] 待现场核实` | |
| 6 | **删除处理时限（SLA）** | 确认删除申请提交后立即冻结读写（`ACCOUNT_DELETING`），后台 `tilemoCleanup` 在承诺 SLA 内清理完毕，删除回执保留 7 天后自动过期 | `[ ] 待现场核实` | |
| 7 | **备份到期时间与防复活承诺** | 确认 CloudBase 自动备份保留周期与到期时间，书面确认任何备份恢复前必须先执行 `replayDeletionManifest` | `[ ] 待现场核实` | |
| 8 | **事前个人信息保护影响评估（PIA）** | 完成并内部留档本次数据上云 PIA 评估（最小必要字段、脱敏日志、跨账号隔离、删除与防复活） | `[ ] 待现场核实` | |
| 9 | **前端交互、通道隔离与文案终检** | 确认单独同意弹窗绝不预选、拒绝仍可本地体验、全量文案已移除「数据仅保存在本机」旧承诺、切后台已遮蔽历史、三通道 `EnvId` 与白名单核对无误 | `[ ] 待现场核实` | |
