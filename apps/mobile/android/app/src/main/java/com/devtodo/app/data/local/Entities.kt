package com.devtodo.app.data.local

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey
import com.devtodo.app.data.model.TaskCategory
import com.devtodo.app.data.model.TaskPriority
import com.devtodo.app.data.model.TaskStatus
import com.devtodo.app.data.model.TimePointType

@Entity(tableName = "projects")
data class ProjectEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val name: String,
    val slug: String,
    val description: String,
    val rank: String,
    val version: Long,
    val archivedAt: String?,
    val createdAt: String,
    val updatedAt: String,
    val pendingSync: Boolean = false
)

@Entity(tableName = "tasks", indices = [Index(value = ["ownerId", "parentFolderId"])])
data class TaskEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val projectId: String?,
    val referenceId: String?,
    val title: String,
    val status: TaskStatus,
    val category: TaskCategory,
    val priority: TaskPriority,
    val rank: String,
    val version: Long,
    val archivedAt: String?,
    val createdAt: String,
    val updatedAt: String,
    val parentFolderId: String? = null,
    val completedAt: String? = null,
    val archivedByOperationId: String? = null,
    val deletedAt: String? = null,
    val pendingSync: Boolean = false
)

@Entity(
    tableName = "folders",
    indices = [
        Index(value = ["ownerId", "parentFolderId"]),
        Index(value = ["ownerId", "archivedAt"]),
    ],
)
data class FolderEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val parentFolderId: String?,
    val title: String,
    val rank: String,
    val version: Long,
    val archivedAt: String?,
    val archivedByOperationId: String? = null,
    val createdAt: String,
    val updatedAt: String,
    val deletedAt: String? = null,
    val pendingSync: Boolean = false,
    // Legacy Room schema columns kept unchanged for rollback/compatibility.
    // New folder UI, ordering and sync payloads ignore these fields.
    val status: TaskStatus = TaskStatus.TODO,
    val completedAt: String? = null,
)

@Entity(
    tableName = "task_steps",
    indices = [Index(value = ["ownerId", "taskId"])],
)
data class TaskStepEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val taskId: String,
    val title: String,
    val noteMarkdown: String,
    val status: TaskStatus,
    val rank: String,
    val completedAt: String?,
    val version: Long,
    val createdAt: String,
    val updatedAt: String,
    val deletedAt: String? = null,
    val pendingSync: Boolean = false
)

@Entity(
    tableName = "workflows",
    indices = [Index(value = ["ownerId", "archivedAt"])],
)
data class WorkflowEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val name: String,
    val rank: String,
    val version: Long,
    val archivedAt: String?,
    val createdAt: String,
    val updatedAt: String,
    val deletedAt: String? = null,
    val pendingSync: Boolean = false
)

@Entity(
    tableName = "workflow_stages",
    indices = [Index(value = ["ownerId", "workflowId"])],
)
data class WorkflowStageEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val workflowId: String,
    val name: String,
    val rank: String,
    val version: Long,
    val createdAt: String,
    val updatedAt: String,
    val deletedAt: String? = null,
    val pendingSync: Boolean = false
)

@Entity(
    tableName = "workflow_task_memberships",
    indices = [
        Index(value = ["ownerId", "workflowId"]),
        Index(value = ["ownerId", "stageId"]),
    ],
)
data class WorkflowTaskMembershipEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val workflowId: String,
    val stageId: String,
    val taskId: String,
    val rank: String,
    val version: Long,
    val createdAt: String,
    val updatedAt: String,
    val deletedAt: String? = null,
    val pendingSync: Boolean = false
)

@Entity(tableName = "archive_operations")
data class ArchiveOperationEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val rootFolderId: String,
    val rootBaseVersion: Long,
    val folderCount: Int,
    val taskCount: Int,
    val createdAt: String,
    val restoredAt: String? = null
)

@Entity(tableName = "notes", indices = [Index(value = ["ownerId", "taskId"])])
data class NoteEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val taskId: String,
    val contentMarkdown: String,
    val version: Long,
    val createdAt: String,
    val updatedAt: String,
    val deletedAt: String? = null,
    val pendingSync: Boolean = false
)

@Entity(tableName = "time_points", indices = [Index(value = ["ownerId", "localDate"])])
data class TimePointEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val type: TimePointType,
    val localDate: String?,
    val title: String?,
    val rank: String,
    val version: Long,
    val reachedAt: String?,
    val archivedAt: String?,
    val createdAt: String,
    val updatedAt: String,
    val deletedAt: String? = null,
    val pendingSync: Boolean = false
)

@Entity(tableName = "placements", indices = [Index(value = ["ownerId", "timePointId"])])
data class PlacementEntity(
    @PrimaryKey val id: String,
    val ownerId: String,
    val taskId: String,
    val timePointId: String,
    val rank: String,
    val version: Long,
    val createdAt: String,
    val updatedAt: String,
    val deletedAt: String? = null,
    val pendingSync: Boolean = false
)

@Entity(tableName = "settings")
data class SettingsEntity(
    @PrimaryKey val ownerId: String,
    val timezone: String,
    val defaultCaptureTarget: String,
    val recentProjectId: String?,
    val weekStartsOn: Int = 1,
    val createdAt: String,
    val updatedAt: String,
    val version: Long = 1,
)

@Entity(tableName = "outbox", indices = [Index(value = ["ownerId", "nextAttemptAt"])])
data class OutboxEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val mutationId: String,
    val clientId: String,
    val ownerId: String,
    val command: String,
    val entityId: String,
    val baseVersion: Long?,
    val occurredAt: String,
    val payloadJson: String,
    val attempts: Int = 0,
    val nextAttemptAt: Long = 0,
    val lastError: String? = null
)

@Entity(tableName = "conflicts")
data class ConflictEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val mutationId: String,
    val ownerId: String,
    val command: String?,
    val entityType: String,
    val entityId: String,
    val localJson: String,
    val serverJson: String,
    val createdAt: String,
    val resolvedAt: String? = null
)

@Entity(tableName = "sync_meta")
data class SyncMetaEntity(
    @PrimaryKey val key: String,
    val value: String
)

@Entity(tableName = "sync_guards", primaryKeys = ["mutationId", "entityType", "entityId"])
data class SyncGuardEntity(val mutationId: String, val entityType: String, val entityId: String)

@Entity(tableName = "remote_changes", primaryKeys = ["entityType", "entityId"])
data class RemoteChangeEntity(val entityType: String, val entityId: String, val version: Long, val json: String)

@Entity(tableName = "bootstrap_rows", primaryKeys = ["entityType", "entityId"])
data class BootstrapRowEntity(val entityType: String, val entityId: String)
