package com.devtodo.app.data.sync

import com.devtodo.app.data.local.OutboxEntity
import com.devtodo.app.data.local.SyncGuardEntity
import org.junit.Assert.assertEquals
import org.junit.Test

class MutationGuardsTest {
    private fun item(id: String, order: Long) = OutboxEntity(
        id = order,
        mutationId = id,
        clientId = "client",
        ownerId = "owner",
        command = "task.update",
        entityId = id,
        baseVersion = null,
        occurredAt = "2026-01-01T00:00:00Z",
        payloadJson = "{}",
    )

    @Test
    fun onlyTheRetiredFolderWriteLosesItsGuard() {
        val task = item("one", 1).copy(payloadJson = """{"status":"DONE"}""")
        val legacy = task.copy(command = "folder.update")
        assertEquals(false, task.isRetiredFolderStatus())
        assertEquals(true, legacy.isRetiredFolderStatus())
        assertEquals(false, legacy.copy(payloadJson = """{"status":"DONE","title":"keep"}""").isRetiredFolderStatus())
        assertEquals(false, legacy.copy(payloadJson = "{}").isRetiredFolderStatus())
    }

    @Test
    fun siblingCapturesShareProtectionButNotDependencies() {
        val first = item("a", 1).copy(command = "task.create", payloadJson = """{"datePointId":"today"}""")
        val second = first.copy(id = 2, mutationId = "b", entityId = "b")
        val edit = item("edit", 3).copy(command = "taskStep.create", payloadJson = """{"taskId":"a"}""")
        val guards = listOf(
            SyncGuardEntity("a", "task", "a"),
            SyncGuardEntity("b", "task", "b"),
            SyncGuardEntity("a", "timePoint", "today"),
            SyncGuardEntity("b", "timePoint", "today"),
            SyncGuardEntity("edit", "taskStep", "step"),
        )
        assertEquals(setOf("a", "edit"), mutationClosure(listOf(first, second, edit), guards, setOf("a")))
        assertEquals(setOf("task" to "a"), writeTargets(first, guards.filter { it.mutationId == "a" }))
    }

    @Test
    fun conflictVersionsAndReconciliationHaveNoGuessedFallback() {
        val current = conflictSnapshot("""{"details":{"server":{"id":"a","version":5}}}""")
        assertEquals("5", current?.get("version").toString())
        assertEquals(null, conflictSnapshot("""{"code":"VERSION_CONFLICT"}"""))
        val rejected = item("a", 1).copy(lastError = "TERMINAL:bad title")
        assertEquals(true, rejected.needsReconciliation())
        assertEquals(false, rejected.copy(lastError = RECONCILED + "bad title").needsReconciliation())
    }

    @Test
    fun rejectedMutationClosureIncludesTransitiveDependantsOnly() {
        val items = listOf(item("create", 1), item("edit", 2), item("note", 3), item("unrelated", 4))
        val guards = listOf(
            SyncGuardEntity("create", "task", "task-1"),
            SyncGuardEntity("edit", "task", "task-1"),
            SyncGuardEntity("edit", "note", "note-1"),
            SyncGuardEntity("note", "note", "note-1"),
            SyncGuardEntity("unrelated", "task", "task-2"),
        )

        assertEquals(
            setOf("create", "edit", "note"),
            mutationClosure(items, guards, setOf("create")),
        )
    }

    @Test
    fun rejectedMutationWithoutDependantsDoesNotBlockOtherEntities() {
        val items = listOf(item("rejected", 1), item("other", 2))
        val guards = listOf(
            SyncGuardEntity("rejected", "task", "task-1"),
            SyncGuardEntity("other", "task", "task-2"),
        )
        assertEquals(setOf("rejected"), mutationClosure(items, guards, setOf("rejected")))
    }

    @Test
    fun rejectedMutationDoesNotDiscardEarlierMutationOnSameEntity() {
        val items = listOf(item("create", 1), item("edit", 2), item("note", 3))
        val guards = listOf(
            SyncGuardEntity("create", "task", "task-1"),
            SyncGuardEntity("edit", "task", "task-1"),
            SyncGuardEntity("edit", "note", "note-1"),
            SyncGuardEntity("note", "note", "note-1"),
        )
        assertEquals(setOf("edit", "note"), mutationClosure(items, guards, setOf("edit")))
    }

    @Test
    fun dependencyDiscoveredLaterDoesNotFlowBackwards() {
        val items = listOf(item("rejected", 1), item("middle", 2), item("later", 3))
        val guards = listOf(
            SyncGuardEntity("rejected", "task", "task-1"),
            SyncGuardEntity("middle", "note", "note-1"),
            SyncGuardEntity("later", "task", "task-1"),
            SyncGuardEntity("later", "note", "note-1"),
        )
        assertEquals(setOf("rejected", "later"), mutationClosure(items, guards, setOf("rejected")))
    }
}
