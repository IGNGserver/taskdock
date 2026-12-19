package com.devtodo.app.ui.screens

import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.*
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.devtodo.app.data.sync.readableContent
import com.devtodo.app.data.local.OutboxEntity
import com.devtodo.app.data.sync.SyncState
import com.devtodo.app.ui.components.ActionMenu
import com.devtodo.app.ui.components.RowAction
import com.devtodo.app.ui.components.WorkspaceScaffold
import com.devtodo.app.ui.theme.LocalAdaptiveInfo
import com.devtodo.app.ui.theme.TaskDockShapes
import com.devtodo.app.ui.theme.ThemeMode
import com.devtodo.app.widget.WidgetUpdater

/**
 * Material 3 Expressive Settings Screen.
 * Featuring expressive sync status hero card, fluid pill selection chips,
 * and unified surface containers.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun SettingsScreen(
    viewModel: MainViewModel,
    onThemeModeChange: (ThemeMode) -> Unit,
    onDynamicColorChange: (Boolean) -> Unit,
    onPureBlackChange: (Boolean) -> Unit,
    onLogout: () -> Unit,
    onBack: (() -> Unit)? = null,
) {
    val hubInfo by viewModel.hubInfo.collectAsStateWithLifecycle()
    val sync by viewModel.syncState.collectAsStateWithLifecycle()
    val error by viewModel.lastSyncError.collectAsStateWithLifecycle()
    val theme by viewModel.themeMode.collectAsStateWithLifecycle()
    val dynamic by viewModel.dynamicColor.collectAsStateWithLifecycle()
    val black by viewModel.pureBlack.collectAsStateWithLifecycle()
    val pending by viewModel.pendingOutboxItems.collectAsStateWithLifecycle()
    val paused = pending.count {
        it.lastError?.startsWith("CONFLICT:") == true || it.lastError?.startsWith("TERMINAL:") == true
    }
    val conflicts by viewModel.unresolvedConflicts.collectAsStateWithLifecycle()
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val updateState by viewModel.appUpdateState.collectAsStateWithLifecycle()
    val context = LocalContext.current

    var showHub by rememberSaveable { mutableStateOf(false) }
    var hub by rememberSaveable { mutableStateOf(viewModel.authManager.hubOrigin) }
    var confirmOrigin by rememberSaveable { mutableStateOf<String?>(null) }
    var logout by rememberSaveable { mutableStateOf(false) }
    var discard by remember { mutableStateOf<OutboxEntity?>(null) }
    var reviewing by remember { mutableStateOf<OutboxEntity?>(null) }
    var queue by rememberSaveable { mutableStateOf(false) }
    var showTimezone by rememberSaveable { mutableStateOf(false) }
    var hideWidgetTitles by rememberSaveable {
        mutableStateOf(viewModel.authManager.widgetHideTitles)
    }
    val legacyExport = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri ->
        uri?.let(viewModel::exportLegacyCache)
    }
    // Hoisted out of the Scaffold content so Navigation Compose restores it.
    val settingsScroll = rememberScrollState()

    LaunchedEffect(Unit) {
        // Silent unless the user taps 检查更新; the manager throttles this to
        // one request per six hours so opening settings stays cheap.
        viewModel.checkForUpdate(silent = true)
    }

    val adaptive = LocalAdaptiveInfo.current
    WorkspaceScaffold(
        topBar = {
            TopAppBar(
                title = { Text("设置", fontWeight = FontWeight.Medium) },
                navigationIcon = {
                    if (onBack != null) {
                        IconButton(onClick = onBack) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回")
                        }
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
            )
        },
    ) { padding ->
        @Composable
        fun AccountAndSyncSection() {
            // Expressive Sync & Account Card
            ExpressiveSyncSummaryCard(
                username = viewModel.authManager.username ?: "当前账户",
                state = sync,
                pendingCount = pending.size - paused,
                conflictCount = conflicts.size,
                error = error,
                onSync = if (sync == SyncState.INCOMPATIBLE) viewModel::checkHubCompatibility else viewModel::syncNow,
                onReauthenticate = { logout = true },
            )

            // Server Connection Group
            if (viewModel.authManager.hasLegacyCache) {
                ExpressiveSettingsGroup(title = "旧版缓存已保留", description = "旧数据库没有中枢身份，离线队列不会自动上传到当前中枢。") {
                    SettingsActionRow(title = "导出旧缓存与离线队列", subtitle = "包含个人任务数据，请妥善保管；不包含登录凭据", actionLabel = "导出") {
                        legacyExport.launch("taskdock-legacy-cache.json")
                    }
                }
            }
            // Server Connection Group
            ExpressiveSettingsGroup(
                title = "连接",
                description = serverSummary(viewModel.authManager.hubOrigin),
            ) {
                SettingsActionRow(
                    title = "同步兼容性",
                    subtitle = hubInfo ?: "连接后显示中枢和协议版本",
                    actionLabel = "核验",
                ) { viewModel.checkHubCompatibility() }
                SettingsActionRow(
                    title = "中枢服务地址",
                    subtitle = "完整地址只在编辑时显示",
                    actionLabel = "更改",
                ) {
                    hub = viewModel.authManager.hubOrigin
                    showHub = true
                }
            }

            // Sync Queue Group
            ExpressiveSettingsGroup(
                title = "离线同步队列",
                description = "${pending.size - paused} 项待上传 · $paused 项暂停 · ${conflicts.size} 项冲突",
            ) {
                SettingsActionRow(
                    title = "本地待处理队列",
                    subtitle = if (pending.isEmpty() && conflicts.isEmpty()) "队列畅通，无积压操作" else "查看、重试或丢弃离线队列",
                    actionLabel = if (queue) "收起" else "查看",
                ) {
                    queue = !queue
                }

                AnimatedVisibility(
                    visible = queue,
                    enter = fadeIn(com.devtodo.app.ui.theme.TaskDockMotion.springEffectsFast()) +
                        expandVertically(com.devtodo.app.ui.theme.TaskDockMotion.springSpatial()),
                    exit = fadeOut(com.devtodo.app.ui.theme.TaskDockMotion.springEffectsFast()) +
                        shrinkVertically(com.devtodo.app.ui.theme.TaskDockMotion.springSpatial()),
                ) {
                    Column(Modifier.padding(bottom = 8.dp)) {
                        val unresolved = conflicts.associateBy { it.mutationId }
                        val pendingIds = pending.map { it.mutationId }.toSet()
                        conflicts.filter { it.mutationId !in pendingIds }.forEach { old ->
                            Text("旧版冲突未关联到队列，请长按复制后核对", Modifier.padding(horizontal = 16.dp))
                            androidx.compose.foundation.text.selection.SelectionContainer {
                                Text(old.localJson, Modifier.padding(16.dp))
                            }
                        }
                        pending.forEach { item ->
                            val conflict = item.lastError?.startsWith("CONFLICT:") == true
                            val rejected = item.lastError?.startsWith("TERMINAL:") == true
                            val label = when {
                                conflict -> "版本冲突，点按核对"
                                rejected -> "未能提交，点按查看原文并修正"
                                item.mutationId in unresolved -> "已重新排队，等待中枢确认"
                                else -> "已存本机，等待提交"
                            }
                            ListItem(
                                headlineContent = { Text(label) },
                                supportingContent = {
                                    Text("${item.command} · ${item.readableContent().take(80)}", maxLines = 3)
                                },
                                trailingContent = {
                                    ActionMenu(
                                        "待提交操作",
                                        buildList {
                                            add(RowAction("查看或处理") { reviewing = item })
                                            if (!conflict) add(RowAction("立即重试") { viewModel.retryOutboxItem(item) })
                                            add(RowAction("丢弃操作", destructive = true) { discard = item })
                                        },
                                    )
                                },
                                modifier = Modifier.clickable { reviewing = item },
                                colors = transparentListItemColors(),
                            )
                        }
                    }
                }
            }

            // About & Updates Group
            AppUpdateSettingsSection(
                state = updateState,
                onCheck = { viewModel.checkForUpdate(silent = false) },
                onChannelChange = viewModel::setUpdateChannel,
                onDownload = viewModel::downloadUpdate,
                onCancelDownload = viewModel::cancelUpdateDownload,
                onInstall = viewModel::requestInstallDownloadedUpdate,
            )

            // Data & Actions Group
            ExpressiveSettingsGroup(title = "数据与账户") {
                SettingsActionRow(
                    title = "退出当前账户",
                    subtitle = "本地任务将安全保留；未提交操作需重新登录原账户同步。",
                    actionLabel = "退出",
                    destructive = true,
                ) {
                    logout = true
                }
            }
        }

        @Composable
        fun PreferencesAndWidgetsSection() {
            // Date & Regional Group
            ExpressiveSettingsGroup(
                title = "日期与安排设置",
                description = "日期规划与今日视图的时间准则。",
            ) {
                SettingsActionRow(
                    title = "工作区时区",
                    subtitle = timezoneLabel(settings?.timezone ?: "Asia/Shanghai"),
                    actionLabel = "更改",
                ) {
                    showTimezone = true
                }

                ExpressiveChoiceRow(
                    title = "每周起始日",
                    options = listOf(1 to "周一", 0 to "周日"),
                    selected = settings?.weekStartsOn ?: 1,
                    onSelect = { viewModel.updateSettings(weekStartsOn = it) },
                )

                ExpressiveChoiceRow(
                    title = "新记录默认存入",
                    options = listOf("ROOT" to "根目录", "RECENT_FOLDER" to "最近文件夹"),
                    selected = settings?.defaultCaptureTarget ?: "ROOT",
                    onSelect = { viewModel.updateSettings(defaultCaptureTarget = it) },
                )
            }

            // Appearance & Themes Group
            ExpressiveSettingsGroup(
                title = "外观与主题",
                description = "采用 Material 3 Expressive 色阶与动效。",
            ) {
                ExpressiveChoiceRow(
                    title = "色彩模式",
                    options = listOf(
                        ThemeMode.SYSTEM to "跟随系统",
                        ThemeMode.LIGHT to "浅色",
                        ThemeMode.DARK to "深色",
                    ),
                    selected = theme,
                    onSelect = onThemeModeChange,
                )

                ExpressiveSwitchRow(
                    title = "Material You 动态配色",
                    subtitle = if (Build.VERSION.SDK_INT >= 31) "提取系统壁纸颜色呈现" else "需要 Android 12 或更新版本",
                    checked = dynamic,
                    onCheckedChange = onDynamicColorChange,
                    enabled = Build.VERSION.SDK_INT >= 31,
                )

                ExpressiveSwitchRow(
                    title = "AMOLED 纯黑底色",
                    subtitle = "在深色模式下使用纯黑背景降低能耗",
                    checked = black,
                    onCheckedChange = onPureBlackChange,
                )
            }

            // Home-screen widgets
            ExpressiveSettingsGroup(
                title = "桌面小组件",
                description = "小组件可在桌面长按空白处添加；这里只控制标题隐私。",
            ) {
                ExpressiveSwitchRow(
                    title = "隐藏任务标题",
                    subtitle = "桌面只显示日期、数量与状态；任务内容仍可点开查看",
                    checked = hideWidgetTitles,
                    onCheckedChange = {
                        hideWidgetTitles = it
                        viewModel.authManager.widgetHideTitles = it
                        WidgetUpdater.refreshAll(context)
                    },
                )
            }
        }

        if (adaptive.useTwoPane) {
            Row(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(padding)
                    .verticalScroll(settingsScroll)
                    .padding(horizontal = 8.dp, vertical = 8.dp)
                    .padding(bottom = 48.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(
                    modifier = Modifier.weight(0.45f),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    AccountAndSyncSection()
                }
                Column(
                    modifier = Modifier.weight(0.55f),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    PreferencesAndWidgetsSection()
                }
            }
        } else {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(padding)
                    .verticalScroll(settingsScroll)
                    .padding(bottom = 48.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                AccountAndSyncSection()
                PreferencesAndWidgetsSection()
            }
        }
    }

    if (showTimezone) {
    AlertDialog(
        onDismissRequest = { showTimezone = false },
        title = { Text("选择工作区时区") },
        text = {
            Column(Modifier.selectableGroup()) {
                listOf(
                    "Asia/Shanghai" to "中国标准时间 (UTC+08:00)",
                    "Asia/Tokyo" to "日本标准时间 (UTC+09:00)",
                    "UTC" to "协调世界时 (UTC)",
                    "America/Los_Angeles" to "太平洋时间 (US/Pacific)",
                ).forEach { (value, label) ->
                    val selected = settings?.timezone == value
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TaskDockShapes.Medium)
                            .selectable(
                                selected = selected,
                                role = Role.RadioButton,
                                onClick = {
                                    viewModel.updateSettings(timezone = value)
                                    showTimezone = false
                                },
                            )
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(selected = selected, onClick = null)
                        Spacer(Modifier.width(12.dp))
                        Text(label, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = { showTimezone = false }) { Text("取消") } },
    )
    }

    if (showHub) {
    AlertDialog(
        onDismissRequest = { showHub = false },
        title = { Text("配置服务器中枢地址") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = hub,
                    onValueChange = { hub = it },
                    label = { Text("中枢服务地址") },
                    singleLine = true,
                    shape = TaskDockShapes.Medium,
                    isError = hub.isNotBlank() && normalizedHubOrigin(hub) == null,
                    supportingText = {
                        Text(
                            if (hub.startsWith("http://")) "HTTP 明文传输仅建议在家庭内网或受信任局域网使用。"
                            else "请输入 HTTP 或 HTTPS 完整地址（例如 https://todo.example.com）。"
                        )
                    },
                )
                if (pending.isNotEmpty()) {
                    Text("当前有未同步操作，请等待同步完毕后再切换服务器。", color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = normalizedHubOrigin(hub) != null && pending.isEmpty(),
                onClick = {
                    val origin = normalizedHubOrigin(hub)!!
                    showHub = false
                    if (origin != viewModel.authManager.hubOrigin) confirmOrigin = origin
                    else viewModel.showMessage("服务器地址未改变")
                },
            ) {
                Text("保存")
            }
        },
        dismissButton = { TextButton(onClick = { showHub = false }) { Text("取消") } },
    )
    }

    confirmOrigin?.let { origin ->
    AlertDialog(
        onDismissRequest = { confirmOrigin = null },
        title = { Text("切换服务器并重新登录？") },
        text = { Text("将切换连接至 $origin。当前本地已缓存任务仍会保留。") },
        confirmButton = {
            TextButton(
                onClick = {
                    onLogout()
                    viewModel.authManager.hubOrigin = origin
                    confirmOrigin = null
                }
            ) {
                Text("切换并登录")
            }
        },
        dismissButton = { TextButton(onClick = { confirmOrigin = null }) { Text("取消") } },
    )
    }

    if (logout) {
    AlertDialog(
        onDismissRequest = { logout = false },
        title = { Text("退出登录？") },
        text = {
            Text(
                if (pending.isEmpty()) "退出后本地任务仍然保留，再次登录即可恢复云端同步。"
                else "注意：还有 ${pending.size} 项操作未提交至中枢。退出后须重新登录当前账户才能继续上传。"
            )
        },
        confirmButton = { TextButton(onClick = onLogout) { Text("确认退出") } },
        dismissButton = { TextButton(onClick = { logout = false }) { Text("取消") } },
    )
    }

    discard?.let { item ->
        var affected by remember(item) { mutableStateOf<List<OutboxEntity>?>(null) }
        var errorMessage by remember(item) { mutableStateOf<String?>(null) }
        LaunchedEffect(item) {
            try {
                affected = viewModel.discardPreview(item)
            } catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled
            } catch (_: Exception) { errorMessage = "队列已变化，请重新查看" }
        }
        AlertDialog(
            onDismissRequest = { discard = null },
            title = { Text("确认放弃这些本地修改？") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    Text("联网核对后将按中枢版本恢复。下列操作及关联修改会从本机移除，已上传的内容不会撤回。")
                    if (affected == null) Text(errorMessage ?: "正在核对影响范围…")
                    affected.orEmpty().forEach {
                        Text("• ${it.command}　${it.readableContent().take(100)}", Modifier.padding(top = 8.dp))
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !affected.isNullOrEmpty(),
                    onClick = {
                        affected?.let { viewModel.discardOutboxItem(item, it) }
                        discard = null
                    },
                ) { Text("放弃 ${affected?.size ?: 0} 项", color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { discard = null }) { Text("取消") } },
        )
    }

    reviewing?.let { item ->
        com.devtodo.app.ui.components.ConflictResolutionDialog(
            item = item,
            conflict = conflicts.firstOrNull { it.mutationId == item.mutationId },
            viewModel = viewModel,
            onDismiss = { reviewing = null },
            onDiscard = { reviewing = null; discard = item },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ExpressiveSyncSummaryCard(
    username: String,
    state: SyncState,
    pendingCount: Int,
    conflictCount: Int,
    error: String?,
    onSync: () -> Unit,
    onReauthenticate: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val containerColor = when (state) {
        SyncState.AUTH_REQUIRED -> colors.errorContainer
        SyncState.ERROR, SyncState.SERVER_UNAVAILABLE, SyncState.INCOMPATIBLE -> colors.secondaryContainer
        SyncState.OFFLINE -> colors.surfaceContainerHigh
        SyncState.SYNCING, SyncState.IDLE -> colors.primaryContainer
    }
    val containerContentColor = when (state) {
        SyncState.AUTH_REQUIRED -> colors.onErrorContainer
        SyncState.ERROR, SyncState.SERVER_UNAVAILABLE, SyncState.INCOMPATIBLE -> colors.onSecondaryContainer
        SyncState.OFFLINE -> colors.onSurface
        SyncState.SYNCING, SyncState.IDLE -> colors.onPrimaryContainer
    }
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp),
        shape = TaskDockShapes.LargeIncreased,
            color = containerColor,
        tonalElevation = 2.dp,
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    shape = TaskDockShapes.FullPill,
                    color = colors.primary,
                    modifier = Modifier.size(46.dp),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Text(
                            text = username.take(1).uppercase(),
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.Medium,
                            color = colors.onPrimary,
                        )
                    }
                }

                Spacer(Modifier.width(14.dp))

                Column(Modifier.weight(1f)) {
                    Text(
                        text = username,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Medium,
                        color = containerContentColor,
                    )
                    AnimatedContent(
                        targetState = syncStateLabel(state),
                        label = "syncStateLabel",
                    ) { label ->
                        Text(
                            text = "同步状态: $label",
                            style = MaterialTheme.typography.bodySmall,
                            color = containerContentColor.copy(alpha = 0.8f),
                        )
                    }
                }

                if (state == SyncState.SYNCING) {
                    CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.5.dp)
                }
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Surface(
                    shape = TaskDockShapes.FullPill,
                    color = colors.surface.copy(alpha = 0.8f),
                ) {
                    Text(
                        text = "$pendingCount 项待提交",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.onSurface,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    )
                }

                if (conflictCount > 0) {
                    Surface(
                        shape = TaskDockShapes.FullPill,
                        color = colors.errorContainer,
                    ) {
                        Text(
                            text = "$conflictCount 项冲突待解决",
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.onErrorContainer,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        )
                    }
                }
            }

            if (error != null) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Icon(Icons.Default.ErrorOutline, null, tint = colors.error, modifier = Modifier.size(18.dp))
                    Text(error, color = colors.error, style = MaterialTheme.typography.bodySmall)
                }
            }

            FilledTonalButton(
                onClick = if (state == SyncState.AUTH_REQUIRED) onReauthenticate else onSync,
                enabled = state != SyncState.SYNCING,
                shape = TaskDockShapes.FullPill,
                modifier = Modifier.fillMaxWidth(),
            ) {
                AnimatedContent(targetState = state, label = "syncAction") { currentState ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            imageVector = if (currentState == SyncState.AUTH_REQUIRED) Icons.Default.AccountCircle else Icons.Default.CloudSync,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            when (currentState) {
                                SyncState.AUTH_REQUIRED -> "重新验证账户"
                                SyncState.SYNCING -> "正在双向同步…"
                                SyncState.OFFLINE -> "检查网络并重连"
                                SyncState.ERROR, SyncState.SERVER_UNAVAILABLE -> "重试同步"
                                SyncState.INCOMPATIBLE -> "检查版本协议"
                                SyncState.IDLE -> "立即同步"
                            }
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun ExpressiveSettingsGroup(
    title: String,
    description: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp),
        shape = TaskDockShapes.LargeIncreased,
        color = MaterialTheme.colorScheme.surfaceContainerLow,
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.Medium,
                )
                if (description != null) {
                    Text(
                        text = description,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            content()
        }
    }
}

@Composable
internal fun SettingsActionRow(
    title: String,
    subtitle: String,
    actionLabel: String,
    destructive: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp)
            .animateContentSize(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = FontWeight.Medium,
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        FilledTonalButton(
            onClick = onClick,
            enabled = enabled,
            shape = TaskDockShapes.FullPill,
            colors = if (destructive) {
                ButtonDefaults.filledTonalButtonColors(
                    containerColor = MaterialTheme.colorScheme.errorContainer,
                    contentColor = MaterialTheme.colorScheme.onErrorContainer,
                )
            } else {
                ButtonDefaults.filledTonalButtonColors()
            },
        ) {
            Text(actionLabel)
        }
    }
}

@Composable
private fun <T> ExpressiveChoiceRow(
    title: String,
    options: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.bodyLarge,
            fontWeight = FontWeight.Medium,
        )
        Row(
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            options.forEach { (value, label) ->
                val isSelected = selected == value
                FilterChip(
                    selected = isSelected,
                    onClick = { onSelect(value) },
                    label = { Text(label) },
                    shape = TaskDockShapes.FullPill,
                    modifier = Modifier.heightIn(min = 48.dp),
                )
            }
        }
    }
}

@Composable
private fun ExpressiveSwitchRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    enabled: Boolean = true,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = FontWeight.Medium,
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        Switch(
            checked = checked,
            onCheckedChange = onCheckedChange,
            enabled = enabled,
        )
    }
}

@Composable
private fun transparentListItemColors() =
    ListItemDefaults.colors(containerColor = MaterialTheme.colorScheme.surface)

private fun syncStateLabel(state: SyncState): String =
    when (state) {
        SyncState.IDLE -> "空闲 · 核验时间和上传进度见上方"
        SyncState.SYNCING -> "正在与中枢双向同步…"
        SyncState.OFFLINE -> "离线（本地优先工作）"
        SyncState.ERROR -> "同步出错，可手动重试"
        SyncState.AUTH_REQUIRED -> "会话已过期，请重新登录"
        SyncState.SERVER_UNAVAILABLE -> "中枢服务无法连接"
        SyncState.INCOMPATIBLE -> "已暂停同步，请核对中枢与版本"
    }

private fun serverSummary(origin: String): String =
    run {
        val host = origin.substringAfter("://", origin).substringBefore('/').substringBefore('?')
        when {
            origin.startsWith("http://10.") ||
                origin.startsWith("http://192.168.") ||
                origin.startsWith("http://172.") -> "局域网中枢 · $host"
            origin.startsWith("https://") -> "安全中枢 · $host"
            origin.startsWith("http://") -> "HTTP 中枢 · $host"
            else -> "已配置的中枢"
        }
    }

private fun timezoneLabel(tz: String): String =
    when (tz) {
        "Asia/Shanghai" -> "中国标准时间 (Asia/Shanghai)"
        "Asia/Tokyo" -> "日本标准时间 (Asia/Tokyo)"
        "UTC" -> "协调世界时 (UTC)"
        else -> tz
    }
