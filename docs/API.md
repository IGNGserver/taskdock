# API 契约

兼容 API Base URL：`/api/v1`；TaskDock v2 Base URL：`/api/v2`。完整路径清单在 [openapi.json](openapi.json)。JSON 使用 camelCase；PostgreSQL BIGINT 的 `rank` 和同步 `seq` 使用十进制字符串。

## v2 资源

v2 不再把 Project/Inbox/category/priority 作为产品模型。`GET /api/v2/tree/children` 返回 Folder 与 Task 的混合直接子项：Folder 只是组织容器，没有 `status`/`completedAt` 生命周期或状态选择器；`aggregate` 只含由后代 Task 派生的 `todoCount/inProgressCount/doneCount/totalCount`。直接子项先按文件夹 rank/id 列出文件夹，再按 `IN_PROGRESS → TODO → DONE`、rank、id 列出任务。`POST /api/v2/tree/items/move` 使用 `baseVersion` 和前后锚点保护循环、目标父级以及并发排序冲突；Task 移动继续用 `expectedStatus` 校验任务状态分组，Folder 移动不需要也不校验状态（旧客户端附带的 legacy `expectedStatus` 会被忽略）。

目录分页：`GET /api/v2/tree/children?parentFolderId=root&limit=100`，`limit` 为 1–200；下一页携带响应的 `nextCursor`，末页为 `null`。游标绑定账户、父目录及账户版本；中途发生写入返回 HTTP 410 `SYNC_CURSOR_EXPIRED`，调用方应保留已展示内容并提供从第一页重新加载，不自动无限重试。排序键为分组（文件夹组 0，任务状态组 IN_PROGRESS/TODO/DONE 依次为 1/2/3）、整数 rank、类型（文件夹优先）、ID。游标格式已升级为 `d2`；前版排序键签发的 `d1` 游标即使账户 revision 未变化也会返回 HTTP 410 `SYNC_CURSOR_EXPIRED`，调用方必须从第一页重载而不能复用。未指定 `limit` 的旧客户端继续得到全部直接子项。

`GET /api/v2/tasks/{id}?view=summary` 只返回 `{ task }`，用于状态切换后保持当前行的位置，不读取备注或关系；省略 `view` 继续返回原有详情。

PostgreSQL 的目录、文件夹选择器及面包屑读取不调用全账户 `prepare()`，不读取备注、步骤或工作流关系；文件夹进度计数仍需扫描该目录下的活动后代，不能将一级分页当成后代扫描恒定开销。面包屑与内容独立加载。分页不推进全局同步游标；客户端只缓存精确页面成员，未完整 bootstrap 时不能据此构造未读取页或宣称全目录完整。完整本地投影使用独立的 `local.` 游标，绝不发送给服务器。

整树删除必须先 `POST /api/v2/folders/:id/delete-preview`，再把短时 `confirmationToken` 发送到 `DELETE /api/v2/folders/:id/tree`。预览返回将删除的文件夹、任务、备注、步骤、日程和流程关联计数，以及 `subtreeFingerprint`；fingerprint 变化或令牌过期时拒绝，不物理删除关联 Note、TaskStep、Placement、Workflow Membership 或父级引用。整树删除必须在线执行；离线客户端 fail-closed 并返回 `OFFLINE_TREE_DELETE_FORBIDDEN`，不允许排队执行不可恢复的删除。

批量顺延使用 `POST /api/v2/dates/:localDate/rollover`，只把该日期仍处于活动状态的 Placement 复制到次日，跳过已完成或已删除的任务；响应 `{ createdIds, skippedTaskIds, targetDate }`。撤销使用 `POST /api/v2/rollovers/undo`，body 传 `{ placementIds }`。该操作无服务端状态，可跨进程与重启使用；离线时不排队，直接 fail-closed。

`GET /api/v2/tasks?q=...` 支持按任务标题、引用 ID 或备注内容搜索。Task 详情通过 `GET /api/v2/tasks/:id` 聚合 Note、独立 TaskStep、Placement、Workflow Membership 和 Folder path；每个 Placement 同时返回可直接展示的 `timePoint` 日期/事件信息。日期与 Event/Placement 使用 `/time-points`、`/placements` v2 路由；Workflow、Stage、Membership 使用 `/workflows`、`/workflow-stages` 和 `/workflow-memberships`。同一 Task 可以加入多个 Workflow，但同一 Workflow 只能有一个活动 Membership。

v2 设置通过 `/api/v2/settings` 保存 `ROOT/RECENT_FOLDER` 目标；`GET /api/v2/status` 返回 `schemaVersion: 2`、支持的 API/sync 版本和 `minClientVersion`。v2 写入继续要求 `Idempotency-Key`、`X-Client-Id` 和适用的 `baseVersion`。

## 文件夹状态移除与兼容

- Folder 创建/更新只接受 `parentFolderId/title/baseVersion`；不要求、不保存，默认也不返回 `status`/`completedAt`。旧客户端在创建或重命名夹带 `status` 时按当前组织语义处理；仅携带废弃 `status` 的 `PATCH /folders/:id` 或 `folder.update` 会幂等确认成功但不改文件夹数据、版本、change feed 或同步游标，也不阻塞同批合法操作。
- **不新增数据库迁移，也不删除或改写旧字段**：既有 PostgreSQL/MySQL schema 的 folders `status`（默认 `TODO`）与 `completed_at`（可空）原样保留为兼容遗留数据；新代码的插入省略这两列（由既有默认值兼容创建目录），更新不触碰它们，读取/快照/目录查询不选择也不公开它们，且不再按它们排序或转换状态。旧同步快照中的 legacy 字段由新客户端忽略。
- 旧版 Android（请求头 `X-Client-Platform: android` 且未带 `X-TaskDock-Folder-Model: stateless-v1`）和旧版浏览器请求（带 `Sec-Fetch-Mode` 且未带新模型头）请求目录页时，服务端在响应中附带只读派生的兼容 `folder.status`/`aggregate.status` 供其解码/分组；新版 Android/Web、REST 默认响应与 MCP 均不包含这些字段，也不发送文件夹状态。

## 认证

首次部署由部署中枢执行 `docker compose --profile operations run --rm bootstrap`，服务端内部仍使用 `POST /bootstrap` 和 `BOOTSTRAP_TOKEN`，成功后永久关闭；Web 和 Android 客户端不提供初始化令牌输入。`POST /auth/login` 返回短时 access token；Web refresh token 是 `HttpOnly`、`SameSite=Lax` Cookie：使用 HTTPS 时还会带有 `Secure` 属性，使用 HTTP 时为了让 HTTP 外网地址可用而不带 `Secure`，但密码和会话信息会明文传输，页面会显示安全警告。原生容器应通过平台安全存储持有 refresh token。每次 refresh 都轮换 token，并把 365 天滑动不活动窗口重新计时；旧链重放会撤销该设备会话链。Web Cookie 同样按该窗口重设，但浏览器对持久 Cookie 有约 400 天上限。`DELETE /devices/{id}` 可撤销指定设备的全部会话，`GET /devices` 会标记 `current` 表示当前设备。

## 写入约定

所有写请求需要合法 UUID `Idempotency-Key` 和 `X-Client-Id`。更新/删除需要 body 中的 `baseVersion`。服务端重复接收相同 mutation 返回第一次结果，不重复创建 Task 或 Placement。冲突 HTTP 409，错误体固定为：

```json
{
  "code": "VERSION_CONFLICT",
  "message": "实体版本已变化",
  "requestId": "uuid",
  "details": { "server": {} }
}
```

程序只能依据稳定 `code` 分支，不能匹配 message。

## 关键语义

- `POST /placements`、`/placements/:id/copy` 和 rollover 只增加安排关系。
- `/placements/:id/move` 在一个 mutation 中建立目标并软删除来源。
- `/tasks/:id/duplicate` 才创建新的 Task、Note 和引用 ID。
- `POST /time-points/date` 对同一 Owner/localDate 幂等返回同一 Date TimePoint。
- Task status 全局生效，Event 的 `reachedAt` 独立。
- 普通列表默认排除 tombstone；任务搜索使用 `GET /api/v2/tasks?q=`，覆盖标题、引用 ID 和备注内容。

## 列表与分页

`GET /projects`、`GET /tasks`、`GET /time-points` 和
`GET /time-points/:id/placements` 返回统一形状：

```json
{
  "items": [],
  "nextCursor": "opaque-or-null"
}
```

`limit` 默认为 100，允许 1 至 500；传入 `cursor` 时服务端使用稳定的 keyset 顺序继续返回，不使用页码。游标是服务端生成的不透明 Base64URL 值，客户端不得解析或自行计算。Web repository 的 `requestAll()` 会按游标聚合页面，因此页面组件不会因 API 分页而丢失实体；离线读取直接使用本地完整缓存。

`GET /search/tasks` 仍是有结果上限的搜索接口（`limit` 默认为 100、最大 500），不提供跨请求的搜索游标。

`GET /sync/snapshot` 与列表接口不同：V1 返回一次数据库一致性快照和对应游标，客户端在一个 IndexedDB 事务中替换/合并本地实体。当前实现针对单 Owner V1 使用有界的完整快照；高容量分页快照属于 ADR 0001 记录的升级边界，不得用普通列表分页响应冒充同步快照。

## MCP 接入

除 REST API 外，TaskDock 在同一 origin 提供 Streamable HTTP MCP 端点 `/mcp` 与 OAuth 2.1 授权端点：

- `GET /.well-known/oauth-protected-resource`、`GET /.well-known/oauth-protected-resource/mcp`、`GET /.well-known/oauth-authorization-server`
- `GET /oauth/authorize`、`POST /oauth/authorize/login`、`POST /oauth/authorize/decision`
- `POST /oauth/register`（RFC 7591 DCR）、`POST /oauth/token`（授权码 + PKCE S256、刷新令牌）、`POST /oauth/revoke`（RFC 7009）
- `GET /api/v2/mcp/connections` 返回 `{ items, endpoint }`，`DELETE /api/v2/mcp/connections/:id` 撤销 MCP 连接
- `GET /api/v2/mcp/tokens` 返回 `{ items, endpoint }`，`POST /api/v2/mcp/tokens` 创建命名、可到期、可撤销、绑定当前 Owner 的 MCP 专用令牌（默认 `tasks:read`，可显式选 `tasks:read tasks:write`，有效期 1–365 天），`DELETE /api/v2/mcp/tokens/:id` 立即撤销；令牌明文只在创建响应的 `token` 字段出现一次，列表只返回元数据

MCP 访问令牌（OAuth 访问令牌和 MCP 专用令牌）只对 `/mcp` 有效，不等同于普通 TaskDock 登录令牌；专用令牌不能访问上述 REST 管理接口。scope 为 `tasks:read`/`tasks:write`。工具清单、OAuth 行为、专用令牌、私有 MCPHub 一次配置的适用范围、安全边界、harness/Gemini 配置和兼容矩阵见 [MCP 集成](MCP.md)。
