package com.devtodo.app.ui.screens

import com.devtodo.app.data.local.FolderEntity
import com.devtodo.app.data.local.TaskLocation

/** One background pass over lightweight projections, not a full tree per row. */
fun directoryAggregates(folders: List<FolderEntity>, tasks: List<TaskLocation>): Map<String, Int> {
    val active = folders.filter { it.archivedAt == null && it.deletedAt == null }.associateBy { it.id }
    val counts = active.keys.associateWith { 0 }.toMutableMap()
    tasks.forEach { task ->
        task.parentFolderId?.let { parent -> counts[parent]?.let { counts[parent] = it + 1 } }
    }
    val remainingChildren = active.keys.associateWith { 0 }.toMutableMap()
    active.values.forEach { folder -> folder.parentFolderId?.let { parent ->
        if (parent in active) remainingChildren[parent] = remainingChildren.getValue(parent) + 1
    } }
    val queue = ArrayDeque(active.keys.filter { remainingChildren[it] == 0 })
    val processed = mutableSetOf<String>()
    while (queue.isNotEmpty()) {
        val id = queue.removeFirst()
        processed += id
        active[id]?.parentFolderId?.let { parent ->
            if (parent in counts && parent in active) {
                counts[parent] = counts.getValue(parent) + counts.getValue(id)
                val remaining = remainingChildren.getValue(parent) - 1
                remainingChildren[parent] = remaining
                if (remaining == 0) queue.add(parent)
            }
        }
    }
    // Corrupt cycles are the only nodes left after leaves have been folded.
    // Count each component once, without recursion or unbounded parent walks.
    for (start in active.keys - processed) {
        if (start in processed) continue
        val component = mutableListOf<String>()
        var id: String? = start
        while (id != null && id in active && processed.add(id)) {
            component += id
            id = active[id]?.parentFolderId
        }
        val sum = component.sumOf { counts.getValue(it) }
        component.forEach { counts[it] = sum }
    }
    return active.mapValues { (id, _) -> counts[id] ?: 0 }
}
