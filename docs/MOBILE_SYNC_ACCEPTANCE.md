# TaskDock 移动同步交付与验收

基线为本地发布标签 `v2.1.0`，对应 `1fbf360dcdb5615fafa270fe5d94aeeacf7feebc`。发布入口见 `.github/workflows/release.yml` 的 Android APK 和镜像构建。APK 走 `apps/mobile/android` 下的 Compose、Room 与原生网络栈。手机浏览器和安装到主屏幕的 PWA 走 `apps/web`、Dexie 与 `packages/sync-client`。两者使用 v1 登录与会话、v2 任务和同步。镜像构建传入版本给 Vite，未注入版本的本地客户端以本次源码基线 2.1.0 判定最低要求。发版仍需传入实际版本。未核实线上运行实例。

## 交付顺序

| 阶段 | 实现入口 | 审阅重点 |
| --- | --- | --- |
| 1 历史与兼容 | `apps/api/src/server.ts`、`sql-store.ts`、`sql-statements.ts`、`sql-tree-store.ts`、`sync-bootstrap.ts`、两套 `0016_v2_sync_history.sql` | 每个账户保留安全历史下界。清理与推进下界原子执行，末端不随日志清空归零。拉取同时读取边界。旧游标走重建，超前游标停止。协议详见 [同步契约](SYNC_PROTOCOL.md)。 |
| 2 原生移动端 | Android 包 `com.devtodo.app` 下的 `MainActivity.kt`、`ui/TaskDockApp.kt`、`ui/screens/MainViewModel.kt`、`data/sync/SyncEngine.kt`、`MutationGuards.kt` 与 `widget/` | 入口切换与双栏详情共享全局同步，各页读取独立。先保护未决写，再拉取和上传。按原客户端身份、依赖和体积分批。核对回执与活动会话。仅在新快照所有分页核对完成后清理未受保护的缺失行。 |
| 3 手机 Web 与 PWA | `apps/web/src/auth.tsx`、`api.ts`、`local.ts`、`components/task-detail-editor.tsx`、`pwa.tsx`、`packages/sync-client/src/index.ts` | 优先恢复本机工作区，按页面范围读取，区分前台刷新、全局同步和待上传。拒绝过时响应，保留原变更标识与离线任务负载。遇同字段并发编辑先核对。正常更新等待上传，最低版本阻断上传时提供保留队列的明确确认。 |
| 4 观测与回归 | `apps/web/test/mobile-hub.test.ts`、`apps/api/test/sync-history.test.ts`、`scripts/integration-smoke.ts`、Android 单测与仪器测试 | 用合成数据跨真实接口做往返，区分受测逻辑、模拟数据库返回和待上机部分。 |

## 页面与数据验收

| 场景 | 通过条件 | 主要证据或待跑入口 |
| --- | --- | --- |
| 清库后的首次启动、旧缓存断网启动、慢请求 | 首次读取完成前不宣称为空。已覆盖的本机数据先显示，刷新失败继续可读。全局时间只随有效增量结束更新。待处理操作独立显示。 | `SyncStatusPresentationTest`、`local-first-v2.test.ts`。真机断网启动和恢复待跑。 |
| 目录超过 100 项、已加载第二页后刷新、切换父目录 | 不同目录不串页。首批改版时保留上次窗口，页链失效从第一页恢复，区分本地更多与网络更多。存在后续页时当前页无匹配不能冒充整个目录为空。 | `DirectoryPageStateTest`、`SyncEngineTest`、`TreePage.tsx`、`local-first-v2.test.ts`。 |
| 今日跨目录 101 项、完成项在末尾、午夜换日 | 预览恒为部分内容，不能推进同步游标。等待完整覆盖时不宣称全部完成，不把昨天的列表显示到今天。完整页面全为已完成时不提示没有安排。 | `sync-bootstrap.test.ts`、`TodayV2Screen.kt`、`mobile-sync-state.spec.ts`。跨时区和真实控件交互待跑。 |
| 详情先有标题后有备注、双端同时编辑、保存中又输入 | 仅提交用户改动的字段，缺失备注不能变成主动清空。同一字段出现另一版本时保留草稿，核对后再写。网页等待慢保存期间输入的最后一版继续提交。 | `CaptureMutationTest`、`task-editor-draft.test.ts`、`WorkspaceScreenTest`。未保存的编辑仍属于页面草稿，不保证杀进程后恢复。 |
| 合成离线录入，重启后上传 | 本地任务、备注关联和安排保留。收到对应回执才能出队。不同原客户端的变更分批。未知或重复回执不能当成功。拒绝项可查看、修正或重试，丢弃时核对依赖。 | `mobile-hub.test.ts`、`progressive-sync.test.ts`、`MutationGuardsTest`、`SyncEngineTest`。 |
| 历史过期、备份回退、删除后迟到读取、快照中断 | 日志全清且游标为 0 也应识别缺口。只能在完整核验后按缺失清理。游标超前不重建、不上传。晚到的旧详情不能复活已删行。 | `sync-history.test.ts`、`mobile-hub.test.ts`、`HubCompatibilityTest`。真实双库的并发清理和恢复仍需执行。 |
| 401、403、代理 HTML、接口缺失、版本不同 | 明确的会话撤销才清理登录态，权限和代理错误保留本地工作。缺少能力路由再验证 v2 状态。相同协议的不同构建在满足最低版本时互通。中枢身份变化、错误协议、低于最低版本须暂停并说明恢复动作。 | `HubCompatibilityTest`、`local-first-v2.test.ts`、`SyncEngineTest`。网络异常不能当作协议不兼容。 |
| 切换网络、丢推送、后台回前台、组件操作、多标签 PWA 更新 | 默认路由变化重建实时连接并补拉，前台周期核验兜底。后台回到原账户可恢复，旧会话请求不能写进新工作区。组件要反映本地缓存和排队状态。其他标签更新不能自动丢弃本页输入。 | `MainActivity.kt`、`auth.tsx`、`WidgetTaskCommands.kt`、`pwa-multitab-update.spec.ts`。需真机及浏览器复验。 |

## 测量与验证边界

- Android 查看 `TaskDockSync` 的恢复、网络、应用、上传、整轮和目录、今日、详情的首个内容帧。帧从进入对应组合项计时，不能代表点击图标至可交互的总耗时。Web 按读取响应头、正文、缓存和全局阶段记录。Hub 在响应头和日志分开记录请求准备、处理和序列化。诊断仅取时间、数量及请求标识，不采集任务正文和会话信息。
- SQLite 内存夹具按仓库 Room schema 9 和现有 9→10 迁移装载。一个账户 10,000 项、100 个目录、每三项一条完成，标题 120 字。23 轮去掉前两轮。原录入取全账户 10,000 行的查询加取回中位数 26.361 ms，按父目录和待办状态仅投影 67 个 rank 后 0.045 ms。未计 Room、设备磁盘与渲染。
- Node 24 和 fake-indexeddb，10,000 项、250 目录、30 条当日安排。对照基线与新 `readCachedV2('/today?...')`，2 对预热后交替 15 对，结果逐对深比较。日期索引加批量按键读取后 P50 从 41.03 降到 1.29 ms，P95 从 78.79 降到 3.37 ms。样本少，不能推算浏览器 P95。
- 合成 SQL 分页模拟中，九类实体每类 1 条时集合扫描查询从 18 次降到 9 次，每类 201 条从 30 次降到 21 次，每类恰好 200 条保持 21 次。仅表示扫描往返数，不代表 SQL 服务时间。
- 私有镜像的定向 Vitest 共 46 个文件、308 项通过。运行范围是 API、数据库、Web 和同步库，排除需要本地端口的三套 MCP 测试。跨端用例用真实 Web 请求与 Fastify inject、内存存储和模拟 IndexedDB，未启动服务。五项 TS 检查、变更的 TS/TSX 文件 ESLint 与 Prettier、OpenAPI 94 路径核对通过。
- 独立 Kotlin 编译使用缓存中的编译器、Compose 与序列化插件、SDK 36 类库和资源标识占位。95 项无端口 JVM 测试通过。另六个 MockWebServer 用例在绑定套接字时被沙箱拒绝。两套仪器测试仅用运行器及 InstrumentationRegistry 占位类型检查。未验证 KSP、Gradle 打包、设备 Room 迁移或 Compose 交互。本机没有可用 KVM，AndroidX 测试依赖不齐。
- Playwright mobile 发现 20 文件 83 项。Chromium 在启动阶段因沙箱禁止 shutdown 系统调用退出，未进入页面。未跑真库、部署、全仓构建或生产测试。下次隔离验收需执行 Android 设备测试、手机浏览器及 PWA 多标签、PostgreSQL 与 MySQL 的集成和运行时套件。缓存首屏、无缓存首批及跨设备到达的 P95 仍是[原性能目标](MOBILE_HUB_LOADING.md)，没有线上实测结论。

## 升级、回退与 DS 合并

迁移 0016 为已有账户写入原设置值的同步标记，使用其序号建立历史下界。旧客户端可能集中重建一次。应先备份和演练，暂停旧版副本写入及旧清理器，统一迁移并切换中枢，观察重建率、游标错误、未决队列深度和分段耗时。回退需保持历史下界与清理语义一致，禁止只降级旧清理器或清空客户端队列。若恢复较早备份，先核对中枢身份和历史，不能手工把客户端游标调小来消除告警。仅凭序号无法识别同身份且已追平序号的分叉备份。

| DS 可能重叠的文件 | 合并建议及复验 |
| --- | --- |
| `TreeScreen.kt` | 采用 DS 的目录行和分组展示，保留可见窗口、缓存展开、任务实际状态、今日覆盖与未核验提示。验证任务切换状态、撤销、滚动锚点和第二页。 |
| `MainViewModel.kt` | 去除 DS 指定的文件夹操作时保留按账户的 Room 查询、当前目录成员与缓存窗口并集、今日日期绑定、字段级保存及会话检查。验证两个中枢同一用户 ID 以及快速录入。 |
| `DirectoryPageState.kt` 与 `DirectoryPageStateTest.kt` | 依据新 DTO 调整聚合展示，保留新一轮已收到的 ID、上一窗口、增量保留项及页尾替换规则。验证换页、空页和重启页链。 |
| `Contracts.kt`、`Daos.kt`、`SyncEngine.kt`、`MutationGuards.kt` | 以 DS 的实体形状为准，保留能力、回执、断点和保护记录。旧队列中无法转换的命令须可查看，不得自动丢弃。复跑升级存量库及离线队列。 |
| `TreePage.tsx`、`App.tsx`、`local.ts`、`packages/sync-client/src/index.ts` | 删除旧文件夹字段的读写与展示时，保留任务负载、覆盖、过期恢复、去重、迟到响应保护。调整相关夹具，验证任务状态不受影响。 |
| API 的 `directory-reads.ts`、`sql-statements.ts`、`sql-store.ts`、`sql-tree-store.ts`、`tree-store.ts`、`sync-bootstrap.ts`、`server.ts` | 按 DS 新契约投影和排序，保留账户历史下界、页游标范围、预览截断和快照一致性。用新旧客户端分别读目录并验证过期重启。 |
| 两库迁移、`schema.ts`、`docs/openapi.json`、`scripts/integration-smoke.ts` | 集成前检查迁移号是否碰撞。只调整未应用的迁移编号，同步两库、清单、OpenAPI 和断言。用旧库升级与新库初始化各跑一次。 |

以上是基于当前实现的合并建议。未读取或改动另一个会话的工作树。无需更换离线存储、增加第二套队列或把页面预览当成全局快照。
