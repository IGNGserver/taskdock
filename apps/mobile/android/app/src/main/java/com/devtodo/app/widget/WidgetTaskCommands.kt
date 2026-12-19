package com.devtodo.app.widget

import android.content.Context
import androidx.room.withTransaction
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.ListenableWorker
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import androidx.work.WorkerParameters
import com.devtodo.app.data.local.NoteEntity
import com.devtodo.app.data.local.PlacementEntity
import com.devtodo.app.data.local.TaskEntity
import com.devtodo.app.data.local.TimePointEntity
import com.devtodo.app.data.model.TaskCategory
import com.devtodo.app.data.model.TaskPriority
import com.devtodo.app.data.model.TaskStatus
import com.devtodo.app.data.model.TimePointType
import com.devtodo.app.data.remote.ApiClient
import com.devtodo.app.data.security.SecureAuthManager
import com.devtodo.app.data.sync.SyncEngine
import com.devtodo.app.data.sync.needsReconciliation
import com.devtodo.app.data.sync.appendRank
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

/**
 * The widget writes through the same local-first contract as the app: mutate
 * Room in one transaction, record an outbox mutation, then let a single
 * background worker reconcile with the Hub.
 *
 * This deliberately does not depend on MainViewModel: a widget action can
 * arrive while the activity (and its ViewModel) is gone.
 */
class WidgetTaskCommands(context: Context) {
    private val appContext = context.applicationContext
    private val auth = SecureAuthManager(appContext)
    private val session = auth.sessionKey
    private val db by lazy { auth.scopedDatabase() }
    private val api by lazy { ApiClient(auth) }
    private val recorder by lazy { SyncEngine(db, api, auth) }

    suspend fun toggleDone(taskId: String, expectedScope: String, expectedVersion: Long): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            require(auth.isLoggedIn) { "登录已失效，请打开 TaskDock 重新登录" }
            val ownerId = auth.ownerId?.takeIf { it.isNotBlank() }
                ?: error("账户信息不可用，请重新登录")
            require(expectedScope == syncScope(session)) { "组件内容已过期，请刷新" }
            db.withTransaction {
                val current = db.taskDao().getTaskById(taskId, ownerId)
                    ?: error("任务已不存在")
                require(current.version == expectedVersion) { "任务已变化，请刷新" }
                val nextStatus = if (current.status == TaskStatus.DONE) TaskStatus.TODO else TaskStatus.DONE
                val now = nowIso()
                db.taskDao().upsertTask(
                    current.copy(
                        status = nextStatus,
                        version = current.version + 1,
                        completedAt = if (nextStatus == TaskStatus.DONE) now else null,
                        updatedAt = now,
                        pendingSync = true,
                    )
                )
                recorder.recordLocalMutation(
                    command = "task.update",
                    entityId = current.id,
                    baseVersion = current.version,
                    payload = mapOf("status" to nextStatus.name),
                    ownerId = ownerId,
                )
                require(auth.ownerId == ownerId && auth.sessionKey == session) { "当前账户或中枢已变化" }
            }
            WidgetUpdater.refreshAll(appContext)
            WidgetSyncWorker.enqueue(appContext, session)
        }
    }

    suspend fun capture(
        title: String,
        parentFolderId: String?,
        localDate: String?,
        expectedScope: String,
    ): Result<String> = withContext(Dispatchers.IO) {
        runCatching {
            require(auth.isLoggedIn) { "登录已失效，请打开 TaskDock 重新登录" }
            val ownerId = auth.ownerId?.takeIf { it.isNotBlank() }
                ?: error("账户信息不可用，请重新登录")
            require(expectedScope == syncScope(session)) { "账户或中枢已变化，请重新打开组件" }
            val normalized = title.trim()
            require(normalized.length <= 500) { "标题最多 500 字" }
            require(normalized.isNotEmpty()) { "任务标题不能为空" }
            if (parentFolderId != null) {
                val folder = db.folderDao().getById(parentFolderId, ownerId)
                require(folder != null && folder.archivedAt == null && folder.deletedAt == null) {
                    "目录已不存在，请重新选择保存位置"
                }
            }
            if (localDate != null) {
                val format = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply {
                    isLenient = false
                    timeZone = java.util.TimeZone.getTimeZone("UTC")
                }
                require(format.format(format.parse(localDate) ?: error("日期无效")) == localDate) {
                    "日期无效"
                }
            }

            val taskId = UUID.randomUUID().toString()
            val noteId = UUID.randomUUID().toString()
            db.withTransaction {
                val now = nowIso()
                val rank = appendRank(db.taskDao().captureRanks(ownerId, parentFolderId))
                db.taskDao().upsertTask(
                    TaskEntity(
                        id = taskId,
                        ownerId = ownerId,
                        projectId = null,
                        referenceId = null,
                        title = normalized,
                        status = TaskStatus.TODO,
                        category = TaskCategory.MISC,
                        priority = TaskPriority.NONE,
                        rank = rank,
                        version = 1,
                        archivedAt = null,
                        createdAt = now,
                        updatedAt = now,
                        parentFolderId = parentFolderId,
                        pendingSync = true,
                    )
                )
                db.noteDao().upsertNote(
                    NoteEntity(
                        id = noteId,
                        ownerId = ownerId,
                        taskId = taskId,
                        contentMarkdown = "",
                        version = 1,
                        createdAt = now,
                        updatedAt = now,
                        pendingSync = true,
                    )
                )
                val point = localDate?.let { datePoint(ownerId, it) }
                val placementId = point?.let { UUID.randomUUID().toString() }
                if (point != null && placementId != null) {
                    val nextRank = appendRank(db.placementDao().getPlacementsByTimePoint(point.id, ownerId)
                        .filter { it.deletedAt == null }
                        .map { it.rank })
                    db.placementDao().upsertPlacement(
                        PlacementEntity(
                            id = placementId,
                            ownerId = ownerId,
                            taskId = taskId,
                            timePointId = point.id,
                            rank = nextRank,
                            version = 1,
                            createdAt = now,
                            updatedAt = now,
                            pendingSync = true,
                        )
                    )
                }
                recorder.recordLocalMutation(
                    command = "task.create",
                    entityId = taskId,
                    baseVersion = null,
                    payload = buildMap {
                        put("parentFolderId", parentFolderId)
                        put("title", normalized)
                        put("noteId", noteId)
                        if (localDate != null && point != null) {
                            put("localDate", localDate)
                            put("datePointId", point.id)
                        }
                        if (placementId != null) put("placementId", placementId)
                    },
                    ownerId = ownerId,
                    additionalEntityKeys = buildSet {
                        if (point != null) add("timePoint" to point.id)
                        if (placementId != null) add("placement" to placementId)
                    },
                )
                require(auth.ownerId == ownerId && auth.sessionKey == session) { "当前账户或中枢已变化" }
            }
            WidgetUpdater.refreshAll(appContext)
            WidgetSyncWorker.enqueue(appContext, session)
            taskId
        }
    }

    private suspend fun datePoint(ownerId: String, localDate: String): TimePointEntity {
        db.timePointDao().getTimePointByDate(ownerId, localDate)?.let { return it }
        val now = nowIso()
        val point = TimePointEntity(
            id = UUID.randomUUID().toString(),
            ownerId = ownerId,
            type = TimePointType.DATE,
            localDate = localDate,
            title = null,
            rank = "1000",
            version = 1,
            reachedAt = null,
            archivedAt = null,
            createdAt = now,
            updatedAt = now,
            pendingSync = true,
        )
        db.timePointDao().upsertTimePoint(point)
        return point
    }

    private fun nowIso(): String =
        SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
            timeZone = java.util.TimeZone.getTimeZone("UTC")
        }.format(Date())
}

internal fun syncScope(session: String): String = java.security.MessageDigest.getInstance("SHA-256")
    .digest(session.toByteArray()).joinToString("") { "%02x".format(it) }

class WidgetSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): ListenableWorker.Result {
        val auth = SecureAuthManager(applicationContext)
        if (!auth.isLoggedIn || auth.ownerId.isNullOrBlank()) return ListenableWorker.Result.success()
        val session = auth.sessionKey
        val ownerId = auth.ownerId ?: return ListenableWorker.Result.success()
        if (inputData.getString("scope") != syncScope(session)) return ListenableWorker.Result.success()
        val db = auth.scopedDatabase()
        suspend fun hasWork() = db.outboxDao().getPendingItems(ownerId).any {
            it.lastError == null || it.needsReconciliation()
        }
        if (inputData.getBoolean("backup", false) && !hasWork()) return ListenableWorker.Result.success()
        val api = ApiClient(auth)
        val engine = SyncEngine(db, api, auth)
        return try {
            if (auth.sessionKey != session) return ListenableWorker.Result.success()
            engine.setNetworkAvailable(true)
            val outcome = engine.triggerSync()
            WidgetUpdater.refreshAll(applicationContext)
            when (outcome) {
                com.devtodo.app.data.sync.SyncOutcome.Continuing -> {
                    // Progress is not a failed network attempt. A fresh continuation
                    // avoids exponential retry delays exceeding the snapshot TTL.
                    enqueue(applicationContext, session, continuation = true)
                    ListenableWorker.Result.success()
                }
                is com.devtodo.app.data.sync.SyncOutcome.Failure ->
                    if (runAttemptCount < 5 && auth.sessionKey == session && hasWork() && engine.syncState.value !in setOf(
                        com.devtodo.app.data.sync.SyncState.AUTH_REQUIRED,
                        com.devtodo.app.data.sync.SyncState.INCOMPATIBLE,
                    )) ListenableWorker.Result.retry() else ListenableWorker.Result.success()
                com.devtodo.app.data.sync.SyncOutcome.Success -> ListenableWorker.Result.success()
            }
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // Keep the outbox durable. The next app foreground or widget tap
            // will try again; a periodic retry storm is worse for a personal
            // task list than a delayed sync.
            ListenableWorker.Result.success()
        } finally {
            engine.stop()
        }
    }

    companion object {
        private const val UNIQUE_NAME = "taskdock-widget-sync"

        fun scheduleBackup(context: Context, session: String) {
            enqueue(context, session, backup = true)
        }

        fun enqueue(
            context: Context,
            session: String = SecureAuthManager(context).sessionKey,
            continuation: Boolean = false,
            backup: Boolean = false,
        ) {
            // A scheduling failure must not turn a committed local edit into
            // an apparent failed save. The foreground engine also observes it.
            runCatching {
                val scope = syncScope(session)
                val delay = when {
                    backup -> 15L
                    continuation -> 1L
                    else -> 0L
                }
                val request = OneTimeWorkRequestBuilder<WidgetSyncWorker>()
                    .setInputData(workDataOf("scope" to scope, "backup" to backup))
                    .setInitialDelay(delay, java.util.concurrent.TimeUnit.SECONDS)
                    .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                    .build()
                val name = if (backup) "taskdock-outbox-backup-$scope" else "$UNIQUE_NAME-$scope"
                val policy = if (backup) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.APPEND_OR_REPLACE
                WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(name, policy, request)
            }.onFailure { android.util.Log.w("TaskDockSync", "stage=scheduleBackup failed") }
        }
    }
}
