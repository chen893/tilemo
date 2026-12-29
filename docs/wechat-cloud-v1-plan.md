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

## 二、P0–P4 实施文件清单与完成状态

| 阶段 | 核心交付范围 | 实施载体 | 当前状态 |
|---|---|---|---|
| **P0** | 工程差异核对、P0–P4 清单、`contracts/v1/` 平台无关契约与合成样例 | PR #2（本分支） | **已完成（自动化合成验证 100% 通过）** |
| **P1** | CloudBase 6 集合结构与禁直连安全规则、`tilemoApi` 9 动作、`tilemoCleanup` 受限清理与后端测试 | PR #2（本分支） | **已完成（自动化合成验证 100% 通过）** |
| **P2** | 小程序环境映射隔离、统一云服务层、持久化离线补交队列、`tgm:*` 剥离、播放器幂等提交 | PR #3（已审查通过） | **已完成（自动化合成验证 100% 通过）** |
| **P3** | 单独同意弹窗、四页全面接入云状态、在线偏好乐观锁、分页导出与清理、撤回删除与隐私指引 | PR #3（已审查通过） | **已完成（自动化合成验证 100% 通过）** |
| **P4** | 云端故障降级开关、明细重建汇总与备份删除清单重放、T12/T13 后端自动化测试、发布与回滚手册、T01–T13 全量覆盖矩阵 | PR #2（本分支） | **代码/测试/文档已完成；待真实 CloudBase/双真机补测** |

### P0：工程核对与平台无关契约（PR #2 已完成）
- `docs/wechat-cloud-v1-plan.md`：工程差异核对、P0–P4 实施清单与 T01–T13 全量验收覆盖矩阵。
- `contracts/v1/README.md`：v1 契约总览与版本演进规则。
- `contracts/v1/constants.json`：协议版本、存储命名空间 `tilemo:wx:v1`、11 个错误码、分页上限、内置方案 v1 校验表、目标范围、状态枚举。
- `contracts/v1/envelope.schema.json`：统一请求与响应信封 JSON Schema。
- `contracts/v1/errors.schema.json`：错误码与错误体 JSON Schema。
- `contracts/v1/actions.schema.json`：全部 9 个动作的请求/响应 JSON Schema。
- `contracts/v1/fixtures/all-actions.json`：全部 9 个动作的纯合成请求/响应样例与错误样例。
- `contracts/v1/validator.js`：零依赖契约与样例校验器。

### P1：微信云开发后端基础（PR #2 已完成）
- `cloud/config.example.json`：无密钥环境配置样板（AppID 白名单、EnvId 映射、同意版本、分页默认 30/上限 100、运行时故障降级开关等）。
- `cloud/schema/README.md`：建库顺序、安全规则与 CloudBase 环境核对说明。
- `cloud/schema/collections.json`：6 个集合（`identities`、`accounts`、`preferences`、`sessions`、`daily_stats`、`deletion_jobs`）字段、确定性文档 ID、唯一键与索引规划。
- `cloud/schema/security-rules.json`：传统文档型云数据库安全规则（全部禁止客户端直接读写）。
- `cloud/functions/tilemoApi/`：独立可打包业务入口云函数（`package.json`、`index.js`、`config.js`、`src/constants.js`、`src/errors.js`、`src/logger.js`、`src/crypto.js`、`src/identity.js`、`src/validator.js`、`src/stats.js`、`src/repository/memory-db.js`、`src/repository/cloudbase-db.js`、`src/service.js`、`src/handler.js`）。
- `cloud/functions/tilemoCleanup/`：独立受限清理与运维云函数（`package.json`、`index.js`、`src/cleanup.js`）。
- `cloud/tests/`：零依赖自动化合成测试套件（`contracts.test.js`、`identity-and-consent.test.js`、`sessions-and-stats.test.js`、`preferences-and-export.test.js`、`security-and-isolation.test.js`、`deletion-and-cleanup.test.js`、`transaction-resilience.test.js`、`degradation-and-recovery.test.js`）。
- `package.json`：仅新增 `test:contracts`、`test:cloud`、`check:wechat-cloud` 测试脚本。

### P2 + P3：微信小程序云服务层、四页改造与客户端测试（PR #3 已完成并通过审查）
- 云服务与隔离层：`apps/miniprogram/config/cloud-env.js`、`apps/miniprogram/services/{cloud,account,outbox,sessions,preferences}.js`、`apps/miniprogram/utils/app-store.js`。
- 单独同意、四页与分享/导出：`apps/miniprogram/lib/privacy.js`、`apps/miniprogram/components/consent-modal/*`、`apps/miniprogram/components/player/*`、`apps/miniprogram/pages/{home,train,history,settings}/*`、`apps/miniprogram/lib/{share,backup,store,core}.js`。
- 客户端自动化合成测试：`tools/miniprogram-check/{smoke,p2-cloud,p3-pages,probe,player-canvas}.js`。

### P4：故障降级、恢复演练、发布与回滚手册及全量验收汇总（PR #2 本次补齐）
- `cloud/functions/tilemoApi/{config.js,src/handler.js,src/service.js}` 与 `cloud/config.example.json`：补齐 `writesDisabled`（暂停写入但保留只读与独立删除通道）与 `readsAndExportDisabled`（极端串号应急隔离，暂停读取与导出并保留安全边界）运行时开关。
- `cloud/functions/tilemoCleanup/{index.js,src/cleanup.js}`：补齐仅服务端受限运维能力 `rebuildDailyStats`（按明细重建每日汇总、保留原 `goalGroups` 快照并事务校验 `accounts.revision`）与 `replayDeletionManifest`（备份恢复后先重放有效 `deletion_jobs` 清单防复活）。
- `cloud/tests/degradation-and-recovery.test.js`：补齐 T12（降级开关）与 T13（重建汇总 + 并发 `revision` 保护 + 备份恢复防复活）后端自动化合成测试。
- `docs/wechat-cloud-v1-release-and-rollback.md`：完整发布、环境隔离、隐私合规现场核对、监控与脱敏日志及故障恢复/回滚操作手册。

---

## 三、T01–T13 全量验收覆盖矩阵与质量汇总

### 3.1 自动化合成验证质量汇总（PR #2 + PR #3 联合统计）

| 验收指标 | 当前结果 | 说明 |
|---|---|---|
| **T01–T13 自动化合成覆盖数** | **13 / 13（100%）** | T01–T13 全部具备对应后端（`cloud/tests/`）或小程序端（`tools/miniprogram-check/`）自动化合成测试用例 |
| **重复计数用例失败数** | **0** | T05 幂等重放、`ID_CONFLICT`、事务冲突重试与客户端稳定 `sessionId` 用例全部通过 |
| **越权 / 跨账号用例失败数** | **0** | T09 身份伪造、非白名单 AppID、HTTP 来源、跨账号游标/回执重放、客户端直调 `tilemoCleanup`/运维方法全部被拒 |
| **本分支回归测试通过率** | **100%** | `pnpm check:wechat-cloud`（`pnpm check:miniprogram && pnpm test:cloud`）与 `pnpm test:contracts` 全量通过（0 失败） |
| **真实 CloudBase / 双真机实测** | **待实测补验** | 无真实正式 AppID 与线上云环境，**绝不伪造真机结果**；见第四章待补测清单 |

### 3.2 T01–T13 逐项验收覆盖矩阵

> 严格区分**自动化合成验证已通过（后端 `cloud/tests/` / 小程序 PR #3 `tools/miniprogram-check/`）**与**待真实 AppID / CloudBase / 双真机补测**。

| 编号 | 验收场景 | 后端自动化合成覆盖（PR #2 `cloud/tests/`） | 小程序自动化合成覆盖（PR #3 `tools/miniprogram-check/`） | 待真实 AppID / CloudBase / 双真机补测 |
|---|---|---|---|---|
| **T01** | 新用户拒绝开启后完成训练 | **已通过**（`identity-and-consent.test.js`：未同意调用 `account.open` 返回 `CONSENT_REQUIRED` 且零落库；`account.resume` 只查不建） | **已通过**（`p2-cloud.js`、`p3-pages.js`：同意弹窗绝不预选，暂不开启 0 云请求且可本地节拍体验） | 真机冷启动拒绝同意后完成训练并核查云库零记录 |
| **T02** | 同一微信两台手机同时首次开启 | **已通过**（`identity-and-consent.test.js`：并发首次 `account.open` 事务冲突重试仅产 1 条身份映射与 1 个账户） | **已通过**（`p2-cloud.js`：首次开启与换机恢复流程） | 双真机同微信并发首次开户 + CloudBase 真实事务并发验证 |
| **T03** | 完成入门方案，关弹窗，再点分享 | **已通过**（`sessions-and-stats.test.js`：`plan_beginner` 10 次完整训练计 `completedCount +1`） | **已通过**（`p2-cloud.js`、`p3-pages.js`、`smoke.js`：单次提交不重复、云确认后触发里程碑、分享卡读已确认统计） | 真机完整训练与分享卡片核对 |
| **T04** | 准备阶段退出，再练 3 次提前结束 | **已通过**（`sessions-and-stats.test.js`：0 次拒绝；3 次 `finished=false` 仅计 `partialCount +1`，不增 `completedCount`） | **已通过**（`p2-cloud.js`、`p3-pages.js`：准备退出不发请求；部分训练热力图标「练过」不标达标） | 真机准备退出与提前结束核对 |
| **T05** | 同日两设备各完成 1 组，重发首条 3 次，篡改同 ID 内容 | **已通过**（`sessions-and-stats.test.js`、`transaction-resilience.test.js`：3 次重放 `duplicate: true` 不重复计数；篡改返回 `ID_CONFLICT`；并发冲突重试不重复计数） | **已通过**（`p2-cloud.js`：稳定 `sessionId` 复用、`ID_CONFLICT` 不自动换 ID） | 双真机断网丢包重发与 CloudBase 事务幂等实测 |
| **T06** | 训练中断网后结束，重启并联网；存储满不误报成功 | **已通过（服务端补交口径）**（`sessions-and-stats.test.js`：支持离线原 `endedAtMs`/`offsetMin` 补交与幂等去重） | **已通过**（`p2-cloud.js`：`outbox` 按 `(env, accountId, dataEpoch)` 持久化、满存储降级防误报、重启核验身份后补交） | 真机飞行模式训练、杀进程重启联网补交 |
| **T07** | 跨午夜结束、跨日补交、补齐连续天数 | **已通过**（`sessions-and-stats.test.js`：按 `endedAtMs + offsetMin` 算 `dayKey`、拒未来异常时间、跨月连续天数与补缺回算） | **已通过**（`p2-cloud.js`、`p3-pages.js`：首页与记录页展示云端连续天数） | 真机跨午夜与多日补交验证 |
| **T08** | 首条训练后改目标 3→5，另一设备提交旧版本 | **已通过**（`preferences-and-export.test.js`：首条锁定当日 `goalGroups=3`；改目标不改当日快照；旧 `expectedVersion` 返回 `VERSION_CONFLICT` 附最新偏好） | **已通过**（`p3-pages.js`：提示「今日仍按原目标，下一训练日生效」、`VERSION_CONFLICT` 冲突面板、三处统一读快照） | 双真机并发改设置实测 |
| **T09** | B 账号重放 A 的请求、游标或导出/删除凭证 | **已通过**（`security-and-isolation.test.js`：伪造字段、非白名单 AppID、HTTP 来源、跨账号重放游标/回执、客户端直调 `tilemoCleanup` 全部拒绝；日志脱敏） | **已通过**（`p2-cloud.js`、`p3-pages.js`：切账号清内存、丢弃迟到回包、`onHide` 隐私遮蔽） | 双测试微信账号真机隔离实测 + CloudBase 客户端直连拒访实测 |
| **T10** | 多月多页导出，中途新增训练 | **已通过**（`preferences-and-export.test.js`：`data.export` 按 `snapshotRevision` 快照分页一致，不含身份映射与密钥） | **已通过**（`p3-pages.js`：多页快照导出、超容量分卷、待提交提示、发送/取消后立删临时文件） | 真机多页导出与微信文件转发取消清理实测 |
| **T11** | A 删除，旧设备带旧队列重连，再重新开启 | **已通过**（`deletion-and-cleanup.test.js`：`account.delete` 立即冻结、旧 `dataEpoch` 永久失效、`tilemoCleanup` 分页可重入与重试、重开获新 `userId`/`dataEpoch`） | **已通过**（`p2-cloud.js`、`p3-pages.js`：离线待删意向不宣告成功、联网核验优先办理、收到 `STALE_EPOCH`/`ACCOUNT_DELETING` 隔离旧队列） | 双真机删除、旧队列重连拦截与重新开户实测 |
| **T12** | 体验包误指生产、函数不可用、权限被拒、故障降级开关 | **已通过**（`degradation-and-recovery.test.js`、`contracts.test.js`、`security-and-isolation.test.js`：`writesDisabled` 拒写保只读与独立删除；`readsAndExportDisabled` 阻断读写导出并保留安全边界；AppID 白名单校验） | **已通过**（`p2-cloud.js`、`p3-pages.js`：固定环境映射错配拦截返回 `FORBIDDEN`、查询失败不显示 `0` 且保留上次会话视图） | 体验版/正式版真实环境隔离与云函数降级开关切换演练 |
| **T13** | 清缓存重进、明细重建汇总、删除后备份恢复演练 | **已通过**（`degradation-and-recovery.test.js`：`rebuildDailyStats` 精准重建汇总、保留原 `goalGroups` 快照并事务校验 `accounts.revision`；`replayDeletionManifest` 彻底清除备份复活数据、零 `identities` 残留且不影响有效用户） | **已通过**（`p3-pages.js`：清理本机缓存不删云端与待提交项、区分三类清理入口） | CloudBase 隔离环境备份恢复先重放删除清单并复测 T02/T05/T09/T11/T13 |

---

## 四、待真实 AppID / CloudBase / 双真机实测补验清单

当前仓库无正式小程序 AppID、无已开通的腾讯云 CloudBase 环境与凭据，以下事项在接入真实环境后必须逐项实测并留档（详细操作与核对表见 [`docs/wechat-cloud-v1-release-and-rollback.md`](./wechat-cloud-v1-release-and-rollback.md)）：
1. **CloudBase 环境模式与安全规则实测**：确认目标环境为传统文档型云数据库，验证客户端直连 6 个集合全部被安全规则拒绝（`read: false, write: false`）。
2. **真实 `wx-server-sdk` 事务并发与索引验证**：验证 `identities`、`sessions`、`daily_stats`、`deletion_jobs` 确定性文档 ID 在真实 CloudBase 事务下的并发写冲突、重试与整体回滚表现。
3. **云函数版本与身份上下文核对**：核对实际部署的云函数版本（V1/V2）中 `cloud.getWXContext()` 返回的 `APPID` / `OPENID` / `SOURCE` 字段，确认 `tilemoCleanup` 仅可由定时触发器或受限内部运维通道触发，并演练 `TILEMO_WRITES_DISABLED` / `TILEMO_READS_AND_EXPORT_DISABLED` 实时切换。
4. **双真机（iOS + Android 微信）双测试账号端到端验收**：在真实微信运行时完成 T01–T13 全量验收（重点含 T06 飞行模式/满存储、T10 大体积分卷导出取消清理、T11 离线撤回删除联网优先办理、T12 体验包环境隔离与降级提示）。
5. **隔离环境备份恢复演练**：在独立隔离环境实操 CloudBase 备份恢复，按手册先执行 `replayDeletionManifest` 再复测 T02/T05/T09/T11/T13 并留档。
6. **隐私合规与运营前置条件**：由运营主体现场填写并核实服务主体、隐私联系渠道、受托处理范围、未成年人策略、保留周期、删除时限、备份到期时间与 PIA 评估留档，更新小程序隐私保护指引并通过微信审核。
