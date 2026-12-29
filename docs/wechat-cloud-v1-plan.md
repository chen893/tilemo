# 今天提了么 · 微信小程序云开发改造（P0 工程差异核对与 P0–P4 实施清单）

> 本文档基于 `chen893/tilemo` 仓库 `main@6e5bda7` 实际源码核对，对照《今天提了么 · 微信小程序数据上云实施方案》（第 01–10 章及 T01–T13）整理工程差异、P0–P4 分阶段文件清单、验收映射及待真机/云环境补测项。
>
> **交付边界声明**：本期仅涉及微信小程序端（`apps/miniprogram`）、微信云开发后端（`cloud/`）、平台无关契约（`contracts/`）、小程序检查与云端测试（`tools/miniprogram-check/`、`cloud/tests/`）及相关文档。**严禁修改** Android、iOS、Web、鸿蒙（`apps/harmony` 等）及 `packages/`。空库首发，使用全新存储命名空间 `tilemo:wx:v1`，不读旧键、不导入旧数据、不做双写。

---

## 一、P0 工程差异核对（基于 `main@6e5bda7` 实查）

| 核对对象 | 仓库当前实现（`main@6e5bda7`） | 实施方案目标（第 01–10 章） | 差异与改造要点 | 计划阶段 |
|---|---|---|---|---|
| `apps/miniprogram/project.config.json` | `"appid": "touristappid"`，无 `cloudfunctionRoot`，忽略 `.workbuddy` | 使用正式 AppID 关联 CloudBase，区分测试/生产 EnvId，配置云函数目录 | 保留占位配置样板，不硬编码真实 AppID；接入前由管理员填入正式 AppID 并核对环境映射 | P2 / P4 |
| `apps/miniprogram/app.js` | `onLaunch` 直接实例化本地同步 `appStore.getStore()` 并清理旧 `tgm-data-*.json` | 启动仅准备本地方案与设备偏好；用户单独同意后再初始化对应云环境并调用 `account.open` / `account.resume` | 移除启动即建本地账本的假设，接入受控云初始化与前后台核验 | P2 |
| `apps/miniprogram/lib/store.js` | 使用 `tgm:settings`、`tgm:plans`、`tgm:streak`、`tgm:logIndex`、`tgm:log:*` 旧键；将账号偏好（`dailyGoalGroups`/`defaultPlanId`）与设备偏好（`theme`/`sound`/`haptics`/`dailyQuote`）混存 | 空库首发，统一使用 `tilemo:wx:v1` 前缀；仅本机保存设备偏好与按 `(env, userId, dataEpoch)` 隔离的待提交队列，不再维护本地权威训练库 | 拆离设备偏好存储与云端账号状态；废弃 `tgm:*` 读写，不做迁移与双写 | P2 / P3 |
| `apps/miniprogram/lib/store.js` 内置方案（**关键差异**） | `DEFAULT_PLANS` 定义：`plan_beginner`（10×1=10）、`plan_steady`（12×2=24）、`plan_advanced`（15×3=45）、`plan_quick`（8×1=8）；`Metro.finishAll` 按 `reps * sets` 上报 | 第 05 章与 v1 契约校验表：`plan_beginner`（10次）、`plan_steady`（12次）、`plan_advanced`（15次）、`plan_quick`（8次），均带 `planVersion: 1` | **P0/P1 后端与契约严格按 v1 校验表（10/12/15/8）实现**；P2 接入小程序时需统一 `DEFAULT_PLANS` 与 `planVersion: 1` 口径（确认 `plan_steady`/`plan_advanced` 单次提交组数或方案版本），避免前端上报 24/45 被后端拒绝 | P1（契约固定） / P2（前端对齐） |
| `apps/miniprogram/lib/core.js` | `recordSession` 按整天覆盖写本地 `tgm:log:YYYY-MM-DD`；`recomputeStreak` 修改本地 `tgm:streak`；`Metro` 同步触发 `onRecord` | 保留节拍状态机、日期展示与纯计算；训练明细逐条提交 `session.create`，统计与连续天数改由云端权威计算 | 移除 `recordSession` / `recomputeStreak` 的本地权威写入路径；训练开始时生成唯一 `sessionId` | P2 |
| `apps/miniprogram/utils/app-store.js` | 同步单例 `getStore()`，直接返回 `Store` | 改为可订阅异步状态层，集中管理加载态、错误态、切换账号/代次、刷新与迟到响应丢弃 | 避免把异步云请求塞进旧同步接口；切换用户或代次时立即清空内存视图 | P2 / P3 |
| `apps/miniprogram/components/player/player.js` | `onRecord` 同步写本地库并立刻判定里程碑；`sync` 同步读取 `appStore.getTodayProgress` | 训练结束先落盘单个待提交项（仅已确认身份）再发云请求；“完成训练”与“已保存到云端”分开提示；云端确认后再触发里程碑 | 改造 `onRecord` 幂等单次入队；关闭弹窗、返回首页、点分享不得二次建记录 | P2 |
| `apps/miniprogram/lib/share.js`（**口径差异**） | 第 63 行 `goalDone = today.sessions.length` 将部分训练也计入完成组数；第 64 行直接读 `settings.dailyGoalGroups` | 分享卡仅使用云端已确认统计，且完成组数与当日目标统一读 `daily_stats.completedCount` 与 `daily_stats.goalGroups` | P3 改造分享数据源，修正部分训练误计组数与当日目标快照不一致问题 | P3 |
| `apps/miniprogram/lib/backup.js` | 同步导出本地 `store.exportAll()` 为 `tgm-data-YYYY-MM-DD.json` | 改用云端 `data.export` 快照分页拉取全量已确认数据；存在未提交积压时先提示；分享结束或取消后删除临时文件 | 改造为分页异步导出与临时文件严格清理 | P3 |
| `apps/miniprogram/pages/{home,train,history,settings}` | 四页均同步读本地 `Store`；`settings.wxml` 第 97 行写有“数据保存在本机，只有你打开小程序时才会读取。”；无单独同意流、无待提交状态、无云端删除回执 | 四页改读云端状态，区分“尚无训练 / 加载中 / 读取失败”；新增单独同意弹窗（不预选）与“暂不开启（不记账体验）”；区分“清理本机缓存”与“撤回并删除云端记录”；同步更新隐私说明文案 | 完整改造四页交互、异常兜底、后台遮蔽隐私与文案替换 | P3 |
| `tools/miniprogram-check/` | `smoke.js`、`probe.js` 强依赖 `tgm:*` 本地存储与同步清空/备份断言；`player-canvas.js` 专注 Canvas 2D 渲染 | P0/P1 保持现有 `pnpm check:miniprogram` 全绿；P2/P3 替换旧本机存储断言并补充云状态/离线队列用例 | P0/P1 不破坏现有脚本；云端与契约测试独立放在 `cloud/tests/` | P0–P1（保留） / P2–P3（升级） |
| `package.json`（根目录） | 仅有 `check:miniprogram`，无契约与云函数测试命令 | 支持一键运行契约与云函数自动化合成测试，且不改动其他端构建 | 仅新增 `test:contracts`、`test:cloud`、`check:wechat-cloud` 脚本 | P0 / P1 |

---

## 二、P0–P4 实施文件清单

### P0：工程核对与平台无关契约（本 PR 已完成）
- `docs/wechat-cloud-v1-plan.md`：工程差异核对、P0–P4 实施清单与 T01–T13 验收映射。
- `contracts/v1/README.md`：v1 契约总览与版本演进规则。
- `contracts/v1/constants.json`：协议版本、存储命名空间 `tilemo:wx:v1`、11 个错误码、分页上限、内置方案 v1 校验表、目标范围、状态枚举。
- `contracts/v1/envelope.schema.json`：统一请求与响应信封 JSON Schema。
- `contracts/v1/errors.schema.json`：错误码与错误体 JSON Schema。
- `contracts/v1/actions.schema.json`：全部 9 个动作的请求/响应 JSON Schema。
- `contracts/v1/fixtures/all-actions.json`：全部 9 个动作的纯合成请求/响应样例与错误样例。
- `contracts/v1/validator.js`：零依赖契约与样例校验器。

### P1：微信云开发后端基础（本 PR 已完成）
- `cloud/config.example.json`：无密钥环境配置样板（AppID 白名单、EnvId 映射、同意版本、分页默认 30/上限 100 等）。
- `cloud/schema/README.md`：建库顺序、安全规则与 CloudBase 环境核对说明。
- `cloud/schema/collections.json`：6 个集合（`identities`、`accounts`、`preferences`、`sessions`、`daily_stats`、`deletion_jobs`）字段、确定性文档 ID、唯一键与索引规划。
- `cloud/schema/security-rules.json`：传统文档型云数据库安全规则（全部禁止客户端直接读写）。
- `cloud/functions/tilemoApi/`：独立可打包业务入口云函数（`package.json`、`index.js`、`config.js`、`src/constants.js`、`src/errors.js`、`src/logger.js`、`src/crypto.js`、`src/identity.js`、`src/validator.js`、`src/stats.js`、`src/repository/memory-db.js`、`src/repository/cloudbase-db.js`、`src/service.js`、`src/handler.js`）。
- `cloud/functions/tilemoCleanup/`：独立受限清理云函数（`package.json`、`index.js`、`src/cleanup.js`）。
- `cloud/tests/`：零依赖自动化合成测试套件（`contracts.test.js`、`identity-and-consent.test.js`、`sessions-and-stats.test.js`、`preferences-and-export.test.js`、`security-and-isolation.test.js`、`deletion-and-cleanup.test.js`、`transaction-resilience.test.js`）。
- `package.json`：仅新增 `test:contracts`、`test:cloud`、`check:wechat-cloud` 测试脚本。

### P2：小程序云服务层、单独同意与首次训练闭环（下一阶段）
- `apps/miniprogram/services/cloud.js`：固定 AppID/EnvId 映射校验、`wx.cloud.callFunction` 唯一出口与超时/退避封装。
- `apps/miniprogram/services/account.js`：单独同意流程、`account.open`、`account.resume`、切换账号/代次隔离。
- `apps/miniprogram/services/outbox.js`：基于 `tilemo:wx:v1` 命名空间且按 `(env, userId, dataEpoch)` 隔离的持久待提交队列。
- `apps/miniprogram/services/sessions.js`：单次训练提交、幂等重试与退避状态机。
- `apps/miniprogram/utils/app-store.js`：升级为异步可订阅状态层。
- `apps/miniprogram/components/player/player.js`：训练开始生成 `sessionId`，结束单次入队，云确认后触发里程碑；同步核对 `DEFAULT_PLANS` v1 次数口径。
- `apps/miniprogram/app.js`、`apps/miniprogram/project.config.json`：接入环境配置样板与前后台身份核验。

### P3：四页改造、偏好并发控制、分页导出与删除闭环（后续阶段）
- `apps/miniprogram/services/preferences.js`、`apps/miniprogram/services/history.js`、`apps/miniprogram/services/export.js`
- `apps/miniprogram/pages/home/*`：区分空状态/加载中/读取失败，展示云端今日进度、连续天数与默认方案。
- `apps/miniprogram/pages/train/*`：未同意体验提示与“开启云端记录”入口。
- `apps/miniprogram/pages/history/*`：按月拉取 `history.month`、按日分页 `history.day`，完整与部分训练分开展示，未提交项单列。
- `apps/miniprogram/pages/settings/*`：在线修改目标与默认方案（含 `VERSION_CONFLICT` 提示）、同步状态/待提交数展示、分页导出、区分清理缓存与撤回删除、更新隐私说明文案。
- `apps/miniprogram/lib/share.js`、`apps/miniprogram/lib/backup.js`、`apps/miniprogram/lib/store.js`：清理旧 `tgm:*` 本地权威库与不实文案，修正分享卡统计口径。

### P4：测试升级、云环境开通与双真机发布演练（最终阶段）
- `tools/miniprogram-check/`：升级 `smoke.js`/`probe.js` 适配云状态与 `tilemo:wx:v1`，新增断网/满存储/切后台遮蔽测试。
- 微信云开发测试环境与生产环境独立开通、建库建索引、配置安全规则、部署 `tilemoApi` 与 `tilemoCleanup`。
- 使用两部真机（iPhone + Android 微信）与两个测试微信账号完整执行 T01–T13 验收并留档。

---

## 三、T01–T13 验收映射与验证状态分级

> 严格区分三类状态：**本地合成已验证（P1）**、**待 P2/P3 客户端改造后本地验证**、**待真实 AppID / CloudBase / 双真机实测**。不伪造任何真机或云端实测结论。

| 编号 | 验收场景 | P1 本地合成测试覆盖情况 | 待 P2/P3 客户端改造 | 待真实 AppID / CloudBase / 真机补测 |
|---|---|---|---|---|
| **T01** | 新用户拒绝开启后完成训练 | **已覆盖后端侧**（`identity-and-consent.test.js`：未同意调用 `account.open` 返回 `CONSENT_REQUIRED` 且零落库；`account.resume` 只查不建） | 未开启时不发保存请求、允许本地节拍体验 | 真机冷启动拒绝同意后完成训练并核查云库零记录 |
| **T02** | 同一微信两台手机同时首次开启 | **已覆盖后端侧**（`identity-and-consent.test.js`：并发首次 `account.open` 通过事务冲突重试仅产生 1 条身份映射与 1 个账户） | 两台设备刷新可见云端记录 | 双真机同微信并发首次开户 + CloudBase 真实事务并发验证 |
| **T03** | 完成入门方案，关弹窗，再点分享 | **已覆盖后端侧**（`sessions-and-stats.test.js`：`plan_beginner` 10 次完整训练计 `completedCount +1`） | 关弹窗/分享不二次提交、分享卡读已确认统计 | 真机完整训练与分享卡片核对 |
| **T04** | 准备阶段退出，再练 3 次提前结束 | **已覆盖后端侧**（`sessions-and-stats.test.js`：0 次拒绝；3 次 `finished=false` 仅计 `partialCount +1`，不增 `completedCount`） | 准备阶段取消不发请求 | 真机准备退出与提前结束核对 |
| **T05** | 同日两设备各完成 1 组，重发首条 3 次，篡改同 ID 内容 | **已覆盖后端侧**（`sessions-and-stats.test.js`：3 次重放返回 `duplicate: true` 不重复计数；篡改返回 `ID_CONFLICT`；同日 2 条独立记录计 2 组） | 响应丢失自动按原 `sessionId` 重发 | 双真机断网丢包重发与 CloudBase 事务幂等实测 |
| **T06** | 训练中断网后结束，重启并联网；存储满不误报成功 | 后端已支持离线原 `endedAtMs`/`offsetMin` 补交与幂等去重 | **P2 重点**：`outbox` 持久化、满存储兜底提示、重启核验身份后补交 | 真机飞行模式训练、杀进程重启联网补交 |
| **T07** | 跨午夜结束、跨日补交、补齐连续天数 | **已覆盖后端侧**（`sessions-and-stats.test.js`：按 `endedAtMs + offsetMin` 算 `dayKey`、拒未来异常时间、跨月连续天数与补缺回算） | 首页/记录页展示云端连续天数 | 真机跨午夜与多日补交验证 |
| **T08** | 首条训练后改目标 3→5，另一设备提交旧版本 | **已覆盖后端侧**（`preferences-and-export.test.js`：首条锁定当日 `goalGroups=3`；改目标为 5 不改当日快照；旧 `expectedVersion` 返回 `VERSION_CONFLICT` 附最新偏好） | 设置页提示“今日仍按原目标”与冲突重试交互 | 双真机并发改设置实测 |
| **T09** | B 账号重放 A 的请求、游标或导出/删除凭证 | **已覆盖后端侧**（`security-and-isolation.test.js`：伪造 `userId`/`openId`、非白名单 AppID、跨账号重放分页游标/导出游标/删除回执凭证全部拒绝） | 切账号/后台遮蔽、丢弃迟到回包 | 双测试微信账号真机隔离实测 + CloudBase 客户端直连拒访实测 |
| **T10** | 多月多页导出，中途新增训练 | **已覆盖后端侧**（`preferences-and-export.test.js`：`data.export` 按 `snapshotRevision` 分页快照一致，新增训练不污染本次导出，不含身份映射与密钥） | 分页落盘导出与临时文件清理 | 真机多页导出与微信文件转发取消清理实测 |
| **T11** | A 删除，旧设备带旧队列重连，再重新开启 | **已覆盖后端侧**（`deletion-and-cleanup.test.js`：`account.delete` 立即冻结读写，旧 `dataEpoch` 永久失效，`tilemoCleanup` 分页可重入清理与失败重试，重开获得新 `userId` 与新 `dataEpoch`） | 收到 `STALE_EPOCH`/`ACCOUNT_DELETING` 立即停止上传并隔离旧队列 | 双真机删除、旧队列重连拦截与重新开户实测 |
| **T12** | 体验包误指生产、函数不可用、权限被拒 | 后端已具备 AppID 白名单校验与统一错误码 | **P2/P3 重点**：固定环境映射校验、故障降级提示与不清空记录 | 体验版/正式版环境隔离与故障降级演练 |
| **T13** | 清缓存重进、删除后备份恢复演练 | 后端删除清单与统计重建规则已固化 | **P3 重点**：区分“清理本机缓存”与“删除云端记录” | CloudBase 备份恢复演练（先重放删除清单再开放查询） |

---

## 四、受限于无真实 AppID / CloudBase 环境的待补测项

当前仓库无正式小程序 AppID、无已开通的腾讯云 CloudBase 环境与凭据，以下事项在接入真实环境后必须逐项实测并留档：
1. **CloudBase 环境模式与安全规则实测**：确认目标环境为传统文档型云数据库，验证客户端直连 6 个集合全部被安全规则拒绝（`read: false, write: false`）。
2. **真实 `wx-server-sdk` 事务并发与索引验证**：验证 `identities`、`sessions`、`daily_stats`、`deletion_jobs` 确定性文档 ID 在真实 CloudBase 事务下的并发写冲突、重试与整体回滚表现。
3. **云函数版本与身份上下文核对**：核对实际部署的云函数版本（V1/V2）中 `cloud.getWXContext()` 返回的 `APPID` / `OPENID` / `SOURCE` 字段，并确认 `tilemoCleanup` 仅可由定时触发器或受限内部管理通道触发。
4. **双真机双微信账号端到端验收**：使用 iPhone 与 Android 手机上的微信客户端及两个测试微信账号，完成 T01–T13 全部真机验收。
5. **隐私合规与运营前置条件**：正式上线前由运营主体确认服务主体、隐私联系渠道、保留周期、备份到期时间、删除处理时限与事前个人信息保护影响评估（PIA），并更新小程序隐私保护指引。
