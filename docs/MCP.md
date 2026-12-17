# TaskDock MCP

TaskDock 提供一套通用任务管理 MCP：用户用自然语言让 AI 查找、查看、新建、编辑、安排、完成/重开自己的任务。同一套工具层同时服务于：

- 远程 Streamable HTTP MCP：`https://<TaskDock>/mcp`，给支持自定义远程 MCP 的网页聊天（明确目标：Gemini 网页版）与支持远程 OAuth 的本地 harness；
- 本地 stdio MCP：`taskdock-mcp` CLI 作为 stdio ↔ TaskDock 远程 MCP 的桥接器，覆盖只支持 stdio 的本地 harness。

任务写入复用 TaskDock v2 的领域语义、Owner 隔离、mutation receipt 幂等和 change feed：MCP 新建/修改的任务会出现在 TaskDock 网页与 Android 的同步数据里，不另开一套数据路径。

## 架构

```
本地 stdio harness ──stdio──▶ apps/mcp CLI 桥接器 ──Streamable HTTP + OAuth──┐
远程 MCP harness / Gemini 网页 ──────────── Streamable HTTP + OAuth ────────┤
                                                                            ▼
                                                              TaskDock Fastify `/mcp`
                                                                  │ 校验范围/连接
                                                                  ▼
                                                    `@devtodo/mcp` 工具层（共享）
                                                                  │ TreeMcpBackend
                                                                  ▼
                                             `V2TreeStore.applyMutationIdempotent` / 读取投影
                                                                  │
                                                                  ▼
                                                         TaskDock 数据库与 change feed
```

- `packages/mcp`（`@devtodo/mcp`）：工具定义、Zod 严格参数校验、scope 标注、幂等 mutation 生成，以及只依赖 Owner 参数的 `TaskDockMcpBackend` 端口。
- `apps/api/src/mcp/`：Fastify 路由、OAuth 2.1 授权服务器、JWT 访问令牌验证、连接管理，以及把 `TaskDockMcpBackend` 适配到 `V2TreeStore` 的实现。
- `apps/mcp`（`@devtodo/mcp-cli`，bin `taskdock-mcp`）：本地 OAuth 登录（PKCE + 本机回环回调）、0600 配置存储、自动刷新令牌和 stdio 桥接。
- `apps/api/src/store.ts` / `sql-store.ts` + `packages/database/migrations/{postgres,mysql}/0014_mcp_oauth.sql`：OAuth 客户端、连接、授权码、刷新令牌与脱敏审计事件。

## 工具与 TaskDock v2 语义

| 工具名              | 所需 scope    | 用途                                                              |
| ------------------- | ------------- | ----------------------------------------------------------------- |
| `list_folders`      | `tasks:read`  | 查看目录树中的文件夹（v2 的项目分组）                             |
| `search_tasks`      | `tasks:read`  | 按标题、`TASK-n` 编号或笔记内容查找任务，可按文件夹子树/状态过滤  |
| `get_task`          | `tasks:read`  | 读取任务详情：笔记、步骤、日期/事件安排、流程成员关系、文件夹路径 |
| `list_time_points`  | `tasks:read`  | 列出日期（DATE）与事件（EVENT）时间点                             |
| `create_task`       | `tasks:write` | 新建任务，可同时放入文件夹并安排到一个日期/时间点                 |
| `update_task`       | `tasks:write` | 改标题和状态；`DONE` 完成，`TODO`/`IN_PROGRESS` 重开              |
| `update_task_note`  | `tasks:write` | 覆盖任务的 Markdown 笔记（需要 `note.version`）                   |
| `add_task_step`     | `tasks:write` | 给任务加执行步骤                                                  |
| `update_task_step`  | `tasks:write` | 改步骤标题、Markdown 或状态                                       |
| `create_folder`     | `tasks:write` | 新建文件夹（可指定父文件夹和显式状态）                            |
| `move_task`         | `tasks:write` | 把任务移到另一个文件夹或根目录                                    |
| `create_time_point` | `tasks:write` | 新建日期或命名事件时间点                                          |
| `schedule_task`     | `tasks:write` | 把任务安排到日期（自动创建/复用日期点）或已有时间点               |
| `unschedule_task`   | `tasks:write` | 移除一条任务安排，不删除任务本体                                  |

固定行为：

- **没有永久删除、整树删除、批量删除/批量顺延工具**。`unschedule_task` 只移除一条安排，可重新 `schedule_task`；任务/笔记/步骤/文件夹不提供删除工具。
- **字段按 TaskDock v2 现有模型处理**：
  - “项目”对应文件夹树（`folderId` / `create_folder` / `move_task`）；
  - “优先级”在 v2 不存在，不提供也不接受 `priority` 等字段；所有输入 schema 都是 strict，AI 传入未知字段会得到校验错误，不会静默忽略；
  - “截止提醒”只能是日期/事件安排（Placement）加上任务状态，TaskDock 没有提醒/通知调度器，因此不提供 `dueDate`/`reminder` 字段；
  - “重复任务”在 v2 不存在，不提供 `recurrence` 字段；需要多个日期时由调用方多次 `schedule_task`；
  - 流程（Workflow）只在 `get_task.workflowMemberships` 中只读展示，不在本轮提供流程变更工具。
- 写入编辑需要当前 `baseVersion`（`task.version`；笔记用 `note.version`；步骤用 `step.version`；安排移除用 `placement.version`）。版本冲突按 TaskDock 现有 `VERSION_CONFLICT` 返回。
- **写入重试幂等**：每次写工具都可带 `idempotencyKey`（任意短字符串）。网关/客户端重试同一调用时复用同一个 key，工具层用连接 ID + 工具名 + key 生成稳定 mutation ID，经 `applyMutationIdempotent` 的 receipt 去重；同 key 重试新建任务返回第一次的 `task.id`/`referenceId`，不会重复创建。故意新建另一条任务应换新 key。未提供 key 时后端仍按随机 ID 正常写入，但不保证跨重试去重。
- 返回内容为 JSON 文本；错误结果为 `isError: true` 和稳定的 `{error:{code,message,details?}}`（未知内部错误统一返回 `INTERNAL_ERROR`，不泄露内部细节）。

## 远程 MCP 与 OAuth 2.1

生产端点是 `MCP_PUBLIC_ORIGIN`（默认 `APP_ORIGIN`，必须是裸 origin）下的 `/mcp`。OAuth 端点同源：

- `GET /.well-known/oauth-protected-resource`、`GET /.well-known/oauth-protected-resource/mcp`：RFC 9728 受保护资源元数据，`resource` 为 `https://host/mcp`，`authorization_servers` 为同源 issuer，`scopes_supported` 为 `tasks:read tasks:write`。
- `GET /.well-known/oauth-authorization-server`：RFC 8414 / OAuth 2.1 授权服务器元数据，包含 `authorization_endpoint`、`token_endpoint`、`registration_endpoint`、`revocation_endpoint`、`response_types_supported: ["code"]`、`grant_types_supported: ["authorization_code","refresh_token"]`、`code_challenge_methods_supported: ["S256"]`、`authorization_response_iss_parameter_supported: true`、`token_endpoint_auth_methods_supported: ["none","client_secret_basic","client_secret_post"]`。Gemini 文档要求即使支持 CIMD 也必须提供 `registration_endpoint`，本实现固定提供 DCR（`client_id_metadata_document_supported: false`）。
- `POST /oauth/register`：RFC 7591 动态客户端注册。回调地址只允许 HTTPS 或 HTTP `localhost`/`127.0.0.1`/`[::1]`，拒绝 fragment、userinfo 和自定义 scheme；接受 Gemini 的 `https://oauth-redirect.googleusercontent.com/r/*` 形态。支持 `token_endpoint_auth_method` 为 `none`（公共客户端）或 `client_secret_basic`/`client_secret_post`（机密客户端，返回 `client_secret`）；未指定时按 RFC 7591 默认 `client_secret_basic`。客户端密钥只保存 SHA-256 哈希。
- `GET /oauth/authorize`：先校验 client、精确匹配已注册的 `redirect_uri`、`response_type=code`、PKCE S256 和 `resource`，再显示 TaskDock 登录页（复用现有用户名/密码校验与 Argon2；登录尝试按 `AUTH_LOGIN_RATE_LIMIT` 每 15 分钟限流）和授权同意页。页面只显示客户端名、完整回调地址、请求的 scope 与账户名；密码不交给 MCP 客户端。登录成功设置短期 HttpOnly/SameSite=Lax/Path=/oauth 的签名会话 cookie 和 CSRF cookie（HTTPS 时带 Secure），同意后跳到回调地址并附带 `code`、`state` 和 `iss`。
- `POST /oauth/token`：支持表单编码的 `authorization_code`（必须带匹配 PKCE 的 `code_verifier`）和 `refresh_token`。授权码 120 秒、一次性、只保存哈希；重复使用会记录审计并拒绝。访问令牌是 HMAC-SHA256 JWT，`iss` 为 MCP origin、`aud` 为规范 `/mcp` resource、`sub` 为 Owner、带 `client_id`/`connection_id`/`scope`，默认 900 秒有效（`MCP_ACCESS_TOKEN_TTL_SECONDS`）。刷新令牌默认 30 天滑动（`MCP_REFRESH_TOKEN_TTL_DAYS`），只保存哈希：
  - 公共客户端（`token_endpoint_auth_method=none`）：按 MCP 安全要求每次刷新轮换刷新令牌；旧刷新令牌被重放时撤销该连接及其全部令牌。
  - 机密客户端（`client_secret_basic`/`client_secret_post`）：刷新时返回同一刷新令牌并延长过期时间（Google Persistent Linking 推荐做法）。
- `POST /oauth/revoke`：RFC 7009，校验客户端归属；撤销刷新令牌或访问令牌所属连接，随后旧访问令牌与刷新令牌立即失效。
- `/mcp` 资源端点：只接受本服务签发的 MCP 访问令牌（普通 TaskDock 登录 JWT 因 `tokenType` 不同不能互相冒用）；缺失/无效令牌返回 401 并带 `WWW-Authenticate: Bearer ... resource_metadata`；令牌缺少工具所需 scope 时返回 403 `insufficient_scope` 并带 `scope` 与 `resource_metadata`。按 MCP 官方 TypeScript SDK 的 `createMcpHandler` 提供 Streamable HTTP，同时支持 2026-07-28 逐请求元数据模式和 2025 时代 `initialize` 的 legacy 无状态回退。带 `Origin` 头时必须命中 `APP_ORIGIN`/`MCP_PUBLIC_ORIGIN`/`CORS_ALLOWED_ORIGINS` 之一，否则 403。
- **HTTPS 要求**：生产环境（`NODE_ENV=production`）如果 `MCP_PUBLIC_ORIGIN`/`APP_ORIGIN` 不是 HTTPS，所有 MCP/OAuth/`.well-known` 路由返回 503 `MCP_REQUIRES_HTTPS`，不会降级到明文；开发/本机回环 HTTP 可用于测试。反向代理必须把 `/.well-known/`、`/oauth/`、`/mcp` 原样转发到 API（现有 `infra/caddy/Caddyfile` 是整站代理，满足）。
- **scope 最少权限**：`tasks:read` 只允许 4 个只读工具，`tasks:write` 只允许写工具。客户端省略 `scope` 时默认只授权 `tasks:read`（不会默默授予写权限）。写工具没有删除能力。
- **连接撤销**：TaskDock 网页端 `设置 → MCP 连接` 显示当前账户的活跃连接、客户端名、scope、最近使用时间与 MCP 地址，并可撤销；对应接口 `GET /api/v2/mcp/connections`（返回 `{items, endpoint}`）和 `DELETE /api/v2/mcp/connections/:id`（用普通网页登录令牌鉴权，只允许操作当前 Owner 的连接）。撤销同时失效该连接的访问令牌和全部刷新令牌。Gemini 侧也可在 Connected Apps 设置中断开/取消链接。
- **审计**：`mcp_audit_events` 只记录 `owner_id`、`client_id`、`connection_id`、事件名（如 `oauth.authorization_approved`、`oauth.token_issued`、`oauth.connection_revoked`、`mcp.tool_call`）、工具名、结果、请求 ID 与时间；不记录密码、授权码、访问/刷新令牌、客户端密钥、任务标题、笔记正文、工具参数或工具返回值。结构化日志同样只输出这些字段；URL 日志脱敏额外覆盖 `code`/`client_secret`/`password`。敏感凭据只存哈希，令牌和授权码不出现在日志/审计/数据库明文中。
- **账户隔离**：所有连接绑定创建它的 Owner；工具后端每个方法都显式接收该 Owner 并走现有 Owner-scoped 查询/写入，不同账户看不到、改不了对方的任务/文件夹/安排。TaskDock 是单 Owner 产品，但这一隔离在存储和适配层按多 Owner 正确实现并有测试覆盖。

### 环境变量

| 变量                                                                                                                                                              | 默认         | 说明                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------- |
| `MCP_ENABLED`                                                                                                                                                     | `true`       | 设为 `false` 关闭 `/mcp`、`/oauth/*`、`.well-known` 路由注册                                         |
| `MCP_PUBLIC_ORIGIN`                                                                                                                                               | `APP_ORIGIN` | MCP 规范 origin，用于 issuer、resource、令牌 aud 与页面链接；必须是裸 HTTP(S) origin，生产要求 HTTPS |
| `MCP_ACCESS_TOKEN_TTL_SECONDS`                                                                                                                                    | `900`        | 访问令牌有效期（60–86400）                                                                           |
| `MCP_REFRESH_TOKEN_TTL_DAYS`                                                                                                                                      | `30`         | 刷新令牌滑动有效期（1–3650）                                                                         |
| `MCP_ENABLED`、`MCP_PUBLIC_ORIGIN` 与两个 TTL 变量已透传到 `compose.yaml`、`compose.mysql.yaml`、`compose.external-db.yaml` 的 `app`/`migrate`/`bootstrap` 环境。 |

CORS：远程 MCP 客户端通常由服务端发起请求，不需要浏览器 CORS；如果使用浏览器内 MCP 客户端，请把其 origin 加入 `CORS_ALLOWED_ORIGINS`。`/.well-known` 元数据响应带 `Access-Control-Allow-Origin: *` 以便发现。

### 数据库迁移

- PostgreSQL：`packages/database/migrations/postgres/0014_mcp_oauth.sql`，只新增 `mcp_oauth_clients`、`mcp_connections`、`mcp_auth_codes`、`mcp_refresh_tokens`、`mcp_audit_events` 五张表与索引，不改动任务/笔记/时间点/安排/流程存量表，不需要回填存量数据。
- MySQL：`packages/database/migrations/mysql/0014_mcp_oauth.sql`，同名表，`JSON` 替代 `jsonb`、`DATETIME(6)` 替代 `TIMESTAMPTZ`、UUID 用 `CHAR(36)`，外键与索引与 PostgreSQL 对齐。注意 MySQL 的合并基线仍是 `0013_baseline.sql`，新迁移以编号 `0014` 单独追加，已有 MySQL 实例可增量执行；新空库会依次执行 0013 基线与 0014。
- 迁移测试的基线识别改为按 `baseline` 文件名定位，避免新增后续版本时误把第一个文件名当基线；PostgreSQL/MySQL 表集合与后续版本集合仍做一致性检查。

## 本地 stdio 桥接 CLI

仓库尚未发布 npm 包；请在 TaskDock 源码检出中构建后按绝对路径使用：

```bash
pnpm install
pnpm --filter @devtodo/mcp-cli build
node /ABS/PATH/taskdock/apps/mcp/dist/cli.js login --url https://taskdock.example.com/mcp
node /ABS/PATH/taskdock/apps/mcp/dist/cli.js status
node /ABS/PATH/taskdock/apps/mcp/dist/cli.js logout
```

- `login`：发现受保护资源与授权服务器元数据，校验 issuer/resource/PKCE S256，动态注册公共客户端（`application_type=native`、`token_endpoint_auth_method=none`），打开浏览器完成 TaskDock 登录/同意，本机回调为随机端口的 `http://127.0.0.1:<port>/callback`，用 PKCE 换取令牌。`--no-browser` 只打印授权 URL，不打开浏览器（用于无图形环境/测试）。
- 配置文件默认 `$XDG_CONFIG_HOME/taskdock-mcp/config.json` 或 `~/.config/taskdock-mcp/config.json`，可用 `TASKDOCK_MCP_CONFIG` 指定；文件权限强制 `0600`，目录 `0700`，只保存 OAuth 客户端信息、issuer/resource、刷新令牌与访问令牌，不保存 TaskDock 密码或长期管理员密钥。`status` 不显示令牌。
- `stdio`（默认子命令）：读取配置，向保存的远程 `/mcp` 建立 Streamable HTTP 连接，令牌临近过期或收到 401 时自动刷新并写回配置；然后启动本地 stdio MCP 服务器，用远端 `tools/list` 的工具定义转发所有工具调用。本地客户端使用 2025 `initialize` 或 2026-07-28 逐请求协议都会由 `serveStdio` 自动服务；stdout 只输出 MCP 协议数据，诊断写 stderr。
- `logout`：调用远端 `/oauth/revoke` 撤销刷新令牌（服务器同时撤销该连接的全部令牌）并删除本地配置文件。
- 令牌失效/连接被撤销时，CLI 会提示重新 `login`；也可以直接在 TaskDock 网页端撤销连接。不要把配置、授权 URL 中的 `code` 或令牌贴进 issue/聊天。

## 配置文档（代表性 harness 与 Gemini）

以下配置模板中路径按你的检出与用户目录替换。**所有 harness 都不需要 TaskDock 密码或长期管理员密钥**：支持远程 OAuth 的 harness 直接连 `/mcp`；只支持 stdio 的 harness 通过上面已登录的 `taskdock-mcp stdio` 桥接。

### DSH

DSH `@deepseek-ai/dsh-mcp-client` 的 `streamable-http` 配置只支持静态 `headers`，不提供交互式 OAuth，因此推荐用 stdio 桥接。在 profile patch（`$DSH_HOME/profiles/<profile>/cordis.patch.yml`）或单独 `--patch` 文件加入：

```yaml
- insert:
    - id: mcp-taskdock
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: taskdock
        transport: stdio
        command: node
        args:
          - /ABS/PATH/taskdock/apps/mcp/dist/cli.js
          - stdio
        env:
          TASKDOCK_MCP_CONFIG: /home/you/.config/taskdock-mcp/config.json
        cwd: !!js process.cwd()
        toolCallTimeoutMs: 120000
```

工具会以 `mcp__taskdock__<tool>` 出现。若你确曾把短期 OAuth 访问令牌手工放进静态 `headers.Authorization`，也可以配置 `transport: streamable-http` + `url: https://taskdock.example.com/mcp`，但令牌过期/撤销后需要重新更新，不推荐。DSH 无头环境下先在终端运行 `login` 或 `login --no-browser` 完成浏览器 OAuth。

### Codex

Codex 的 Streamable HTTP MCP 默认尝试 OAuth（`auth = "oauth"`），可直接走 TaskDock 的 DCR + PKCE：

```toml
[mcp_servers.taskdock]
url = "https://taskdock.example.com/mcp"
```

然后按 Codex 提示完成 `codex mcp login taskdock`（或通过 UI 的 Authenticate）并在浏览器登录 TaskDock。只用 stdio 的配置：

```toml
[mcp_servers.taskdock]
command = "node"
args = ["/ABS/PATH/taskdock/apps/mcp/dist/cli.js", "stdio"]
```

Codex 的 `~/.codex/config.toml` 或受信任项目的 `.codex/config.toml` 均可。示例不包含任何 `bearer_token_env_var`/固定头，避免长期密钥。

### OpenCode

本机 OpenCode 1.18.18 的 V2 配置把服务器放在 `mcp.servers` 下，远程默认 OAuth；可用命令 `opencode mcp add taskdock --url https://taskdock.example.com/mcp`，然后在会话中运行 `/mcps` 选择 `taskdock` 登录，或手写：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "taskdock": {
        "type": "remote",
        "url": "https://taskdock.example.com/mcp",
        "protocol": "auto",
      },
    },
  },
}
```

只想要本地 stdio 时：

```jsonc
{
  "mcp": {
    "servers": {
      "taskdock": {
        "type": "local",
        "command": ["node", "/ABS/PATH/taskdock/apps/mcp/dist/cli.js", "stdio"],
        "environment": {
          "TASKDOCK_MCP_CONFIG": "/home/you/.config/taskdock-mcp/config.json",
        },
        "protocol": "auto",
      },
    },
  },
}
```

旧版 OpenCode 若仍用顶层 `mcp.<name>` 结构，请以实际版本 schema 为准升级到 `mcp.servers`。

### 其他本地 stdio 客户端（Claude Desktop 等）

通用 `mcpServers` JSON 形态：

```json
{
  "mcpServers": {
    "taskdock": {
      "command": "node",
      "args": ["/ABS/PATH/taskdock/apps/mcp/dist/cli.js", "stdio"],
      "env": {
        "TASKDOCK_MCP_CONFIG": "/home/you/.config/taskdock-mcp/config.json"
      }
    }
  }
}
```

先在同一台机器上执行 `login`（配置路径保持一致），客户端只启动 stdio 进程，不接触 TaskDock 密码。若宿主支持远程 OAuth，优先直接填 `https://taskdock.example.com/mcp`。

### Gemini 网页版

官方帮助要求（<https://support.google.com/gemini/answer/17209137>）：18 岁以上、美国地区、个人 Google 账户、开启 History、目前仅英文界面的 `gemini.google.com` Connected Apps 自定义 app 入口。连接方式：

1. 先确保 TaskDock 通过公网 HTTPS 暴露（例如 `https://taskdock.example.com`，`APP_ORIGIN`/`MCP_PUBLIC_ORIGIN` 都是该 origin），并且 `https://taskdock.example.com/.well-known/oauth-authorization-server` 返回 200 JSON。
2. 在 Gemini 网页 `Settings → Connected Apps → Custom apps` 填入 `https://taskdock.example.com/mcp`。
3. Gemini 通过发现文档读取 `registration_endpoint`，走动态客户端注册和授权码 + PKCE；打开的 TaskDock 页面要求登录账户并同意 scope。同意后该连接出现在 TaskDock `设置 → MCP 连接`。
4. 之后用 `@` 选择自定义 app 调用 TaskDock 工具；写操作由 Gemini 侧按工具注解（`readOnlyHint=false`）提示确认。建议至少先只读使用并核对 scope。
5. 断开时既要在 Gemini Connected Apps 里断开/取消链接，也可在 TaskDock `设置 → MCP 连接` 撤销；TaskDock 撤销后旧令牌立即失效。
6. Google 官方 OAuth 2.1 指南要求企业连接实现 Persistent Linking（刷新时返回同一刷新令牌并延长过期时间）：本实现给机密客户端（DCR 默认 `client_secret_basic`，也支持 `client_secret_post`）返回稳定刷新令牌并滑动续期；公共客户端（`none`）按 MCP 2026 规范必须轮换刷新令牌并在重放时撤销连接。如果 Gemini 注册为公共客户端，需要在实际测试中确认它会保存轮换后的刷新令牌；这是上线前必须用真实 Gemini 账户验证的兼容性点。

**状态：Gemini 网页版尚未实际连接测试。** 没有使用真实 Google/TaskDock 账户、没有公网 HTTPS 入口（按要求不上线、不上公网隧道）。已按官方文档和元数据核对：`registration_endpoint` 存在、`response_types_supported` 含 `code`、PKCE S256、`issuer` 精确匹配、Google 回调域名 HTTPS 被 DCR 接受、scope 最小化、撤销端点、机密客户端刷新令牌不轮换。实际 `gemini.google.com` 握手和调用需在获得授权测试账户与 HTTPS 测试环境后补测，当前不能宣称实测成功。

## 兼容性与验证矩阵

状态口径：

- **实测通过**：在本次改动中通过官方 SDK/自动化测试实际完成握手、授权与调用。
- **规范/文档核对**：按官方规范、元数据或本机安装的 harness 文档/schema 核对，但未实际运行该客户端。
- **待实测**：缺少授权账户或 HTTPS/数据库环境，未运行；不得当成已通过。

| 目标                                                        | 传输与版本                                                                                                                        | 授权                            | 验证方式                                                                                                                                                                                                           | 状态                           |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| 任务 MCP 服务器 + 官方 `@modelcontextprotocol/client` 2.5.0 | Streamable HTTP，2026-07-28 逐请求模式                                                                                            | OAuth 2.1 授权码 + PKCE         | `apps/api/test/mcp.test.ts` 使用官方 SDK 客户端连接并调用工具                                                                                                                                                      | 实测通过                       |
| 同一服务器 + 官方客户端                                     | Streamable HTTP，2025 时代 `initialize` legacy 回退                                                                               | 同上                            | 同上，`versionNegotiation: legacy`                                                                                                                                                                                 | 实测通过                       |
| `taskdock-mcp` stdio 桥接 + 官方 `StdioClientTransport`     | stdio 本地，modern 与 legacy 两种本地客户端都覆盖                                                                                 | 登录时 OAuth 2.1 + 令牌自动刷新 | `apps/api/test/mcp-cli.test.ts` 启动真实 CLI 进程并走完浏览器登录页、令牌刷新、stdio `tools/list`/`tools/call`                                                                                                     | 实测通过                       |
| OAuth 2.1 安全行为                                          | DCR、登录/同意页面、PKCE、授权码一次性、刷新轮换与重放撤销、机密客户端稳定刷新、scope 拒绝、连接撤销、Origin 拒绝、生产 HTTP 拒绝 | —                               | `apps/api/test/mcp.test.ts`                                                                                                                                                                                        | 实测通过                       |
| 任务级数据可见性与幂等                                      | 通过 MCP 创建/编辑/完成/重开/笔记/步骤/安排/移动                                                                                  | —                               | 同一测试用普通 TaskDock REST `/api/v2/tasks` 验证任务/状态/笔记同步可见、同 `idempotencyKey` 重试不重复创建                                                                                                        | 实测通过                       |
| 跨账户隔离与审计脱敏                                        | 两个合成 Owner                                                                                                                    | —                               | 同一测试验证搜索/读取/写入隔离，审计记录不含令牌/授权码/密码/任务标题/笔记正文                                                                                                                                     | 实测通过                       |
| TaskDock Web 设置页 MCP 连接管理                            | React UI + API                                                                                                                    | TaskDock 网页登录               | `pnpm --filter @devtodo/web typecheck` 通过；`apps/web/e2e/mcp-ui.spec.ts`（`E2E_REAL=1`）在真实 API + Web dev + Chromium 中验证 MCP 创建的任务/备注出现在目录与任务详情、设置页显示连接并可撤销、撤销后旧令牌 401 | 实测通过（Chromium）           |
| DSH（`@deepseek-ai/dsh-mcp-client`）                        | 计划 stdio 桥接                                                                                                                   | 外部 `taskdock-mcp login`       | 对照本机安装的 DSH config-catalog schema 核对字段；未启动 DSH 模型会话                                                                                                                                             | 配置已核对；harness 实测待做   |
| Codex（`~/.codex/config.toml`）                             | 远程 OAuth 或 stdio 桥接                                                                                                          | OAuth / 外部 CLI                | 对照官方 Codex MCP 文档核对 `mcp_servers` 字段；本机 shell 无 codex 可执行文件，未运行                                                                                                                             | 配置按文档核对；实测待做       |
| OpenCode 1.18.18                                            | 远程 OAuth 或 local stdio                                                                                                         | OAuth 默认                      | 对照安装的 `opencode mcp add --help` 与官方 V2 文档核对 `mcp.servers`；未在 OpenCode 内完成登录调用                                                                                                                | 配置已核对；实测待做           |
| Gemini 网页版                                               | Streamable HTTP + PKCE 授权码                                                                                                     | OAuth 2.1 / DCR                 | 对照官方帮助与 OAuth 2.1 指南核对元数据/端点；未连接真实 Gemini 账户或公网 HTTPS                                                                                                                                   | 待实测（不能宣称通过）         |
| PostgreSQL / MySQL 运行期迁移与 SQL 后端                    | 0014_mcp_oauth.sql 与 SqlStore                                                                                                    | OAuth 2.1                       | `packages/database/test` 静态测试通过；另在隔离 PostgreSQL 18.6 与 MySQL 8.4 容器中执行迁移，并用 SQL 后端跑通 OAuth 登录、MCP 创建/搜索任务、刷新轮换与重放撤销、审计、维护清理（临时脚本）                       | 实测通过（隔离容器）           |
| 生产 HTTPS 终止                                             | Caddy/外部网关                                                                                                                    | —                               | 用 Fastify `inject` 验证 HTTPS origin 的元数据与 HTTP 生产 503；未起公网隧道或真实证书网关                                                                                                                         | 配置逻辑已验证；部署环境待实测 |

## 本地验证命令

```bash
pnpm --filter @devtodo/contracts build
pnpm --filter @devtodo/domain build
pnpm --filter @devtodo/mcp build
pnpm --filter @devtodo/api typecheck
pnpm --filter @devtodo/web typecheck
pnpm --filter @devtodo/mcp-cli typecheck
pnpm vitest run apps/api/test/mcp.test.ts apps/api/test/mcp-cli.test.ts packages/database/test
pnpm lint
pnpm openapi:check
E2E_REAL=1 pnpm exec playwright test apps/web/e2e/mcp-ui.spec.ts --project=chromium
```

`apps/web/e2e/mcp-ui.spec.ts` 需要已安装与当前 Playwright 版本匹配的 Chromium；本机浏览器版本不匹配时可临时用 `launchOptions.executablePath` 指向已有 Chromium 运行，CI 需先执行对应的 `playwright install`。

如果配置了隔离测试数据库，再运行 `pnpm test:integration`、`pnpm test:pg-runtime`；不要连接真实库。

## 已知边界

- 没有永久删除/整树删除/批量操作工具；如果以后要开放，必须单独设计最小 scope、确认流程和审计。
- 没有 priority/reminder/recurrence 字段，也没有这些概念的隐式映射；严格 schema 会拒绝未知字段。
- 本轮 MCP 工具不包含流程（Workflow）写操作和任务复制；`get_task` 只读展示流程关系。
- 登录页是 TaskDock 内置的服务端 HTML 页面，复用现有用户名/密码与限流，不复用网页端已有的 refresh cookie 会话（OAuth 流程中会要求重新输入 TaskDock 密码）。
- 远程 MCP 需要浏览器完成 OAuth；纯无头环境可先用 `--no-browser` 打印授权 URL，在另一台有浏览器的设备打开并完成回调（回调必须能访问运行 CLI 的本机回环端口；远程无头机器需要端口转发）。
- 所有实际远程/网页客户端测试前都需要 HTTPS 配置和授权测试账号；本次按要求未上线、未建公网隧道、未连接真实账户。
- 本次在隔离 PostgreSQL 18.6 上执行 `pnpm test:integration` 时，脚本 `scripts/integration-smoke.ts:296` 的既有并发幂等 mutation 用例在 `tasks_pkey` 上出现重复键冲突（改动未触碰该逻辑，MCP 的 SQL 流程另用隔离脚本验证通过）；交给维护者另行排查。
