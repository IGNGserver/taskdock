package com.devtodo.app.data.sync

import com.devtodo.app.data.model.DirectoryPageDto
import com.devtodo.app.data.model.FolderAggregateDto

/** Query membership is not a snapshot and never authorizes deleting cached rows. */
data class DirectoryPageState(
    val initialized: Boolean = false,
    val taskIds: Set<String> = emptySet(),
    val folderIds: Set<String> = emptySet(),
    val aggregates: Map<String, FolderAggregateDto> = emptyMap(),
    // Keep the previous window visible until its replacement reaches the last page.
    val currentTaskIds: Set<String> = emptySet(),
    val currentFolderIds: Set<String> = emptySet(),
    val nextCursor: String? = null,
    val retainedTaskIds: Set<String> = emptySet(),
    val retainedFolderIds: Set<String> = emptySet(),
) {
    internal fun merge(page: DirectoryPageDto, append: Boolean): DirectoryPageState {
        val previous = if (append) this else DirectoryPageState()
        val receivedTasks = previous.currentTaskIds + page.items.mapNotNull { it.task?.id }
        val receivedFolders = previous.currentFolderIds + page.items.mapNotNull { it.folder?.id }
        return DirectoryPageState(
            initialized = true,
            currentTaskIds = receivedTasks,
            currentFolderIds = receivedFolders,
            taskIds = receivedTasks + retainedTaskIds + (if (page.nextCursor != null) taskIds else emptySet()),
            folderIds = receivedFolders + retainedFolderIds + (if (page.nextCursor != null) folderIds else emptySet()),
            aggregates = previous.aggregates + page.items.mapNotNull { item ->
                item.folder?.id?.let { id -> item.aggregate?.let { id to it } }
            }.toMap(),
            nextCursor = page.nextCursor,
            retainedTaskIds = retainedTaskIds,
            retainedFolderIds = retainedFolderIds,
        )
    }
}
