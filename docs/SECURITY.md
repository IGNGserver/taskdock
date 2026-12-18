# 安全说明

- 密码使用 Argon2id；access token 只在内存，refresh token 只保存哈希或平台安全存储。
- refresh session 使用 365 天滑动不活动窗口：每次 refresh 都会续期，常用设备不会因为时间掉登录；连续 365 天未使用才会失效。可通过 `REFRESH_TOKEN_IDLE_TTL_DAYS` 调整，设为 `0` 表示恢复“只靠退出或撤销终止”的行为。升级前的存量会话不做一次性清退，在下一次 refresh 时开始按新窗口滑动。Web Cookie 也按该窗口重设，但浏览器对持久 Cookie 有约 400 天上限，服务端无法突破；Web 端超过上限未访问时需要重新登录。
- 原生客户端（Android/Capacitor）的 refresh token 会长期保留，只在用户主动退出、设置页撤销设备、中枢明确回 `AUTH_SESSION_REVOKED`，或换中枢地址时清除；挑战校验失败、限流、超时等一律保留凭证并在下次启动重试。Android 同时维护 AndroidX 加密文件与 Keystore 副本两份密文，任一份损坏或暂不可读都不等于丢失登录。
- refresh token 单次使用并重放即撤销整条链；客户端在请求前先落盘自己生成的后继密钥，因此「中枢已轮转但响应丢失」可以用同一对 token 幂等恢复，而不必依赖宽限期，也不会让不知道后继密钥的重放者受益。
- Web 使用 HttpOnly refresh Cookie、显式 CORS、CSP/安全响应头、请求体限制和 Owner 范围查询。支持 HTTP 或 HTTPS 入口；HTTP 登录页会显示安全警告，但密码和会话信息仍会明文传输，公网应使用 HTTPS。
- 认证接口按「客户端地址（按 `TRUST_PROXY` 还原）+ 用户名」限流，超限返回 `RATE_LIMITED`（HTTP 429，带 `retryAfterSeconds`）：`/auth/login` 默认 15 分钟 10 次，`/bootstrap` 15 分钟 5 次，`/auth/refresh` 与原生客户端挑战每 60 秒 30 次。登录上限可由 `AUTH_LOGIN_RATE_LIMIT` 调整，供大量用户共享同一出口地址（NAT、企业代理）的部署放宽；生产环境取值大于 1000 时中枢拒绝启动，避免把它变成关闭暴破防护的开关。
- `TRUST_PROXY=true` 会被拒绝，必须配置明确代理跳数或地址列表，防止伪造转发头绕过限流。本地限流桶有容量上限，饱和时 fail-closed；生产环境配置了 Redis 时认证限流始终 fail-closed；多副本必须配置共享 Redis。`AUTH_RATE_LIMIT_REQUIRE_SHARED=true` 可在其他环境强制该行为，未配置 Redis 的本地回退只适用于单进程部署。
- 所有 REST/WebSocket 输入通过 Zod 或显式参数校验；写入要求 Idempotency-Key，更新要求 baseVersion。
- MCP：Streamable HTTP `/mcp` 由内置 OAuth 2.1（授权码 + PKCE S256、DCR、可撤销连接）保护；访问令牌绑定 issuer/audience/连接/scope，默认 scope 最小为 `tasks:read`，写工具需 `tasks:write` 且没有永久删除/批量破坏工具。生产环境 MCP/OAuth 端点只允许 HTTPS origin。连接可在网页端随时撤销并同时失效访问/刷新令牌；公共客户端刷新令牌必须轮换并做重放撤销，机密客户端刷新不轮换以兼容 Persistent Linking。审计表与日志只记录事件/工具/结果/请求 ID，不记录密码、令牌、授权码、客户端密钥、任务标题或笔记/工具参数；授权码、刷新令牌和客户端密钥只存哈希。
- MCP 专用令牌：供私有 MCPHub 等服务端聚合入口使用，由已登录 Owner 在网页设置中显式命名创建，绑定 Owner、可到期、可立即撤销，默认 `tasks:read`，写入需显式选择 `tasks:read tasks:write`。令牌是 `tdm_` 前缀的高熵不透明 bearer 值，只在创建响应中出现一次（`Cache-Control: no-store`）；数据库只保存 SHA-256 哈希，列表、审计和日志不返回明文。专用令牌只在 `/mcp` 作为 Bearer 凭据被接受，不能访问 REST API/网页登录，也不进入 OAuth 授权/刷新端点；普通登录 JWT 同样不能当 MCP 令牌。MCPHub 侧必须把上游令牌只保存在服务端并只开放给对应身份的私有工具入口，不能交给客户端或暴露给其他 Hub 账号；TaskDock 只按令牌绑定的 Owner 隔离数据。细节见 [MCP 集成](MCP.md)。
- Markdown 原始 HTML、脚本、事件属性和危险 URL scheme 禁止；预览再次 sanitize，外链强制安全打开。
- Android 生产实现必须接入 Keystore 支持的 Secure Storage；不能写 Web localStorage、普通 Preferences、日志或截图报告。

威胁边界：V1 不是端到端加密，拥有服务器/数据库卷权限的管理员可以读取 Note；IndexedDB 不加密。部署者负责主机磁盘、备份介质、代理证书和卷权限。安全问题请先提供最小复现、版本、请求 ID 和日志脱敏片段，不要上传 token/密码/Note 全文。
