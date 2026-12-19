# Changelog

## Unreleased

- 移动端优先展示已缓存内容，区分当前页面加载、全局同步、待上传和需要处理的错误；目录刷新保留已加载页，今日数据未补齐不再误报完成。修复离线变更和迟到响应覆盖，断网和版本不兼容时保留本地资料及待上传操作。
- 同步历史迁移 `0016` 记录 MySQL/PostgreSQL 账户同步历史的安全边界。历史不足的旧游标会重新获取快照，不会假报已同步；本次升级前请完整备份。

- 目录树中的文件夹只负责组织项目和任务，移除文件夹独立状态、状态选择器、标签与切换操作；任务自身的三态（含「待开始」）全部保留，已有文件夹、层级、任务与历史不丢失、不重分类。
- 文件夹状态移除本身不新增数据库迁移，也不删除或改写旧字段。PostgreSQL/MySQL 既有 folders `status`/`completed_at` 默认列与 Android Room 既有 schema 原样保留为兼容遗留数据；新代码的目录插入/读取/排序/更新不依赖或公开这些字段，任务与历史不变。
- 兼容旧客户端与旧队列：创建/重命名夹带的 legacy 文件夹 `status` 被忽略，仅携带废弃状态的 `folder.update`/`PATCH /folders/:id` 幂等确认成功且不改数据、不阻塞同批合法操作；旧版 Android/Web 目录响应附带只读派生兼容字段，旧 `expectedStatus` 文件夹移动被忽略；新 Web/Android/API/MCP 不再要求或发送文件夹状态。
- 目录分页游标升级为 `d2`；前版 `d1` 游标即使账户 revision 相同也返回 `SYNC_CURSOR_EXPIRED`，要求从首屏重载，避免排序键变化造成漏项或重复。

## 2.1.0

- TaskDock 支持为私有 MCPHub 创建绑定当前 Owner 的专用令牌：默认只读，可授权写入、设置到期并随时撤销。令牌明文仅显示一次，应只保存在私有 MCPHub 服务端；原有 OAuth 和本地 stdio 方式继续可用。
- PostgreSQL 和 MySQL 新增 0015 增量迁移。升级前请备份，生产 MCP 请使用 HTTPS。各 harness 只能通过其有权访问的私有入口复用，不应共享 TaskDock 上游令牌。

## 2.0.0

- 新增 [TaskDock MCP](docs/MCP.md)：通过远程 HTTPS 或本地 stdio 桥接授权 AI 管理任务；复用 TaskDock 的任务同步与幂等写入。可在网页「设置 → MCP 连接」查看和撤销授权。
- 升级会执行 PostgreSQL 或 MySQL 的 0014 增量迁移。请先备份；生产 MCP 仅支持 HTTPS，不使用 MCP 时可设置 `MCP_ENABLED=false`。
- 已验证官方 SDK、真实 stdio 进程与 Chromium 任务写入及授权撤销；Gemini 网页版及各具体 harness 的完整登录与调用仍待实测。
- 更新 Web、API 和构建工具依赖以满足安全审计门禁。

## 2.0.0-rc.67 · 2026-11-15

- 新增 MySQL 8.4 支持：`DATABASE_URL` 换成 `mysql://` 或使用离散 `MYSQL_*` 即可切换引擎，也可以保留 PostgreSQL 不动；`compose.mysql.yaml` 提供内置 MySQL 部署，`compose.external-db.yaml` 对两种引擎通用。方言差异集中在 `@devtodo/database`（占位符、类型转换、`ILIKE`、保留字 `rank`/`cursor`），存储层仍是同一份实现。
- MySQL 的能力边界写在 `docs/adr/0005-mysql-support.md`：跨实例实时推送降级为进程内通知或 Redis pub/sub，搜索退化为 owner 范围内的 `LIKE` 扫描，语句级超时只覆盖 SELECT，迁移改为逐文件提交。
- 新增 MySQL 合并基线 `packages/database/migrations/mysql/0013_baseline.sql`（等价于 PostgreSQL `0013`）；此后每个 schema 变更两边各出一个同版本迁移，并有测试保证版本与表集合一致。
- 新增 `pnpm test:mysql-compat`、`pnpm test:mysql-runtime`；`pnpm test:integration` 与 `pnpm test:pg-runtime` 现在由 `TASKDOCK_TEST_DATABASE_URL` 的 scheme 选择引擎，CI 同时跑 PostgreSQL 与 MySQL 两套门禁。

- 新增外部 PostgreSQL 部署：`DATABASE_URL`/离散 `PG*`、SSL CA、连接池、启动重试；提供 `compose.external-db.yaml`，可连接 NAS、共享数据库服务器或托管 PostgreSQL。一个 PostgreSQL 服务器可承载多个应用，但每个 TaskDock 中枢必须使用独立 database。
- 降低远端数据库延迟下的请求开销：v2 投影冷加载由 11 条 SELECT 改为 1 条、缓存失效改为 change feed 增量追赶；mutation 按实体类型批量 upsert/append；`/sync/push` 改为单事务 + 每 mutation savepoint；retention 清理移出请求事务。
- 新增可选 Redis：多 API 副本共享登录限流、冷启动投影缓存；投影缓存故障回退数据库，不进入权威写路径。生产环境配置 Redis 后认证限流在故障时 fail-closed；`AUTH_RATE_LIMIT_REQUIRE_SHARED=true` 可在其他环境强制该行为。
- 新增迁移专用 `MIGRATION_DATABASE_URL`、`MIGRATION_STATEMENT_TIMEOUT_MS` 和 PgBouncer 兼容开关 `DB_LISTEN_ENABLED`；外部库部署、TLS、连接预算和备份说明见 `docs/EXTERNAL_DATABASE.md`。
- 设置页精简：Android 移除「已登录设备」撤销入口与「添加到桌面」快捷操作，桌面小组件分组只保留标题隐私开关；Web 将已登录设备收进设置页底部的「账户与安全」折叠区，展开时才加载设备列表。
- 登录会话改为 365 天滑动不活动窗口：每次 refresh 都会续期，常用设备不会因时间掉登录，连续一年未使用才会失效；新增 `REFRESH_TOKEN_IDLE_TTL_DAYS`（0 表示不按时间过期）。Web Cookie 同步按该窗口重设，并受浏览器约 400 天的持久 Cookie 上限约束。存量会话不做一次性清退，在下一次 refresh 时开始按新窗口滑动。
- 设置页新增“已登录设备”列表与撤销入口；`DELETE /api/v1/devices/:id` 会立即撤销该设备的全部 refresh session。Web 与 Android 登录现在会复用稳定的设备 ID，避免每次登录都生成一台新设备记录。
- 桌面客户端已停止维护，完整源码归档至 `archive/desktop-client/`；当前活动客户端为响应式 Web/PWA 和 Android。
- 后续 GitHub Release 只上传 `TaskDock-<版本号>-android.apk`；GitHub 自动提供 `Source code (zip)` 和 `Source code (tar.gz)`，不生成或上传 SHA/校验和文件。
- 从旧版本升级时，如果 `.env` 的 `NATIVE_ALLOWED_ORIGINS` 包含 `devtodo://app`，请删除该项后再启动中枢。
- 修复 Android 同步横幅把后台校验误报为“显示缓存”：前台校验改为 60 秒增量同步，不再每轮强制页面预览；新鲜度窗口调整为 120 秒，正常校验显示紧凑的“上次核验”状态。
- 修复会话或中枢切换取消同步时，Android 同步状态可能永久停在 `SYNCING` 的问题。

## 2.0.0-rc.66 · 2026-11-08

### 安全、同步与性能修复

- 完成全平台安全边界、认证限流、代理信任、容器部署和发布门禁加固。
- 修复 Web、API 与 Android 离线同步的冲突恢复、复合快速收集、批次事务和游标一致性问题。
- 修复超大十进制 rank 的排序与重平衡，并防止 Android 拒绝操作的依赖闭包反向吞掉前序成功操作。
- 增加 PostgreSQL 批次、限流、静态交付、rank、同步恢复、数据库安全和官网版本选择回归测试。

### 升级说明

- 升级前请完成数据库备份；启动前按部署流程执行 migration。
- 本版本为预发布版本，Docker 镜像使用 `ghcr.io/igngserver/taskdock:2.0.0-rc.66`，不会更新 `latest`。
- Android APK 将作为 GitHub Release 附件发布；真实 PostgreSQL、Docker 和 Android 设备门禁由 GitHub Actions 环境执行。

## 2.0.0-rc.28 · 2026-09-27

### 新增与优化

- **Web 网页端移动/触屏体验全面升级与 M3 Expressive (M3E) 动效优化**：
  - **首眼聚焦与单手快速创建**：优化手机端首屏布局，加入常驻悬浮创建按钮（FAB），轻触即弹出自适应软键盘高度的 `MobileQuickCaptureSheet`，支持快速创建今日任务并提供触觉震动反馈。
  - **触屏手势交互（Swipe Gestures）**：手机触屏下任务列表支持顺滑手势——向右滑动越过阈值即完成任务并触发 Haptic 触觉反馈，向左滑动快速展开操作菜单，配合 M3E 阻尼弹簧动效。
  - **平板端自适应双栏（Supporting Pane）**：检测平板触屏设备，自动切换至 NavigationRail 导航导轨与宽屏双栏母子布局，任务列表与详情/回顾支持面板同屏联动呈现。
  - **多形态设备自适应**：增强设备感知模块，针对手机、平板、桌面自适应切换布局与交互组件。

### 使用注意

- 升级前请做好数据库备份。

### 已知问题

- 暂无已知问题。

### 安装包

- Windows：已提供
- Linux：已提供
- Android：已提供
- Docker：`ghcr.io/igngserver/taskdock:2.0.0-rc.28`

## 2.0.0-rc.27 · 2026-09-27

## 2.0.0-rc.26 · 2026-09-26

## 2.0.0-rc.25 · 2026-09-26

### 新增

- 中枢登录限流上限改为可配置项 `AUTH_LOGIN_RATE_LIMIT`：默认仍是每个「客户端地址 + 用户名」15 分钟 10 次，大量用户共享同一出口地址（NAT、企业代理）的部署可以适当放宽。这是安全边界上的旋钮，因此生产环境取值大于 1000 时中枢直接拒绝启动。

### 质量门禁

- 修复真实链路 e2e 门禁此前从未真正验证生产构建的问题：CI 只设置 `E2E_REAL=1` 而没有 `E2E_PWA=1`，`e2e-real-server.ts` 因此用 vite 开发服务器提供页面，依赖生产产物与 service worker 的 `mobile-pwa`、`real-smoke` 不可能通过；同时把靠 `page.route` 伪造接口故障的用例（`calendar-error-state`、`tree-error-state`、`reload-error-states`）限定回 mocked 门禁，两个门禁各测各的。此前 master 长期红灯正是这两处叠加：先卡在过期用例上，修好后才暴露真实链路门禁的问题。
- 修复移动端 PWA 用例点击已不存在的 `/tasks` 抽屉项导致每次 90 秒超时；`/tasks` 现在是指向 `/tree` 的重定向别名。
- 无障碍审计改为在禁用动画的状态下测量颜色，消除 webkit 上的偶发误报：被审计内容会在等待返回之后才挂载，任何"等动画结束"的策略都覆盖不到这种情况，实测半透明卡片的对比度只有 3.7:1。
- CI 在失败时保留 Playwright 的 `error-context.md` 页面快照、trace 与报告，保留 7 天。

## 2.0.0-rc.24 · 2026-09-26

### 新增

- 目录页任务左侧的状态圆圈改为三态循环：一次点击按「待开始 → 进行中 → 已完成」推进，提示语直接说明会切换到哪个状态，不再只有完成/未完成两态。
- 「任务库」页面统一改名为「目录」，页面标题、侧边导航、移动底部导航与面包屑同步更新。

### 修复

- 修复在目录页点击状态圆圈后任务立刻跳走的问题：状态改动只就地更新圆圈，分组与行位置保持不变，直到用户下次进入该目录（或主动重试、移动、新建）时才按最新状态重新分组。此前 `/tree/children` 按状态分桶返回顺序，且同步引擎在每次变更后额外广播一次数据事件，导致单次点击就会让任务在手指下换组、换行。
- 修复任务详情标题输入框文字不居中且可以横向滚动的问题，并移除与顶部操作重复的「复制任务」按钮。
- 修复「安排任务」弹窗选中任务后没有确认入口的问题：底栏固定显示已选择数量、清空选择和「加入日程（N）」；标签页、搜索框与面包屑改为随内容一起滚动，小屏设备上不再出现只有约一半高度可滚动的情况。
- 重构流程页面：阶段以看板列展示并带任务计数，每个阶段和每条任务的操作统一收敛到溢出菜单（跨阶段移动、阶段内排序、移除、重命名、归档），新增「添加任务」弹窗支持搜索与多选；移动端阶段改为单列堆叠，桌面与移动端均无横向溢出。

## 2.0.0-rc.18 · 2026-09-25

### 修复

- 修复原生客户端重启后丢失登录凭据：Android `ApiClient.refreshSession`、桌面 `main.ts:nativeRefresh` 与 Web `refreshAccessToken` 此前把 `/auth/refresh` 的**任何** 401 都当作会话撤销并删除本地 refresh token，而一次性挑战过期/被消费同样返回 401（`AUTH_REQUIRED`）。现在只有 `AUTH_SESSION_REVOKED`/`AUTH_INVALID_CREDENTIALS` 才清除凭证，中枢侧把这类失败改判为 `AUTH_CHALLENGE_INVALID`（403）。
- 修复「中枢已轮转、客户端没收到响应」导致下次启动重放废 token 并撤销整条会话链：客户端在请求前先生成并落盘后继 refresh token（Android `pending_refresh_token`、桌面 `pendingRefreshToken`、Capacitor `pending-refresh-token`），中枢 `AuthService.refresh` 接受客户端提供的 `nextRefreshToken` 并在识别到同一后继时幂等重发，不引入时间宽限期，重放检测对第三方仍然有效。
- 修复 Android 冷启动读不到 Keystore 就被判定未登录：`SecureTokenStore` 的主存储句柄改为可按需重开，refresh/access/pending token 同时写入 AndroidX 加密文件与 Keystore 副本并互相修复（单份文件损坏或暂时不可读不再等于丢失登录）；`MainViewModel` 不再缓存登录态快照，启动时会延迟重读一次存储，`TaskDockApp` 统一负责登录页与工作区之间的双向跳转。
- 修复桌面端在系统钥匙环尚未就绪（Linux 重启后常见）时被登出：`readSecureRefreshToken` 拆分 missing/unavailable/corrupt 三态，不可读视为可重试的 `AUTH_STORAGE_UNAVAILABLE`（503）而不是会话撤销，文件不再被删除。
- 强制重新登录时不再清空账号名，登录页预填上次用户名；`docs/SECURITY.md` 补充原生端会话持久化契约。

## 2.0.0-rc.5 · 2026-09-20

### 修复

- 校准 Web 顶栏、页面容器和内容栏的 Material 3 层级、间距、表面与响应式行为，减少搜索栏、导航抽屉和主体内容之间的视觉断层。
- 重整目录与流程页面的创建表单、列表操作菜单、空状态和标题层级，补齐移动端与宽屏布局下的可达操作。
- 修复 Today 空数据时显示 `0%` 进度的问题，并统一页面文案、主题令牌和深色画布对比度。

## Unreleased · 2026-09-19

### 新增

- Material 3 → Material 3 Expressive 迁移，覆盖外观语言、页面结构、组件、交互、动效、适配六个维度；决策与取舍记录在 `docs/adr/0003-material-3-expressive.md`，清单见 `docs/UI_EXPRESSIVE_MIGRATION.md`。
- 新增 30 个 M3E 组件（`apps/web/src/components/m3e/`，另有 `ChevronGlyph`/`CloseGlyph`/`CheckGlyph`/`ChevronDown`/`joinClasses` 等工具导出）：Button、IconButton、ButtonGroup、SplitButton、Menu、Fab、FabMenu、TextField、TextArea、Select、Chip、Switch、Card、List、ListItem、Badge、LinearProgress、LoadingIndicator、Snackbar、Dialog、ConfirmDialog、BottomSheet、SideSheet、Tooltip、Toolbar、NavigationBar、NavigationRail、NavigationDrawer、TopAppBar、SearchBar。
- 新增 `scripts/motion-tokens.ts`：把 M3E 弹簧物理（阻尼比 + 刚度）采样为 CSS `linear()` 缓动写入 `tokens.css`；`pnpm tokens:motion` 在漂移时失败。
- 新增 `scripts/theme-tokens.ts`：从 `tokens.css` 派生并校验六处硬编码主题色（HTML meta、theme-preload、theme.ts、PWA manifest、Electron、Android 资源）；`pnpm tokens:theme` 在漂移时失败。两者接入 `pnpm build` 与 `pnpm tokens:check`。
- 新增样式分层：`styles/{type,base,tasks,pages,motion,responsive}.css` 取代 4711 行的单文件 `styles.css`，导入顺序即层叠契约。
- 新增 M3 窗口尺寸类（compact/medium/expanded/large/xlarge）：compact 用导航栏 + FAB menu，medium 用导航轨，expanded 及以上用常驻导航抽屉。
- 新增 `apps/web/test/m3e-behavior.test.ts` 与 `apps/web/e2e/a11y.spec.ts` 覆盖的令牌/尺寸类契约测试。

### 变更

- 圆角标尺由 6 级扩展为 10 级；动效由「时长 + 缓动」改为 spatial/effects × fast/default/slow 弹簧令牌；类型建立 15 个角色 + emphasized 变体；新增高度 0–5 令牌。
- 状态层改为按角色计算（`on-surface` / `on-primary` / `on-error`），修复「危险按钮 hover 出现蓝色叠加」。
- 任务详情从 `position: fixed` 的自制浮层改为 M3E sheet：展开宽度用 side sheet，compact/medium 用 bottom sheet，获得焦点陷阱、presence 动效与深色适配。
- 移动端创建入口从模态动作表改为 M3E FAB menu。
- 导航目的地改为真实链接（router `NavLink`），修复丢失中键点击与「在新标签页打开」，并消除 `aria-required-parent` 违规。
- `usePresence` 的退出时长改为从弹簧令牌读取，避免组件在关闭动画结束前卸载。
- 减弱动效降级保留语义：spatial 弹簧变短淡入淡出、去掉位移与过冲，不再全局 `0.01ms` 一刀切。

### 修复

- 删除 v2 目录/流程层使用的 6 个从未定义的 CSS 变量（`--outline/--surface/--muted/--accent/--ink/--focus`），该区域此前永远走 fallback 色且深色模式失效。
- 补齐 TSX 使用但 CSS 缺失的类：`error-banner`、`page-subtitle`、`page-section`、`tree-move-sheet`、`status-icon`、`form-input`。
- 删除约 54 个未使用选择器与重复覆盖声明；`!important` 由 102 处降至 1 处（仅保留减弱动效下的 `scroll-behavior: auto` 强制覆盖，见 `styles/motion.css`）。
- 修复 `--dt-text` 未定义导致颜色回退。
- 修复移动底部导航列数冲突（4 列 vs 5 列规则互相覆盖）。
- 修复 `today-overview-label` 对比度 4.29:1，低于 WCAG AA 4.5:1（axe 门禁曾失败）。
- 修复紧凑外壳 `.app-frame` 为 `flex-direction: row` 导致底部导航覆盖内容并拦截点击。
- 修复导航抽屉关闭依赖 `transitionend` 偶发不触发，改为显式 presence 生命周期。
- 修复 `IconButton` 显式传入的 `aria-label` 被 `label` 属性覆盖，导致转换后的调用点丢失可访问名称。
- 修复 FAB menu 关闭时其容器拦截整片区域的指针事件。
- 修复触摸设备上仍显示 ↵ 键盘提示。
- Android：补齐 M3E 颜色角色常量（含 fixed 组与 success/warning），修正 background 为 `#FBF8FF` / `#121318`；`Shapes` 的 `extraLarge` 由 24dp 调整为 28dp。

### 验证

- 本地门禁：`format:check`、`lint`（0 warning）、`typecheck`、`test`（18 files / 154 tests）、`tokens:check`、`desktop:test`、Playwright E2E（chromium/firefox/mobile 51 passed / 15 skipped）、Android `testDebugUnitTest` + `compileDebugAndroidTestKotlin` 全部 PASS。
- WebKit E2E 仍为 NOT RUN（当前 Linux 缺少 WebKit 图形依赖）；已在迁移前的基线上复现同样失败，确认为环境缺失而非本次改动引入。

## Unreleased · 2026-09-18

### 新增

- 增加 TaskDock v2 Folder 目录树、混合子项排序、派生聚合状态、循环保护、目录移动和面包屑导航。
- 增加按 operationId 逐项递归归档/精确恢复、带 fingerprint/token 的整树删除预览、关联实体 tombstone 和审计保留。
- 增加独立 TaskStep、可多流程归属的 Workflow/Stage/Membership、日期/Event/Placement v2 路由与同步命令。
- 增加 `/api/v2`、v2 snapshot/push/pull/status/WebSocket、PostgreSQL 0005–0009 migration、Dexie v3 和 Android Room v6 无损迁移链。
- 增加 React Web 目录/流程界面和原生 Android Compose 目录/流程/步骤/归档/在线删除预览界面；全局快速创建入口限定为 Task。
- 增加 `/api/v2/archive-operations`（归档中心按顶层归档操作分组，含后代计数与保留状态明细）与 `/api/v2/dates/{date}/rollover`、`/api/v2/rollovers/undo`。

### 修复

- 归档中心不再平铺归档后代，改为按顶层归档操作展示 Folder/Task 计数、嵌套明细与"原本已归档、恢复时保留"状态。
- 修复归档中心对无 `archivedByOperationId` 的文件夹发送 `{}` 恢复请求导致必然 400；现在禁用该入口并给出明确说明。
- 修复离线整树删除的 fail-closed 保护不可达：`delete-preview` 现在返回结构化 `OFFLINE_TREE_DELETE_FORBIDDEN`/`ARCHIVE_INSTEAD`，用户看到归档建议而非通用网络错误。
- 修复 V2 `resolveConflict` 缺少 `restore` 策略（UI 已暴露但静默降级为重试）；现按 task/timePoint/workflow 实现恢复后应用本地意图。
- 修复 V2 `applyChanges` 缺少旧版本守卫，重复或乱序的 pull 响应会把较新的本地行回滚。
- 修复 v1 rollover 只写 v1 change feed 导致 v2 客户端永不收敛；rollover 现为 v2 命令，离线时 fail-closed。
- 修复 `convertV1OutboxForV2` 类型化升级队列返回值被丢弃；队列现持久化并在设置页可查看、导出。
- 修复 Dexie v2 快照不清理遗留 `projects` 表，陈旧项目行可通过 v1 兼容读取泄漏。
- 修复 Android 同步：`SYNC_CURSOR_EXPIRED` 现触发重新 snapshot；workflow/stage/membership 删除不再伪造空名桩行；推送成功后清除 `pendingSync`。
- 修复 Android Room schema JSON 未纳入版本控制、`androidTest` 未接 `schemas` assets，导致迁移测试无法在干净检出上运行。
- 修复"最近有效目录"契约：`last-folder-id` 以前只读不写，日期/事件页新建任务恒落根目录并忽略 `defaultCaptureTarget`。
- 修复 0006 backfill 承诺的 Folder-first 初始排序未实现（新增 0009 迁移对同级重新分层）。
- 修复移动端固定 FAB 永久遮挡页面最后一行可交互元素。
- 修复 `useReloadable` 后台刷新时把可交互内容替换为骨架屏，导致点击目标中途消失。
- 清理 `apps/web/src/api.ts` 无引用的 v1 默认 base 与死代码别名。

### 验证

- 本地门禁：`format:check`、`lint`、`typecheck`、`test`（15 files / 131 tests）、`openapi:check`（99 paths）、`desktop:test`、Playwright E2E（chromium/mobile/firefox 21 passed）、Android `testDebugUnitTest`/`compileDebugAndroidTestKotlin` 全部 PASS。
- 真实 PostgreSQL：migration 连续执行幂等、`integration-smoke`（含 v2 `PostgresTreeStore` 重启/pull/删除预览与 Folder-first 断言）、`pg-runtime-smoke`（真实 `/api/v2` HTTP、v2 WebSocket 通知、API 重启游标连续、PostgreSQL 重启恢复）均 PASS。
- 未部署、未打标签、未发布。WebKit、Android 真机/仪器、Electron GUI、Docker Compose 与长期双端离线矩阵仍未运行，详见 `docs/TEST_REPORT.md`。

## 0.1.0 · 2026-09-05

- 建立 Task 与 Placement 分离的 DevTodo V1 工程。
- 增加 Owner bootstrap、Argon2id 登录、refresh rotation、设备撤销和统一错误码。
- 增加项目/任务/Note/日期/Event/Placement API、归档恢复、复制/移动/批量 rollover。
- 增加 PostgreSQL migration、增量 change feed、幂等 mutation receipt 和 Dexie 离线 outbox。
- 增加 React/PWA Web UI、Electron 安全壳和 Capacitor Android 工程；生成 Linux Electron 目录包和 Android 未签名 release APK。
- 增加稳定 keyset 列表游标、Web 分页聚合、同步 cursor 原子推进、失败重试退避和冲突保留。
- 增加 ADR 记录 Store 全量持久化边界，以及 Electron builder、桌面拖拽/键盘替代和移动端 Bottom Sheet 取舍。
- 记录当前已通过的自动化门禁，以及尚未具备 Docker/PostgreSQL、Windows、Android 真机、iOS WebKit 和备份恢复条件的门禁。
