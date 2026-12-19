package com.devtodo.app.ui.components

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Warning
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.devtodo.app.data.sync.SyncState
import com.devtodo.app.data.sync.isRecentlyConfirmed
import com.devtodo.app.ui.screens.MainViewModel
import kotlinx.coroutines.delay
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
internal fun rememberGlobalVerification(viewModel: MainViewModel): Boolean {
    val confirmedAt by viewModel.lastConfirmedAt.collectAsStateWithLifecycle()
    val progress by viewModel.loadProgress.collectAsStateWithLifecycle()
    val state by viewModel.syncState.collectAsStateWithLifecycle()
    val now by produceState(System.currentTimeMillis(), confirmedAt) {
        while (true) {
            value = System.currentTimeMillis()
            delay(15_000)
        }
    }
    return progress.complete && (state == SyncState.IDLE || state == SyncState.SYNCING) &&
        isRecentlyConfirmed(confirmedAt, now, viewModel.freshnessWindowMs)
}

@Composable
fun SyncStatusBanner(viewModel: MainViewModel, pageKey: String, openSettings: () -> Unit = {}) {
    val state by viewModel.syncState.collectAsStateWithLifecycle()
    val progress by viewModel.loadProgress.collectAsStateWithLifecycle()
    val cached by viewModel.hasCachedData.collectAsStateWithLifecycle()
    val error by viewModel.lastSyncError.collectAsStateWithLifecycle()
    val confirmedAt by viewModel.lastConfirmedAt.collectAsStateWithLifecycle()
    val pages by viewModel.pageLoads.collectAsStateWithLifecycle()
    val pending by viewModel.pendingOutboxItems.collectAsStateWithLifecycle()
    val page = pages[pageKey]
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(confirmedAt, page?.loadedAt) {
        while (true) {
            now = System.currentTimeMillis()
            delay(15_000)
        }
    }
    val recent = isRecentlyConfirmed(confirmedAt, now, viewModel.freshnessWindowMs)
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val dateMatches = pageKey != "today" ||
        page?.localDate == com.devtodo.app.ui.screens.currentLocalDate(settings?.timezone ?: "Asia/Shanghai", Date(now))
    val pageVerified = dateMatches && page?.let {
        it.error == null && isRecentlyConfirmed(it.loadedAt, now, viewModel.freshnessWindowMs)
    } == true
    val checking = state == SyncState.SYNCING || page?.loading == true
    fun time(at: Long) = SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(at))
    val checkedLabel = listOfNotNull(
        when {
            page?.unsupported == true -> "本页随全局更新"
            !dateMatches || page == null || page.loadedAt == 0L -> null
            page.partial -> "部分页面数据 ${time(page.loadedAt)}"
            else -> "本页读取 ${time(page.loadedAt)}"
        },
        if (confirmedAt > 0) "全局上次核验 ${time(confirmedAt)}" else "全局尚未核验",
    ).joinToString(" · ")
    val content = resolveSyncBanner(
        state = state,
        progress = progress,
        cached = cached,
        recent = recent,
        checking = checking,
        pageError = page?.error,
        pendingCount = pending.count {
            it.lastError?.startsWith("CONFLICT:") != true && it.lastError?.startsWith("TERMINAL:") != true
        },
        lastSyncError = error,
        checkedLabel = checkedLabel,
        pageVerified = pageVerified,
        pendingIssue = when {
            pending.any { it.lastError?.startsWith("CONFLICT:") == true } -> "有同步冲突需要处理"
            pending.any { it.lastError?.startsWith("TERMINAL:CLIENT_UPGRADE_REQUIRED") == true } -> "请更新客户端后处理本地操作"
            pending.any { it.lastError?.startsWith("TERMINAL:") == true } -> "有本地操作被中枢拒绝"
            else -> null
        },
    )

    if (content.mode == SyncBannerMode.COMPACT) {
        Row(
            modifier = Modifier.fillMaxWidth()
                .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
                .padding(horizontal = 16.dp, vertical = 4.dp)
                .testTag("sync-last-confirmed"),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (content.showProgress) {
                CircularProgressIndicator(
                    modifier = Modifier.size(12.dp),
                    strokeWidth = 1.5.dp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(
                content.message,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        return
    }

    val isError = content.mode == SyncBannerMode.ERROR
    val colors = MaterialTheme.colorScheme
    Surface(
        color = if (isError) colors.errorContainer else colors.secondaryContainer,
        contentColor = if (isError) colors.onErrorContainer else colors.onSecondaryContainer,
        modifier = Modifier.fillMaxWidth()
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
            .testTag("sync-status-banner")
            .semantics { liveRegion = LiveRegionMode.Polite },
    ) {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(
                    if (isError) Icons.Default.Warning else Icons.Default.Info,
                    contentDescription = null,
                    modifier = Modifier.size(20.dp),
                )
                Column(Modifier.weight(1f)) {
                    Text(content.message, style = MaterialTheme.typography.labelLarge)
                    content.detail?.let {
                        Text(it, style = MaterialTheme.typography.labelSmall)
                    }
                }
                if (state == SyncState.INCOMPATIBLE) {
                    TextButton(onClick = viewModel::checkHubCompatibility) { Text("复查") }
                } else if (!content.showRetry && pending.isNotEmpty()) {
                    TextButton(onClick = openSettings) { Text("查看") }
                } else if (content.showRetry) {
                    TextButton(onClick = viewModel::retryCurrentPage) { Text("重试") }
                }
            }
            if (content.showProgress) {
                LinearProgressIndicator(Modifier.fillMaxWidth().padding(top = 4.dp))
            }
        }
    }
}
