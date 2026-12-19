package com.devtodo.app.ui.components

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.devtodo.app.data.local.ConflictEntity
import com.devtodo.app.data.local.OutboxEntity
import com.devtodo.app.data.sync.conflictSnapshot
import com.devtodo.app.data.sync.editableField
import com.devtodo.app.data.sync.readableContent
import com.devtodo.app.ui.screens.MainViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.*

@Composable
fun ConflictResolutionDialog(
    item: OutboxEntity,
    conflict: ConflictEntity?,
    viewModel: MainViewModel,
    onDismiss: () -> Unit,
    onDiscard: () -> Unit,
) {
    val hasConflict = item.lastError?.startsWith("CONFLICT:") == true
    val rejected = item.lastError?.startsWith("TERMINAL:") == true
    val field = remember(item) { item.editableField() }
    val original = remember(item) {
        field?.let { Json.parseToJsonElement(item.payloadJson).jsonObject[it]?.jsonPrimitive?.content }
    }
    var text by remember(item) { mutableStateOf(original.orEmpty()) }
    var remote by remember(item, conflict) {
        mutableStateOf(conflict?.serverJson?.let(::conflictSnapshot))
    }
    var loading by remember(item) { mutableStateOf(false) }
    val version = (remote?.get("version") as? JsonPrimitive)?.longOrNull
    LaunchedEffect(item, conflict) {
        if (hasConflict && version == null && item.command in setOf("task.update", "note.update")) {
            loading = true
            try {
                remote = viewModel.readConflictVersion(item)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                remote = null
            } finally {
                loading = false
            }
        }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(when {
                hasConflict -> "核对两个版本"
                rejected -> "本地操作未能提交"
                else -> "等待中枢确认"
            })
        },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("本机 · ${item.command}", style = MaterialTheme.typography.labelLarge)
                SelectionContainer { Text(item.readableContent()) }
                if (hasConflict) {
                    Text(when {
                        loading -> "正在读取中枢版本…"
                        version == null -> "暂时无法确定中枢版本，已保留本地修改。联网后重新打开此页核对。"
                        else -> "中枢 · 版本 $version"
                    }, style = MaterialTheme.typography.labelLarge)
                    remote?.let { snapshot ->
                        val values = listOf("title", "contentMarkdown", "name", "status", "localDate").mapNotNull {
                            (snapshot[it] as? JsonPrimitive)?.contentOrNull
                        }
                        SelectionContainer { Text(values.joinToString("\n").ifBlank { "无可预览的正文" }) }
                    }
                }
                if (rejected) {
                    val reason = item.lastError.orEmpty().substringAfter("TERMINAL:").removePrefix("RECONCILED:")
                    val message = runCatching {
                        Json.parseToJsonElement(reason).jsonObject["message"]?.jsonPrimitive?.content
                    }.getOrNull()
                    Text(message ?: when {
                        "CLIENT_UPGRADE_REQUIRED" in reason -> "本地操作需要新版客户端支持"
                        "DEPENDENCY_REJECTED" in reason -> "请先处理前一项未提交的修改"
                        "payload exceeds" in reason -> "内容超过单次提交上限，请缩短后重试"
                        else -> "中枢未接受此操作，原文可长按复制"
                    })
                }
                if ((hasConflict || rejected) && field != null) {
                    OutlinedTextField(
                        value = text,
                        onValueChange = { text = it },
                        label = { Text(if (field == "title") "修正标题" else "修正备注") },
                        minLines = 2,
                        maxLines = 8,
                        isError = field == "title" && text.trim().length !in 1..500,
                    )
                }
                TextButton(onClick = onDiscard) { Text("查看放弃本地修改的影响", color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            val changed = original != null && text != original
            TextButton(
                enabled = (!hasConflict || (conflict != null && version != null)) &&
                    (field != "title" || text.trim().length in 1..500),
                onClick = {
                    if (hasConflict) {
                        if (conflict != null) remote?.let {
                            viewModel.resolveConflict(conflict, it, text.takeIf { changed }, onDismiss)
                        }
                    } else viewModel.retryOutboxItem(item, text.takeIf { changed }, onDismiss)
                },
            ) {
                Text(when {
                    changed -> "提交修正"
                    hasConflict -> "保留本地并重试"
                    else -> "重新提交"
                })
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("稍后处理") } },
    )
}
