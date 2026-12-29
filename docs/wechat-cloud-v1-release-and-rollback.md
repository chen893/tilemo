# 今天提了么 · 微信小程序云开发 v1 发布、监控、隐私核对与回滚演练手册

> 本文档对齐《今天提了么 · 微信小程序数据上云实施方案》第 02、04、09、10 章及 T12 / T13 验收要求，供上线前准备、发布执行、发布后观测与应急故障恢复使用。
>
> **安全红线声明**：本文档与仓库配置样板（`cloud/config.example.json`）均**不含任何真实 AppID、EnvId、AppSecret、数据库凭据或生产用户数据**；所有生产凭据与密钥仅在部署时由运维管理员通过腾讯云 CloudBase 控制台环境变量注入，严禁提交至代码仓库或打入小程序代码包。

---

## 一、开通与环境隔离清单

### 1.1 三通道独立环境隔离

开发版、体验版与正式版必须绑定各自独立的 CloudBase 环境，**严禁开发版或体验版指向生产 EnvId**：

| 小程序运行通道（`envVersion`） | CloudBase 环境用途 | 环境变量 / 配置占位 | 隔离约束 |
|---|---|---|---|
| `develop`（开发者工具/开发版） | 开发测试环境 | `REPLACE_WITH_DEV_CLOUDBASE_ENV_ID` | 仅使用合成数据或开发测试账号；严禁连接生产库 |
| `trial`（体验版） | 预发/体验验收环境 | 独立体验 EnvId（或专用测试 EnvId） | 严禁指向生产 EnvId；若客户端检测到体验包误指生产，立即拦截并报错（T12） |
| `release`（正式版） | 生产环境 | `REPLACE_WITH_PROD_CLOUDBASE_ENV_ID` | 仅允许正式 AppID 白名单访问；上线前用生产专用测试账号验收后必须彻底清理合成数据 |

### 1.2 AppID 白名单与客户端映射核对

- **服务端白名单**：在 `tilemoApi` 环境变量中配置 `TILEMO_ALLOWED_APPIDS`（逗号分隔的正式小程序 AppID 列表），非白名单 AppID 或无 `wx_client` 可信上下文的公网 HTTP 调用一律返回 `FORBIDDEN`。
- **客户端固定映射**：核对小程序端环境配置表（`apps/miniprogram/config/cloud-env.js`）中的 `appId`、`envVersion` 与 `envId` 映射无占位符残留、无跨环境错配。
- **云数据库类型核对**：确认目标 CloudBase 环境采用**传统文档型云数据库**（支持 `db.startTransaction()` 与安全规则 JSON）；若目标账号提供其他环境模式，必须先在测试环境单独验证事务与权限语法后再推进。

### 1.3 服务端环境变量注入清单

部署 `tilemoApi` 与 `tilemoCleanup` 前，通过云函数控制台环境变量注入以下参数（默认值见 `cloud/config.example.json` 与 `cloud/functions/tilemoApi/config.js`）：

| 环境变量 | 适用函数 | 是否必填 | 说明 |
|---|---|---|---|
| `TILEMO_ALLOWED_APPIDS` | `tilemoApi` | **必填** | 允许访问的小程序 AppID 白名单（逗号分隔） |
| `TILEMO_TOKEN_HMAC_SECRET` | `tilemoApi` | **必填** | 签发分页游标与删除回执凭证的 32+ 字节高熵随机密钥；**严禁入库或入包**，建议支持定期轮换窗口 |
| `TILEMO_CLEANUP_ADMIN_SECRET` | `tilemoCleanup` | **必填（启用手动运维时）** | 手动执行受限运维操作（`rebuildDailyStats` / `replayDeletionManifest`）的服务端管理员密钥，须为至少 32 位高熵随机字符串；缺失或不足 32 位时自动 fail-closed 拒绝调用，**严禁入库或入包** |
| `TILEMO_CONSENT_VERSION` | `tilemoApi` | 推荐 | 当前有效单独同意版本（默认 `2026-12-v1`） |
| `TILEMO_DEFAULT_PAGE_LIMIT` / `TILEMO_MAX_PAGE_LIMIT` | `tilemoApi` | 可选 | 分页默认 30、硬上限 100 |
| `TILEMO_MAX_FUTURE_SKEW_MS` | `tilemoApi` | 可选 | 防止未来时间作弊偏移上限（默认 `300000`，即 5 分钟） |
| `TILEMO_TX_MAX_RETRIES` | `tilemoApi` | 可选 | 事务并发冲突最大重试次数（默认 `4`） |
| `TILEMO_DELETION_RECEIPT_TTL_MS` | `tilemoApi` | 可选 | 删除回执凭证保留时长（默认 `604800000`，即 7 天） |
| `TILEMO_WRITES_DISABLED` | `tilemoApi` | 应急开关 | 默认 `false`；设为 `true` 时暂停写入（`account.open`/`session.create`/`preferences.update` 返回 `TEMPORARY`），保留只读查询与独立删除通道 |
| `TILEMO_READS_AND_EXPORT_DISABLED` | `tilemoApi` | 应急开关 | 默认 `false`；极端串号应急隔离时设为 `true`，暂停读取与导出（`account.resume`/`history.month`/`history.day`/`data.export` 返回 `TEMPORARY`） |

### 1.4 严禁入包 / 严禁入仓库项清单

上线构建前必须执行安全审查，确认以下内容**绝对不存在**于小程序代码包、前端配置或 Git 仓库中：
1. 小程序 `AppSecret`、微信支付/开放平台密钥；
2. `TILEMO_TOKEN_HMAC_SECRET`、`TILEMO_CLEANUP_ADMIN_SECRET` 或任何用于签名/运维鉴权的私钥；
3. 腾讯云 API SecretId / SecretKey 或数据库管理员凭据；
4. 真实生产用户的 `openId`、`userId`、训练记录或导出文件；
5. 内部运维触发凭据、未脱敏的调试日志脚本或跳过安全规则的测试后门。

---

## 二、上线操作顺序（严格按序执行）

每次新环境开通或正式生产发布必须严格遵循以下 8 步，禁止跳步或倒序：

1. **创建 6 个业务集合**
   按 `cloud/schema/collections.json` 依次创建：`identities`、`accounts`、`preferences`、`sessions`、`daily_stats`、`deletion_jobs`。
2. **立即配置安全规则禁止客户端直连**
   按 `cloud/schema/security-rules.json` 为全部 6 个集合配置 `{ "read": false, "write": false }`，**先锁死权限再建索引与导流量**，彻底阻断小程序端 `wx.cloud.database()` 直接读写。
3. **创建查询与排序索引**
   按 `cloud/schema/collections.json` 为 `identities`、`sessions`、`daily_stats`、`deletion_jobs` 创建全部复合索引与过期扫描索引。
4. **注入环境变量并部署云函数**
   - 部署 `tilemoApi`（关闭公网 HTTP 触发，仅允许小程序云调用）；
   - 部署 `tilemoCleanup`（**禁止客户端直接调用**，仅配置定时触发器与受限内部运维触发；若需手动执行 `rebuildDailyStats` / `replayDeletionManifest`，注入至少 32 位的 `TILEMO_CLEANUP_ADMIN_SECRET` 环境变量，并核对实际部署版本中 `cloud.getWXContext()` 的 `APPID` / `OPENID` / `SOURCE` 字段）。
5. **生产专用测试账号最小闭环实测并彻底清理合成数据**
   - 验证客户端直连任意集合被安全规则拒绝；
   - 使用生产专用测试微信账号依次验证：拒绝同意零落库（T01）→ 开户（T02）→ 写入与幂等防重（T03–T05）→ 偏好乐观锁（T08）→ 分页导出（T10）→ 撤回删除与 `tilemoCleanup` 清理完成（T11）；
   - 核查生产库全部 6 个集合中该测试账号残留记录为 **0 条**，确保空库干净首发。
6. **体验版端到端验收与隐私核对**
   - 发布体验版，确认体验版指向独立非生产环境；
   - 使用两部真机（iOS 微信 + Android 微信）与两个测试微信账号完成 T01–T13 实测留档；
   - 完成第三章隐私与合规现场信息核对表全部勾选项。
7. **提交微信审核与发布**
   - 在微信公众平台同步更新《微信小程序用户隐私保护指引》并等待通过；
   - 核对正式版构建已绑定生产 EnvId、无占位符、无旧“数据仅保存在本机”文案后提交审核并发布。
8. **发布后首 24 小时重点巡检**
   - 持续观察第四章监控指标、错误码分布、`deletion_jobs` 定时清理任务执行记录与费用账单。

---

## 三、隐私与合规上线前现场信息核对表

正式上线前，必须由运营主体与合规负责人逐项填写、核验并留档以下信息（仓库内仅保留占位模板，严禁由自动化脚本编造）：

| 序号 | 核对项 | 上线前必须确认的具体内容 | 核对状态 |
|---|---|---|---|
| 1 | **服务主体信息** | 明确小程序运营主体全称、统一社会信用代码/主体资质与主体一致性 | `[ ] 待现场核实` |
| 2 | **隐私联系渠道** | 明确有效的个人信息保护负责人/客服联系邮箱或反馈入口，并同步填入 `apps/miniprogram/lib/privacy.js` 与公众平台隐私指引 | `[ ] 待现场核实` |
| 3 | **受托处理范围** | 明确告知用户数据托管于腾讯云 CloudBase（微信云开发），仅用于同步训练记录与偏好、导出与删除，不向第三方共享或用于广告画像 | `[ ] 待现场核实` |
| 4 | **未成年人保护策略** | 明确面向未成年人的提示条款及监护人同意/联系删除通道 | `[ ] 待现场核实` |
| 5 | **数据保留周期** | 明确活跃账户训练记录与偏好的保存期限，以及撤回同意/注销后的保留上限 | `[ ] 待现场核实` |
| 6 | **删除处理时限（SLA）** | 确认删除申请提交后立即冻结读写（`ACCOUNT_DELETING`），后台 `tilemoCleanup` 分批异步清理并在承诺时限内完成，删除回执保留 7 天后自动清除 | `[ ] 待现场核实` |
| 7 | **备份到期时间与防复活承诺** | 明确 CloudBase 自动备份的保留周期与自然到期时间，并书面确认任何备份恢复前必须先执行 `replayDeletionManifest` 重放有效删除清单 | `[ ] 待现场核实` |
| 8 | **事前个人信息保护影响评估（PIA）** | 完成并内部留档本次训练记录上云的 PIA 评估记录（含最小必要字段、脱敏日志、跨账号隔离、删除与防复活机制评估） | `[ ] 待现场核实` |
| 9 | **前端交互与文案终检** | 确认单独同意弹窗绝不预选、拒绝仍可本地体验节拍训练、全量文案已移除“数据仅保存在本机”旧承诺、切后台已遮蔽历史明细 | `[ ] 待现场核实` |

---

## 四、发布后监控指标与脱敏日志规范

### 4.1 核心监控指标与告警项

| 监控维度 | 指标项 | 建议关注/告警重点 |
|---|---|---|
| **接口可用性** | `tilemoApi` 总调用成功率、按 `action` 拆分的 `ok=false` 比例 | 整体成功率跌破 99% 或单接口 `TEMPORARY` 突增立即告警 |
| **响应延迟** | `tilemoApi` 与 `tilemoCleanup` 的 P50 / P95 / P99 `durationMs` | 重点监控 `session.create`、`history.month`、`data.export` 慢查询与超时 |
| **事务冲突** | 事务冲突重试次数、因超过 `txMaxRetries` 返回 `TEMPORARY`（`reason: tx_conflict`）次数 | 持续出现冲突耗尽需排查热点账户或重试退避策略 |
| **客户端待提交积压** | `session.create` 失败率、`ID_CONFLICT` / `STALE_EPOCH` 出现频次 | 出现异常尖峰需排查客户端队列隔离或协议兼容问题 |
| **删除任务积压** | `deletion_jobs` 中 `pending` / `running` / `retry_needed` 数量及最长等待时长 | 存在 `retry_needed` 或超过 SLA 未完成的任务立即人工介入 |
| **安全与越权信号** | `FORBIDDEN`、`AUTH_REQUIRED`、`INVALID_INPUT` 异常突增 | 警惕非白名单 AppID、公网探测或游标/回执重放攻击 |
| **费用与配额** | CloudBase 数据库读/写次数、存储容量、云函数调用量与外网流量 | 配置阶梯预算告警（50% / 80% / 100%）防止异常循环刷爆配额 |

### 4.2 脱敏日志规范

- **允许记录的字段**（与 `cloud/functions/tilemoApi/src/logger.js` 保持一致）：
  - `ts`（时间戳）、`action`（业务动作名）、`requestId`（脱敏/截断后的请求编号）、`ok`（布尔值）、`errorCode`（统一错误码或 `null`）、`durationMs`（耗时毫秒数）。
- **严禁打印的内容**：
  - 严禁打印任何用户的 `openId`、`unionId`、`userId` 或 `identities` 映射；
  - 严禁打印 `TILEMO_TOKEN_HMAC_SECRET`、`TILEMO_CLEANUP_ADMIN_SECRET`、`adminSecret`、`cursor` 原文、`receiptToken` 原文；
  - 严禁打印训练明细内容（`sessions` 字段）、用户偏好详情或完整 `event` 请求体/响应体。

---

## 五、故障恢复与回滚操作手册

> **恢复红线（严禁违反）**：
> 1. **绝不回退旧 `tgm:*` 本机权威库**，避免制造双写与数据分裂；
> 2. **绝不清空生产数据库**；
> 3. **绝不跳过 `replayDeletionManifest` 直接开放备份恢复库的查询或写入**。

### 5.1 故障降级开关切换（秒级止血）

通过 CloudBase 控制台更新 `tilemoApi` 环境变量即可立即生效：

1. **写入异常 / 统计偏差 / 维护窗口（降级级别 1）**：
   - 设置 `TILEMO_WRITES_DISABLED=true`；
   - 效果：`account.open`、`session.create`、`preferences.update` 立即返回 `TEMPORARY`（含 `retryAfterMs`），客户端待提交队列按退避机制本地保留待恢复后补交；
   - **保留可用**：只读查询（`account.resume`、`history.month`、`history.day`、`data.export`）与独立删除通道（`account.delete`、`deletion.status`）持续可用。
2. **疑似极端串号 / 越权风险应急隔离（降级级别 2）**：
   - 同时设置 `TILEMO_WRITES_DISABLED=true` 与 `TILEMO_READS_AND_EXPORT_DISABLED=true`；
   - 效果：同时暂停受影响的读取与导出动作返回 `TEMPORARY`，且身份鉴权与 AppID 白名单边界继续优先拦截非法请求，第一时间阻止风险扩散。

### 5.2 云函数版本回退

- 若新发布的 `tilemoApi` 或 `tilemoCleanup` 出现逻辑缺陷：
  1. 视影响范围先开启 `TILEMO_WRITES_DISABLED=true` 止血；
  2. 在 CloudBase 云函数版本管理中将线上流量切回上一已验证稳定版本；
  3. 确认健康指标恢复后关闭 `TILEMO_WRITES_DISABLED`。

### 5.3 明细重建每日汇总（`rebuildDailyStats`）

当发现某账户 `daily_stats` 计数与 `sessions` 明细不一致时：
1. 如该账户存在持续并发写入风险，建议先评估是否开启短时写保护或错峰执行；
2. 通过**受限内部运维通道**（非客户端、非公网 HTTP 触发；须已在 `tilemoCleanup` 环境变量中配置至少 32 位的 `TILEMO_CLEANUP_ADMIN_SECRET`，并在请求载荷中传入匹配的 `adminSecret`）触发 `tilemoCleanup`：
   ```json
   {
     "adminSecret": "<与服务端 TILEMO_CLEANUP_ADMIN_SECRET 一致的 32+ 位密钥>",
     "operation": "rebuildDailyStats",
     "userId": "<目标 userId>",
     "dataEpoch": "<目标 dataEpoch>",
     "dayKey": "可选 YYYY-MM-DD，省略则重建该代次全部日期"
   }
   ```
3. 执行保障：
   - 严格按 `sessions` 明细重新核算每日 `completedCount` 与 `partialCount`，自动清理无明细的孤立异常日汇总；
   - **保留原有 `daily_stats.goalGroups` 快照**，绝不用当前偏好覆盖历史日目标；
   - 在事务内重新校验 `accounts.revision` 未发生变化；若期间发生并发新写入，事务立即返回 `REVISION_CONFLICT` 中止写入，防止覆盖新数据（运维可重新拉取后再次执行）。

### 5.4 备份恢复演练与实操（先重放删除清单，再复测，最后恢复写入）

当必须从 CloudBase 历史备份快照恢复数据时，严格按以下步骤执行：

1. **隔离环境恢复**：将目标时间点的数据库备份恢复至**独立的隔离恢复环境**（严禁直接覆盖生产库）；保持该环境对外写入关闭（`TILEMO_WRITES_DISABLED=true`）且读取隔离（`TILEMO_READS_AND_EXPORT_DISABLED=true`）。
2. **第一时间重放有效删除清单（防“复活”，T13）**：
   - 收集恢复时间点之后至故障前全部有效 `deletion_jobs` 清单（`manifest`）；
   - 通过**受限内部运维通道**（非客户端、非公网 HTTP 触发；须在 `tilemoCleanup` 环境变量中配置至少 32 位的 `TILEMO_CLEANUP_ADMIN_SECRET`，并在请求载荷中传入匹配的 `adminSecret`）触发 `tilemoCleanup` 执行 `replayDeletionManifest`：
     ```json
     {
       "adminSecret": "<与服务端 TILEMO_CLEANUP_ADMIN_SECRET 一致的 32+ 位密钥>",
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
   - 确认返回 `ok: true`，并抽检已删除用户在 `identities`、`accounts`、`preferences`、`sessions`、`daily_stats` 中的记录数均为 **0**，且有效在网用户数据完好无损。
3. **明细核对与汇总重建**：如备份点存在明细与汇总不一致，对受影响账户执行 `rebuildDailyStats` 校对。
4. **隔离环境关键用例复测**：
   - 在隔离环境用测试账号逐项复测 **T02（并发开户唯一性）**、**T05（幂等防重复计数）**、**T09（跨账号与越权隔离）**、**T11（删除冻结与换代）**、**T13（已删除数据未复活与汇总一致）**，全部通过并留档。
5. **分阶段恢复服务**：
   - 切换或同步确认无误后，先关闭 `TILEMO_READS_AND_EXPORT_DISABLED` 开放只读核验；
   - 观察无异常后再关闭 `TILEMO_WRITES_DISABLED` 恢复写入，持续观察客户端待提交队列补交是否平稳收敛。
