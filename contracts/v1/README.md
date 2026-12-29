# Tilemo 业务接口契约（v1）

本目录保存平台无关的纯数据契约定义、JSON Schema、统一错误码、内置方案校验表（v1）与全动作合成样例，供微信小程序、微信云开发后端及后续其他客户端共享同一业务语义。

## 文件说明

- `constants.json`：协议版本、存储命名空间（`tilemo:wx:v1`）、9 个动作列表、11 个统一错误码、内置方案校验表（v1）、分页默认与上限、每日目标范围及状态枚举。
- `envelope.schema.json`：统一请求信封 `{ v: 1, action, requestId, dataEpoch?, data }` 与统一响应信封 `{ ok, requestId, data | error }` 的 JSON Schema。
- `errors.schema.json`：统一错误码与错误体 JSON Schema。
- `actions.schema.json`：9 个业务动作（`account.open`、`account.resume`、`session.create`、`history.month`、`history.day`、`preferences.update`、`data.export`、`account.delete`、`deletion.status`）的请求/响应 JSON Schema。
- `fixtures/all-actions.json`：覆盖全部 9 个动作的纯合成请求/响应样例与典型错误样例（严禁包含任何真实用户数据、真实 AppID 或密钥）。
- `validator.js`：零依赖纯数据校验器，供自动化测试验证契约一致性与样例合法性。

## 关键约定

1. **禁止客户端传递身份或权威派生字段**：请求体不得携带 `openId`、`unionId`、`userId`、`nickname`、`goalGroups`、`dayKey`、`receivedAt`、`revision`、`stats`、`points` 等字段，身份与统计完全由服务端权威解析与计算。
2. **数据代次（`dataEpoch`）**：已开户动作（除 `account.open`、`account.resume`、`deletion.status` 外）必须携带当前 `dataEpoch`；代次失效返回 `STALE_EPOCH`，账户删除中返回 `ACCOUNT_DELETING`。
3. **幂等标识**：`requestId` 标识单次网络请求（重试可换）；`sessionId` 标识单次训练（重试不得更换）；`operationId` 标识删除操作。
4. **内置方案校验表（v1）**：
   - `plan_beginner`：完整次数 `10`
   - `plan_steady`：完整次数 `12`
   - `plan_advanced`：完整次数 `15`
   - `plan_quick`：完整次数 `8`
