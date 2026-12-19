package com.devtodo.app.data.local

import androidx.room.*
import com.devtodo.app.data.model.TaskStatus
import kotlinx.coroutines.flow.Flow

@Dao
interface ProjectDao {
    @Query("SELECT * FROM projects WHERE ownerId = :ownerId AND archivedAt IS NULL ORDER BY $RANK_ORDER ASC")
    fun getAllProjectsFlow(ownerId: String): Flow<List<ProjectEntity>>

    @Query("SELECT * FROM projects WHERE id = :id AND ownerId = :ownerId")
    suspend fun getProjectById(id: String, ownerId: String): ProjectEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertProjects(projects: List<ProjectEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertProject(project: ProjectEntity)

    @Query("UPDATE projects SET pendingSync = 0 WHERE ownerId = :ownerId AND id = :id")
    suspend fun markSynced(ownerId: String, id: String)

    @Query("DELETE FROM projects WHERE id = :id AND ownerId = :ownerId")
    suspend fun deleteProject(id: String, ownerId: String)
}

@Dao
interface FolderDao {
    @Query("SELECT * FROM folders WHERE ownerId = :ownerId AND deletedAt IS NULL AND archivedAt IS NULL AND ((:parent IS NULL AND parentFolderId IS NULL) OR parentFolderId = :parent) AND (id IN (:ids) OR pendingSync = 1) ORDER BY $RANK_ORDER, id")
    fun directoryMembers(ownerId: String, parent: String?, ids: List<String>): Flow<List<FolderEntity>>
    @Query("SELECT * FROM folders WHERE ownerId = :ownerId AND deletedAt IS NULL AND archivedAt IS NULL AND ((:parentFolderId IS NULL AND parentFolderId IS NULL) OR parentFolderId = :parentFolderId) ORDER BY $RANK_ORDER ASC, id ASC")
    fun getChildrenFlow(ownerId: String, parentFolderId: String?): Flow<List<FolderEntity>>

    @Query("SELECT * FROM folders WHERE ownerId = :ownerId AND id = :id LIMIT 1")
    suspend fun getById(id: String, ownerId: String): FolderEntity?

    @Query("SELECT * FROM folders WHERE ownerId = :ownerId AND deletedAt IS NULL ORDER BY $RANK_ORDER ASC, id ASC")
    fun getAllFlow(ownerId: String): Flow<List<FolderEntity>>

    @Query("SELECT * FROM folders WHERE ownerId = :ownerId AND deletedAt IS NULL")
    suspend fun getAll(ownerId: String): List<FolderEntity>

    @Query("SELECT id FROM folders WHERE ownerId = :ownerId AND pendingSync = 1")
    suspend fun getPendingIds(ownerId: String): List<String>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(folder: FolderEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(folders: List<FolderEntity>)

    @Query("UPDATE folders SET pendingSync = 0 WHERE ownerId = :ownerId AND id = :id")
    suspend fun markSynced(ownerId: String, id: String)

    @Query("DELETE FROM folders WHERE ownerId = :ownerId AND pendingSync = 0")
    suspend fun clearNonPending(ownerId: String)
}

@Dao
interface TaskDao {
    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND deletedAt IS NULL AND archivedAt IS NULL AND ((:parent IS NULL AND parentFolderId IS NULL) OR parentFolderId = :parent) AND (id IN (:ids) OR pendingSync = 1) ORDER BY CASE status WHEN 'IN_PROGRESS' THEN 0 WHEN 'TODO' THEN 1 ELSE 2 END, $RANK_ORDER, id")
    fun directoryMembers(ownerId: String, parent: String?, ids: List<String>): Flow<List<TaskEntity>>
    @Query("SELECT EXISTS(SELECT 1 FROM tasks WHERE ownerId = :ownerId AND deletedAt IS NULL) OR EXISTS(SELECT 1 FROM folders WHERE ownerId = :ownerId AND deletedAt IS NULL)")
    fun hasCacheFlow(ownerId: String): Flow<Boolean>
    @Query("SELECT parentFolderId, status FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL")
    fun locationsFlow(ownerId: String): Flow<List<TaskLocation>>
    @Query("SELECT COUNT(*) AS total, COALESCE(SUM(status = 'DONE'), 0) AS done FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL AND ((:parent IS NULL AND parentFolderId IS NULL) OR parentFolderId = :parent)")
    fun directoryCounts(ownerId: String, parent: String?): Flow<DirectoryCounts>
    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL AND ((:parent IS NULL AND parentFolderId IS NULL) OR parentFolderId = :parent) AND (id IN (:pinnedIds) OR id IN (SELECT id FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL AND ((:parent IS NULL AND parentFolderId IS NULL) OR parentFolderId = :parent) ORDER BY CASE status WHEN 'IN_PROGRESS' THEN 0 WHEN 'TODO' THEN 1 ELSE 2 END, $RANK_ORDER, id LIMIT :limit)) ORDER BY CASE status WHEN 'IN_PROGRESS' THEN 0 WHEN 'TODO' THEN 1 ELSE 2 END, $RANK_ORDER, id")
    fun directoryWindow(ownerId: String, parent: String?, limit: Int, pinnedIds: List<String>): Flow<List<TaskEntity>>
    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND projectId IS NULL AND category = 'MISC' AND archivedAt IS NULL ORDER BY $RANK_ORDER ASC")
    fun getInboxTasksFlow(ownerId: String): Flow<List<TaskEntity>>

    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND projectId = :projectId AND archivedAt IS NULL ORDER BY $RANK_ORDER ASC")
    fun getTasksByProjectFlow(projectId: String, ownerId: String): Flow<List<TaskEntity>>

    @Query("SELECT * FROM tasks WHERE id = :id AND ownerId = :ownerId AND deletedAt IS NULL")
    suspend fun getTaskById(id: String, ownerId: String): TaskEntity?

    @Query("SELECT * FROM tasks WHERE id = :id AND ownerId = :ownerId LIMIT 1")
    suspend fun getTaskByIdIncludingDeleted(id: String, ownerId: String): TaskEntity?

    @Query("SELECT * FROM tasks WHERE id = :id AND ownerId = :ownerId AND deletedAt IS NULL")
    fun getTaskByIdFlow(id: String, ownerId: String): Flow<TaskEntity?>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertTasks(tasks: List<TaskEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertTask(task: TaskEntity)

    @Query("DELETE FROM tasks WHERE id = :id AND ownerId = :ownerId")
    suspend fun deleteTask(id: String, ownerId: String)

    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NOT NULL AND deletedAt IS NULL ORDER BY updatedAt DESC")
    fun getArchivedTasksFlow(ownerId: String): Flow<List<TaskEntity>>

    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL AND ((:parentFolderId IS NULL AND parentFolderId IS NULL) OR parentFolderId = :parentFolderId) ORDER BY CASE status WHEN 'IN_PROGRESS' THEN 0 WHEN 'TODO' THEN 1 ELSE 2 END, $RANK_ORDER ASC, id ASC")
    fun getTreeTasksByParentFlow(parentFolderId: String?, ownerId: String): Flow<List<TaskEntity>>

    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL ORDER BY CASE status WHEN 'IN_PROGRESS' THEN 0 WHEN 'TODO' THEN 1 ELSE 2 END, $RANK_ORDER ASC, id ASC")
    fun getTreeTasksFlow(ownerId: String): Flow<List<TaskEntity>>

    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL AND status != 'DONE' ORDER BY CASE status WHEN 'IN_PROGRESS' THEN 0 WHEN 'TODO' THEN 1 ELSE 2 END, $RANK_ORDER ASC, id ASC LIMIT :limit")
    suspend fun getOpenTasks(ownerId: String, limit: Int): List<TaskEntity>

    @Query("SELECT COUNT(*) FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL AND status != 'DONE'")
    suspend fun countOpenTasks(ownerId: String): Int

    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL AND status = 'DONE' AND completedAt IS NOT NULL AND completedAt >= :since ORDER BY completedAt DESC, id ASC LIMIT :limit")
    suspend fun getRecentlyCompleted(ownerId: String, since: String, limit: Int): List<TaskEntity>

    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL AND status != 'DONE' AND ((:parentFolderId IS NULL AND parentFolderId IS NULL) OR parentFolderId = :parentFolderId) ORDER BY CASE status WHEN 'IN_PROGRESS' THEN 0 WHEN 'TODO' THEN 1 ELSE 2 END, $RANK_ORDER ASC, id ASC LIMIT :limit")
    suspend fun getOpenTasksInFolder(ownerId: String, parentFolderId: String?, limit: Int): List<TaskEntity>

    @Query("SELECT COUNT(*) FROM tasks WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL AND status != 'DONE' AND ((:parentFolderId IS NULL AND parentFolderId IS NULL) OR parentFolderId = :parentFolderId)")
    suspend fun countOpenTasksInFolder(ownerId: String, parentFolderId: String?): Int

    @Query("SELECT * FROM tasks WHERE ownerId = :ownerId AND deletedAt IS NULL")
    suspend fun getAllTreeTasks(ownerId: String): List<TaskEntity>

    @Query("SELECT rank FROM tasks WHERE ownerId = :ownerId AND parentFolderId IS :parent AND status = 'TODO' AND archivedAt IS NULL AND deletedAt IS NULL")
    suspend fun captureRanks(ownerId: String, parent: String?): List<String>

    @Query("SELECT id FROM tasks WHERE ownerId = :ownerId AND pendingSync = 1")
    suspend fun getPendingIds(ownerId: String): List<String>

    @Query("UPDATE tasks SET pendingSync = 0 WHERE ownerId = :ownerId AND id = :id")
    suspend fun markSynced(ownerId: String, id: String)

    @Query("DELETE FROM tasks WHERE ownerId = :ownerId AND pendingSync = 0")
    suspend fun clearNonPending(ownerId: String)
}

@Dao
interface TaskStepDao {
    @Query("SELECT * FROM task_steps WHERE ownerId = :ownerId AND taskId = :taskId AND deletedAt IS NULL ORDER BY $RANK_ORDER ASC, id ASC")
    fun getByTaskFlow(taskId: String, ownerId: String): Flow<List<TaskStepEntity>>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(step: TaskStepEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(steps: List<TaskStepEntity>)

    @Query("SELECT * FROM task_steps WHERE id = :id AND ownerId = :ownerId LIMIT 1")
    suspend fun getById(id: String, ownerId: String): TaskStepEntity?

    @Query("SELECT id FROM task_steps WHERE ownerId = :ownerId AND pendingSync = 1")
    suspend fun getPendingIds(ownerId: String): List<String>

    @Query("UPDATE task_steps SET pendingSync = 0 WHERE ownerId = :ownerId AND id = :id")
    suspend fun markSynced(ownerId: String, id: String)

    @Query("UPDATE task_steps SET pendingSync = 0 WHERE ownerId = :ownerId AND taskId = :taskId AND deletedAt IS NOT NULL")
    suspend fun markSyncedForTask(ownerId: String, taskId: String)

    @Query("DELETE FROM task_steps WHERE ownerId = :ownerId AND pendingSync = 0")
    suspend fun clearNonPending(ownerId: String)
}

@Dao
interface WorkflowDao {
    @Query("SELECT * FROM workflows WHERE ownerId = :ownerId AND deletedAt IS NULL ORDER BY $RANK_ORDER ASC, id ASC")
    fun getActiveFlow(ownerId: String): Flow<List<WorkflowEntity>>

    @Query("SELECT * FROM workflow_stages WHERE ownerId = :ownerId AND workflowId = :workflowId AND deletedAt IS NULL ORDER BY $RANK_ORDER ASC, id ASC")
    fun getStagesFlow(workflowId: String, ownerId: String): Flow<List<WorkflowStageEntity>>

    @Query("SELECT * FROM workflow_task_memberships WHERE ownerId = :ownerId AND workflowId = :workflowId AND deletedAt IS NULL ORDER BY $RANK_ORDER ASC, id ASC")
    fun getMembershipsFlow(workflowId: String, ownerId: String): Flow<List<WorkflowTaskMembershipEntity>>

    @Query("SELECT * FROM workflow_task_memberships WHERE ownerId = :ownerId AND taskId = :taskId AND deletedAt IS NULL")
    suspend fun getMembershipsForTask(taskId: String, ownerId: String): List<WorkflowTaskMembershipEntity>

    // Point lookups used when a remote delete change must tombstone the real
    // row instead of fabricating an empty stub.
    @Query("SELECT * FROM workflows WHERE id = :id AND ownerId = :ownerId LIMIT 1")
    suspend fun getWorkflowById(id: String, ownerId: String): WorkflowEntity?

    @Query("SELECT * FROM workflow_stages WHERE id = :id AND ownerId = :ownerId LIMIT 1")
    suspend fun getStageById(id: String, ownerId: String): WorkflowStageEntity?

    @Query("SELECT * FROM workflow_task_memberships WHERE id = :id AND ownerId = :ownerId LIMIT 1")
    suspend fun getMembershipById(id: String, ownerId: String): WorkflowTaskMembershipEntity?

    @Query("SELECT id FROM workflows WHERE ownerId = :ownerId AND pendingSync = 1")
    suspend fun getPendingWorkflowIds(ownerId: String): List<String>

    @Query("SELECT id FROM workflow_stages WHERE ownerId = :ownerId AND pendingSync = 1")
    suspend fun getPendingStageIds(ownerId: String): List<String>

    @Query("SELECT id FROM workflow_task_memberships WHERE ownerId = :ownerId AND pendingSync = 1")
    suspend fun getPendingMembershipIds(ownerId: String): List<String>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertWorkflow(workflow: WorkflowEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertWorkflows(workflows: List<WorkflowEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertStages(stages: List<WorkflowStageEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertMemberships(memberships: List<WorkflowTaskMembershipEntity>)

    @Query("UPDATE workflows SET pendingSync = 0 WHERE ownerId = :ownerId AND id = :id")
    suspend fun markSynced(ownerId: String, id: String)

    @Query("UPDATE workflow_stages SET pendingSync = 0 WHERE ownerId = :ownerId AND workflowId = :workflowId AND deletedAt IS NOT NULL")
    suspend fun markStagesSyncedForWorkflow(ownerId: String, workflowId: String)

    @Query("UPDATE workflow_task_memberships SET pendingSync = 0 WHERE ownerId = :ownerId AND workflowId = :workflowId AND deletedAt IS NOT NULL")
    suspend fun markMembershipsSyncedForWorkflow(ownerId: String, workflowId: String)

    @Query("UPDATE workflow_task_memberships SET pendingSync = 0 WHERE ownerId = :ownerId AND taskId = :taskId AND deletedAt IS NOT NULL")
    suspend fun markMembershipsSyncedForTask(ownerId: String, taskId: String)

    @Query("DELETE FROM workflows WHERE ownerId = :ownerId AND pendingSync = 0")
    suspend fun clearNonPendingWorkflows(ownerId: String)

    @Query("UPDATE workflow_stages SET pendingSync = 0 WHERE ownerId = :ownerId AND id = :id")
    suspend fun markStageSynced(ownerId: String, id: String)

    @Query("DELETE FROM workflow_stages WHERE ownerId = :ownerId AND pendingSync = 0")
    suspend fun clearNonPendingStages(ownerId: String)

    @Query("UPDATE workflow_task_memberships SET pendingSync = 0 WHERE ownerId = :ownerId AND id = :id")
    suspend fun markMembershipSynced(ownerId: String, id: String)

    @Query("DELETE FROM workflow_task_memberships WHERE ownerId = :ownerId AND pendingSync = 0")
    suspend fun clearNonPendingMemberships(ownerId: String)
}

@Dao
interface ArchiveOperationDao {
    @Query("SELECT * FROM archive_operations WHERE ownerId = :ownerId ORDER BY createdAt DESC")
    fun getAllFlow(ownerId: String): Flow<List<ArchiveOperationEntity>>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(operations: List<ArchiveOperationEntity>)

    @Query("SELECT * FROM archive_operations WHERE id = :id AND ownerId = :ownerId LIMIT 1")
    suspend fun getById(id: String, ownerId: String): ArchiveOperationEntity?

    @Query("DELETE FROM archive_operations WHERE ownerId = :ownerId")
    suspend fun clearArchiveOperations(ownerId: String)
}

@Dao
interface NoteDao {
    @Query("SELECT * FROM notes WHERE taskId = :taskId AND ownerId = :ownerId AND deletedAt IS NULL LIMIT 1")
    suspend fun getNoteByTaskId(taskId: String, ownerId: String): NoteEntity?

    @Query("SELECT * FROM notes WHERE id = :id AND ownerId = :ownerId LIMIT 1")
    suspend fun getById(id: String, ownerId: String): NoteEntity?

    @Query("SELECT id FROM notes WHERE ownerId = :ownerId AND pendingSync = 1")
    suspend fun getPendingIds(ownerId: String): List<String>

    @Query("SELECT * FROM notes WHERE taskId = :taskId AND ownerId = :ownerId AND deletedAt IS NULL LIMIT 1")
    fun getNoteByTaskIdFlow(taskId: String, ownerId: String): Flow<NoteEntity?>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertNotes(notes: List<NoteEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertNote(note: NoteEntity)

    @Query("DELETE FROM notes WHERE taskId = :taskId AND ownerId = :ownerId")
    suspend fun deleteNoteByTaskId(taskId: String, ownerId: String)

    @Query("UPDATE notes SET pendingSync = 0 WHERE ownerId = :ownerId AND id = :id")
    suspend fun markSynced(ownerId: String, id: String)

    @Query("UPDATE notes SET pendingSync = 0 WHERE ownerId = :ownerId AND taskId = :taskId")
    suspend fun markSyncedForTask(ownerId: String, taskId: String)

    @Query("UPDATE notes SET pendingSync = 0 WHERE ownerId = :ownerId AND taskId = :taskId AND deletedAt IS NOT NULL")
    suspend fun markDeletedSyncedForTask(ownerId: String, taskId: String)

    @Query("DELETE FROM notes WHERE ownerId = :ownerId AND pendingSync = 0")
    suspend fun clearNonPending(ownerId: String)
}

@Dao
interface TimePointDao {
    @Query("SELECT * FROM time_points WHERE ownerId = :ownerId AND type = 'DATE' AND localDate >= :start AND localDate <= :end AND deletedAt IS NULL AND archivedAt IS NULL ORDER BY localDate")
    fun monthPoints(ownerId: String, start: String, end: String): Flow<List<TimePointEntity>>
    @Query("SELECT * FROM time_points WHERE ownerId = :ownerId AND archivedAt IS NULL AND deletedAt IS NULL ORDER BY type, localDate, $RANK_ORDER")
    fun getActiveTimePointsFlow(ownerId: String): Flow<List<TimePointEntity>>

    @Query("SELECT * FROM time_points WHERE ownerId = :ownerId AND type = 'DATE' AND localDate = :localDate AND archivedAt IS NULL AND deletedAt IS NULL LIMIT 1")
    suspend fun getTimePointByDate(ownerId: String, localDate: String): TimePointEntity?

    @Query("SELECT * FROM time_points WHERE ownerId = :ownerId AND type = 'EVENT' AND archivedAt IS NULL AND deletedAt IS NULL ORDER BY $RANK_ORDER ASC")
    fun getActiveEventsFlow(ownerId: String): Flow<List<TimePointEntity>>

    @Query("SELECT * FROM time_points WHERE id = :id AND ownerId = :ownerId AND deletedAt IS NULL")
    suspend fun getTimePointById(id: String, ownerId: String): TimePointEntity?

    @Query("SELECT * FROM time_points WHERE id = :id AND ownerId = :ownerId LIMIT 1")
    suspend fun getTimePointByIdIncludingDeleted(id: String, ownerId: String): TimePointEntity?

    @Query("SELECT id FROM time_points WHERE ownerId = :ownerId AND pendingSync = 1")
    suspend fun getPendingIds(ownerId: String): List<String>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertTimePoints(timePoints: List<TimePointEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertTimePoint(timePoint: TimePointEntity)

    @Query("UPDATE time_points SET pendingSync = 0 WHERE ownerId = :ownerId AND id = :id")
    suspend fun markSynced(ownerId: String, id: String)

    @Query("DELETE FROM time_points WHERE ownerId = :ownerId AND pendingSync = 0")
    suspend fun clearNonPending(ownerId: String)
}

@Dao
interface PlacementDao {
    @Query("SELECT time_points.localDate AS localDate, COUNT(*) AS total FROM placements JOIN time_points ON time_points.id = placements.timePointId AND time_points.ownerId = placements.ownerId JOIN tasks ON tasks.id = placements.taskId AND tasks.ownerId = placements.ownerId WHERE placements.ownerId = :ownerId AND time_points.type = 'DATE' AND time_points.localDate >= :start AND time_points.localDate <= :end AND time_points.deletedAt IS NULL AND time_points.archivedAt IS NULL AND placements.deletedAt IS NULL AND tasks.deletedAt IS NULL AND tasks.archivedAt IS NULL GROUP BY time_points.localDate")
    fun monthCounts(ownerId: String, start: String, end: String): Flow<List<MonthCount>>
    @Query("SELECT tasks.*, placements.id AS placement_id, placements.ownerId AS placement_ownerId, placements.taskId AS placement_taskId, placements.timePointId AS placement_timePointId, placements.rank AS placement_rank, placements.version AS placement_version, placements.createdAt AS placement_createdAt, placements.updatedAt AS placement_updatedAt, placements.deletedAt AS placement_deletedAt, placements.pendingSync AS placement_pendingSync FROM placements JOIN time_points ON time_points.id = placements.timePointId AND time_points.ownerId = placements.ownerId JOIN tasks ON tasks.id = placements.taskId AND tasks.ownerId = placements.ownerId WHERE placements.ownerId = :ownerId AND time_points.type = 'DATE' AND time_points.localDate = :date AND time_points.deletedAt IS NULL AND time_points.archivedAt IS NULL AND placements.deletedAt IS NULL AND tasks.deletedAt IS NULL AND tasks.archivedAt IS NULL ORDER BY $PLACEMENT_RANK_ORDER, placements.id")
    fun scheduledTasksFlow(ownerId: String, date: String): Flow<List<ScheduledTaskRow>>

    @Query("SELECT tasks.*, placements.id AS placement_id, placements.ownerId AS placement_ownerId, placements.taskId AS placement_taskId, placements.timePointId AS placement_timePointId, placements.rank AS placement_rank, placements.version AS placement_version, placements.createdAt AS placement_createdAt, placements.updatedAt AS placement_updatedAt, placements.deletedAt AS placement_deletedAt, placements.pendingSync AS placement_pendingSync FROM placements JOIN time_points ON time_points.id = placements.timePointId AND time_points.ownerId = placements.ownerId JOIN tasks ON tasks.id = placements.taskId AND tasks.ownerId = placements.ownerId WHERE placements.ownerId = :ownerId AND time_points.type = 'DATE' AND time_points.localDate = :date AND time_points.deletedAt IS NULL AND time_points.archivedAt IS NULL AND placements.deletedAt IS NULL AND tasks.deletedAt IS NULL AND tasks.archivedAt IS NULL ORDER BY $PLACEMENT_RANK_ORDER, placements.id")
    suspend fun scheduledTasks(ownerId: String, date: String): List<ScheduledTaskRow>

    @Query("UPDATE placements SET timePointId = :target WHERE ownerId = :ownerId AND timePointId = :source")
    suspend fun remapDate(ownerId: String, source: String, target: String)
    @Query("SELECT * FROM placements WHERE ownerId = :ownerId AND deletedAt IS NULL ORDER BY timePointId ASC, $RANK_ORDER ASC")
    fun getActivePlacementsFlow(ownerId: String): Flow<List<PlacementEntity>>

    @Query("SELECT * FROM placements WHERE ownerId = :ownerId AND timePointId = :timePointId AND deletedAt IS NULL ORDER BY $RANK_ORDER ASC")
    fun getPlacementsByTimePointFlow(ownerId: String, timePointId: String): Flow<List<PlacementEntity>>

    @Query("SELECT * FROM placements WHERE ownerId = :ownerId AND timePointId = :timePointId AND deletedAt IS NULL ORDER BY $RANK_ORDER ASC")
    suspend fun getPlacementsByTimePoint(timePointId: String, ownerId: String): List<PlacementEntity>

    @Query("SELECT * FROM placements WHERE ownerId = :ownerId AND taskId = :taskId AND deletedAt IS NULL")
    fun getPlacementsByTaskFlow(taskId: String, ownerId: String): Flow<List<PlacementEntity>>

    @Query("SELECT * FROM placements WHERE ownerId = :ownerId AND taskId = :taskId AND deletedAt IS NULL")
    suspend fun getPlacementsByTaskId(taskId: String, ownerId: String): List<PlacementEntity>

    @Query("SELECT * FROM placements WHERE ownerId = :ownerId AND taskId = :taskId AND deletedAt IS NULL")
    suspend fun getPlacementsByTaskIdForOwner(ownerId: String, taskId: String): List<PlacementEntity>

    @Query("SELECT * FROM placements WHERE id = :id AND ownerId = :ownerId LIMIT 1")
    suspend fun getById(id: String, ownerId: String): PlacementEntity?

    @Query("SELECT id FROM placements WHERE ownerId = :ownerId AND pendingSync = 1")
    suspend fun getPendingIds(ownerId: String): List<String>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPlacements(placements: List<PlacementEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPlacement(placement: PlacementEntity)

    @Query("DELETE FROM placements WHERE id = :id AND ownerId = :ownerId")
    suspend fun deletePlacement(id: String, ownerId: String)

    @Query("DELETE FROM placements WHERE ownerId = :ownerId AND id = :id")
    suspend fun deletePlacementForOwner(ownerId: String, id: String)

    @Query("UPDATE placements SET pendingSync = 0 WHERE ownerId = :ownerId AND id = :id")
    suspend fun markSynced(ownerId: String, id: String)

    @Query("UPDATE placements SET pendingSync = 0 WHERE ownerId = :ownerId AND taskId = :taskId AND deletedAt IS NOT NULL")
    suspend fun markSyncedForTask(ownerId: String, taskId: String)

    @Query("UPDATE placements SET pendingSync = 0 WHERE ownerId = :ownerId AND timePointId = :timePointId AND deletedAt IS NOT NULL")
    suspend fun markDeletedSyncedForTimePoint(ownerId: String, timePointId: String)

    @Query("DELETE FROM placements WHERE ownerId = :ownerId AND pendingSync = 0")
    suspend fun clearNonPending(ownerId: String)
}

@Dao
interface SettingsDao {
    @Query("SELECT * FROM settings WHERE ownerId = :ownerId LIMIT 1")
    suspend fun getSettings(ownerId: String): SettingsEntity?

    @Query("SELECT * FROM settings WHERE ownerId = :ownerId LIMIT 1")
    fun getSettingsFlow(ownerId: String): Flow<SettingsEntity?>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertSettings(settings: SettingsEntity)
}

@Dao
interface OutboxDao {
    @Query("UPDATE outbox SET payloadJson = :payload, entityId = :entityId WHERE id = :id")
    suspend fun remap(id: Long, payload: String, entityId: String)
    @Query("SELECT * FROM outbox WHERE ownerId = :ownerId ORDER BY id ASC")
    suspend fun getPendingItems(ownerId: String): List<OutboxEntity>

    @Query("SELECT * FROM outbox WHERE ownerId = :ownerId AND nextAttemptAt <= :now AND (lastError IS NULL OR (lastError NOT LIKE 'TERMINAL:%' AND lastError NOT LIKE 'CONFLICT:%')) ORDER BY id ASC")
    suspend fun getDueItems(ownerId: String, now: Long): List<OutboxEntity>

    @Query("SELECT * FROM outbox WHERE ownerId = :ownerId ORDER BY id ASC")
    fun getPendingItemsFlow(ownerId: String): Flow<List<OutboxEntity>>

    @Query("SELECT COUNT(*) FROM outbox WHERE ownerId = :ownerId")
    suspend fun countPending(ownerId: String): Int

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(item: OutboxEntity): Long

    @Query("DELETE FROM outbox WHERE mutationId = :mutationId AND ownerId = :ownerId")
    suspend fun deleteByMutationId(mutationId: String, ownerId: String)

    @Query("SELECT * FROM outbox WHERE mutationId = :mutationId AND ownerId = :ownerId LIMIT 1")
    suspend fun getByMutationId(mutationId: String, ownerId: String): OutboxEntity?

    @Query("UPDATE outbox SET attempts = attempts + 1, nextAttemptAt = :nextAttemptAt, lastError = :error WHERE id = :id AND ownerId = :ownerId")
    suspend fun recordAttempt(id: Long, ownerId: String, nextAttemptAt: Long, error: String?)
}

@Dao
interface ConflictDao {
    @Query("SELECT * FROM conflicts WHERE ownerId = :ownerId AND resolvedAt IS NULL ORDER BY id DESC")
    fun getUnresolvedConflictsFlow(ownerId: String): Flow<List<ConflictEntity>>

    @Query("SELECT * FROM conflicts WHERE id = :id AND ownerId = :ownerId LIMIT 1")
    suspend fun getById(id: Long, ownerId: String): ConflictEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(conflict: ConflictEntity): Long

    @Query("UPDATE conflicts SET resolvedAt = :resolvedAt WHERE id = :id AND ownerId = :ownerId")
    suspend fun markResolved(id: Long, ownerId: String, resolvedAt: String)

    @Query("UPDATE conflicts SET resolvedAt = :resolvedAt WHERE mutationId = :mutationId AND ownerId = :ownerId AND resolvedAt IS NULL")
    suspend fun markResolvedByMutationId(mutationId: String, ownerId: String, resolvedAt: String)
    @Query("UPDATE conflicts SET mutationId = :replacement WHERE ownerId = :ownerId AND mutationId = :mutationId AND resolvedAt IS NULL")
    suspend fun reassign(mutationId: String, replacement: String, ownerId: String)
    @Query("SELECT * FROM conflicts WHERE ownerId = :ownerId AND mutationId = :mutationId AND resolvedAt IS NULL ORDER BY id DESC LIMIT 1")
    suspend fun unresolved(mutationId: String, ownerId: String): ConflictEntity?
}

@Dao
interface SyncMetaDao {
    @Query("SELECT value FROM sync_meta WHERE `key` = :key LIMIT 1")
    fun observe(key: String): Flow<String?>

    @Query("SELECT EXISTS(SELECT 1 FROM tasks WHERE ownerId = :ownerId AND deletedAt IS NULL) OR EXISTS(SELECT 1 FROM folders WHERE ownerId = :ownerId AND deletedAt IS NULL) OR EXISTS(SELECT 1 FROM time_points WHERE ownerId = :ownerId AND deletedAt IS NULL) OR EXISTS(SELECT 1 FROM workflows WHERE ownerId = :ownerId AND deletedAt IS NULL) OR EXISTS(SELECT 1 FROM sync_meta WHERE `key` = :cursorKey)")
    fun hasCache(ownerId: String, cursorKey: String): Flow<Boolean>
    @Query("DELETE FROM sync_meta WHERE `key` = :key")
    suspend fun remove(key: String)
    @Query("SELECT value FROM sync_meta WHERE `key` = :key LIMIT 1")
    suspend fun get(key: String): String?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun set(meta: SyncMetaEntity)
}

@Dao
interface SyncJournalDao {
    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun guard(items: List<SyncGuardEntity>)
    @Query("SELECT * FROM sync_guards")
    suspend fun guards(): List<SyncGuardEntity>
    @Query("SELECT * FROM sync_guards WHERE mutationId = :id")
    suspend fun guardsFor(id: String): List<SyncGuardEntity>
    @Query("DELETE FROM sync_guards WHERE mutationId = :id")
    suspend fun release(id: String)
    @Query("UPDATE sync_guards SET mutationId = :newMutationId WHERE mutationId = :oldMutationId")
    suspend fun reassignGuards(oldMutationId: String, newMutationId: String)
    @Query("SELECT COUNT(*) FROM sync_guards WHERE entityType = :type AND entityId = :id")
    suspend fun guardCount(type: String, id: String): Int
    @Query("SELECT * FROM remote_changes")
    suspend fun deferred(): List<RemoteChangeEntity>
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun defer(item: RemoteChangeEntity)
    @Query("DELETE FROM remote_changes WHERE entityType = :type AND entityId = :id")
    suspend fun removeDeferred(type: String, id: String)
    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun seen(items: List<BootstrapRowEntity>)
    @Query("SELECT COUNT(*) FROM bootstrap_rows WHERE entityType = '__page'")
    suspend fun bootstrapPageCount(): Int
    @Query("DELETE FROM bootstrap_rows")
    suspend fun resetBootstrap()
}

/** Observes both tasks and placements; reading a date never creates a mutation. */
data class ScheduledTaskRow(
    @Embedded val task: TaskEntity,
    @Embedded(prefix = "placement_") val placement: PlacementEntity,
)

data class TaskLocation(val parentFolderId: String?, val status: TaskStatus)
data class DirectoryCounts(val total: Int = 0, val done: Int = 0)
data class MonthCount(val localDate: String, val total: Int)
