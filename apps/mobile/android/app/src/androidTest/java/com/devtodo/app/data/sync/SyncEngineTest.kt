package com.devtodo.app.data.sync

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import android.util.Base64
import androidx.room.Room
import androidx.room.withTransaction
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.devtodo.app.data.local.*
import com.devtodo.app.data.model.*
import com.devtodo.app.data.remote.ApiClient
import com.devtodo.app.data.security.SecureAuthManager
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.*
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class SyncEngineTest {
    private lateinit var db: AppDatabase
    private lateinit var auth: SecureAuthManager
    private lateinit var engine: SyncEngine
    private lateinit var api: ApiClient
    private val server = MockWebServer()
    private val owner = "sync-test-owner"
    private val now = "2026-10-13T00:00:00Z"

    @Before fun setup() {
        server.start()
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val prefix = UUID.randomUUID().toString()
        val isolated = object : ContextWrapper(context) {
            override fun getApplicationContext(): Context = this
            override fun getSharedPreferences(name: String, mode: Int): SharedPreferences = super.getSharedPreferences("$prefix-$name", mode)
        }
        auth = SecureAuthManager(isolated).apply {
            hubOrigin = server.url("/").toString().trimEnd('/')
            ownerId = owner
            val payload = Base64.encodeToString("{\"exp\":${System.currentTimeMillis() / 1000 + 3600}}".toByteArray(), Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
            accessToken = "fixture.$payload.fixture"
        }
        db = Room.inMemoryDatabaseBuilder(context, AppDatabase::class.java).build()
        api = ApiClient(auth)
        engine = SyncEngine(db, api, auth)
    }
    @After fun cleanup() { engine.stop(); db.close(); server.shutdown() }
    private fun response(body: String, status: Int = 200) = MockResponse().setResponseCode(status).setHeader("Content-Type", "application/json").setBody(body)
    private fun capabilities() = response("""{"protocolVersion":2,"pagedSnapshot":true}""")
    private fun task(id: String, pending: Boolean = false) = TaskEntity(id, owner, null, null, id,
        TaskStatus.TODO, TaskCategory.MISC, TaskPriority.NONE, "1024", 1, null, now, now, pendingSync = pending)
    private fun snapshot(id: String = "hub-task") = """{"folders":[],"tasks":[{"id":"$id","referenceId":"TEST-1","title":"$id","status":"TODO","rank":"1024","version":1}],"notes":[],"taskSteps":[],"timePoints":[],"placements":[],"workflows":[],"workflowStages":[],"workflowTaskMemberships":[],"settings":{"ownerId":"$owner","timezone":"Asia/Shanghai"},"cursor":"7"}"""
    private fun taskChange(id: String) = """{"seq":"7","entityType":"task","entityId":"$id","entityVersion":1,"operation":"upsert","snapshot":{"id":"$id","referenceId":"TEST-1","title":"$id","status":"TODO","rank":"1024","version":1}}"""

    private fun directory(id: String, cursor: String? = null) = """{"parentFolderId":null,"items":[{"kind":"TASK","task":{"id":"$id","referenceId":"TEST-1","title":"$id","rank":"1024","version":1}}],"nextCursor":${cursor?.let { JsonPrimitive(it).toString() } ?: "null"}}"""

    @Test fun obsoleteGuardAndReplayedReceiptCannotReviveDeletedFolderOrBlockTaskStatus() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity(SyncEngine.v2SyncCursorKey(owner), "1"))
        db.withTransaction {
            db.folderDao().upsert(FolderEntity("old", owner, null, "old", "1024", 3, null,
                createdAt = now, updatedAt = now, pendingSync = true))
            for (version in 1L..2L) {
                engine.recordLocalMutation("folder.update", "old", version, mapOf("status" to "DONE"))
                val item = db.outboxDao().getPendingItems(owner).last()
                db.syncJournalDao().guard(listOf(SyncGuardEntity(item.mutationId, "folder", "old")))
            }
            db.taskDao().upsertTask(task("active", true).copy(status = TaskStatus.DONE, version = 2))
            engine.recordLocalMutation("task.update", "active", 1, mapOf("status" to "DONE"))
        }
        val ids = db.outboxDao().getPendingItems(owner).map { it.mutationId }
        server.enqueue(capabilities())
        server.enqueue(response("""{"nextCursor":"2","changes":[{"seq":"2","entityType":"folder","entityId":"old","entityVersion":2,"operation":"delete"}],"hasMore":false}"""))
        val rows = ids.mapIndexed { index, id ->
            val result = if (index < 2) """{"id":"old","title":"old","rank":"1024","version":1}"""
                else """{"id":"active","title":"active","referenceId":"TASK-1","rank":"1024","version":2,"status":"DONE"}"""
            """{"mutationId":"$id","status":"applied","replayed":true,"result":$result}"""
        }
        server.enqueue(response("""{"protocolVersion":2,"results":[${rows.joinToString(",")}]}"""))
        server.enqueue(response("""{"nextCursor":"3","changes":[],"hasMore":false}"""))
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertEquals(0, db.outboxDao().countPending(owner))
        assertNotNull(db.folderDao().getById("old", owner)?.deletedAt)
        assertEquals(TaskStatus.DONE, db.taskDao().getTaskById("active", owner)?.status)
        assertTrue(db.syncJournalDao().guards().isEmpty())
    }

    @Test fun directoryPagingUsesAnOpaqueCursorAndNeverAdvancesGlobalSync() = runBlocking {
        val cursor = "d2.%7B%22cursor%22%3A%22opaque%22%7D"
        db.taskDao().upsertTask(task("unloaded-cache"))
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/v2/sync/capabilities") return capabilities()
                assertEquals("/api/v2/tree/children", request.requestUrl!!.encodedPath)
                assertEquals("100", request.requestUrl!!.queryParameter("limit"))
                return if (request.requestUrl!!.queryParameter("cursor") == null) response(directory("first", cursor))
                else {
                    assertEquals(cursor, request.requestUrl!!.queryParameter("cursor"))
                    response(directory("second"))
                }
            }
        }
        assertEquals(SyncOutcome.Success, engine.loadDirectoryPage(null))
        assertEquals(setOf("first"), engine.directoryPages.value["directory:root"]!!.taskIds)
        assertEquals(SyncOutcome.Success, engine.loadDirectoryPage(null, append = true))
        val state = engine.directoryPages.value["directory:root"]!!
        assertEquals(setOf("first", "second"), state.taskIds)
        assertNull(state.nextCursor)
        assertNotNull(db.taskDao().getTaskById("unloaded-cache", owner))
        assertNull(db.syncMetaDao().get("v2:sync_cursor:$owner"))
        assertNull(db.syncMetaDao().get("confirmed:$owner"))
    }

    @Test fun expiredDirectoryCursorRestartsMembershipWithoutDeletingCache() = runBlocking {
        var firstPages = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                if (request.path == "/api/v2/sync/capabilities") capabilities()
                else if (request.requestUrl!!.queryParameter("cursor") != null)
                    response("""{"code":"SYNC_CURSOR_EXPIRED","message":"directory revision changed"}""", 410)
                else response(directory(if (++firstPages == 1) "old-page" else "new-page", if (firstPages == 1) "d1.expired" else null))
        }
        assertEquals(SyncOutcome.Success, engine.loadDirectoryPage(null))
        assertEquals(SyncOutcome.Success, engine.loadDirectoryPage(null, append = true))
        assertEquals(setOf("new-page"), engine.directoryPages.value["directory:root"]!!.taskIds)
        assertNotNull(db.taskDao().getTaskById("old-page", owner))
        assertEquals(2, firstPages)
    }

    @Test fun failedNextDirectoryPageKeepsCursorAndPendingEdits() = runBlocking {
        db.withTransaction {
            db.taskDao().upsertTask(task("first", true).copy(title = "local draft"))
            engine.recordLocalMutation("task.update", "first", 1, mapOf("title" to "local draft"))
        }
        server.enqueue(capabilities())
        server.enqueue(response(directory("first", "next")))
        assertEquals(SyncOutcome.Success, engine.loadDirectoryPage(null))
        server.enqueue(response("{}", 503))
        assertTrue(engine.loadDirectoryPage(null, append = true) is SyncOutcome.Failure)
        assertEquals("next", engine.directoryPages.value["directory:root"]!!.nextCursor)
        assertEquals("local draft", db.taskDao().getTaskById("first", owner)!!.title)
        server.enqueue(response(directory("second")))
        assertEquals(SyncOutcome.Success, engine.loadDirectoryPage(null, append = true))
        assertEquals(setOf("first", "second"), engine.directoryPages.value["directory:root"]!!.taskIds)
    }

    @Test fun staleDirectoryResponseCannotResurrectRowsAfterSnapshotReconciliation() = runBlocking {
        val entered = CompletableDeferred<Unit>()
        val release = java.util.concurrent.CountDownLatch(1)
        var requests = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = if (request.path == "/api/v2/sync/capabilities") capabilities() else if (++requests == 1) {
                entered.complete(Unit)
                release.await(5, java.util.concurrent.TimeUnit.SECONDS)
                response(directory("already-deleted"))
            } else response("""{"parentFolderId":null,"items":[],"nextCursor":null}""")
        }
        val flight = async { engine.loadDirectoryPage(null) }
        try {
            withTimeout(3000) { entered.await() }
            db.syncMetaDao().set(SyncMetaEntity("reconciled:$owner", "new-snapshot-generation"))
        } finally { release.countDown() }
        assertEquals(SyncOutcome.Success, flight.await())
        assertNull(db.taskDao().getTaskById("already-deleted", owner))
        assertTrue(engine.directoryPages.value["directory:root"]!!.taskIds.isEmpty())
        assertEquals(2, requests)
    }

    @Test fun anotherEngineAdvancingTheSharedCursorRevalidatesTheVisibleDirectory() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        val publish = java.util.concurrent.atomic.AtomicBoolean(false)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path?.startsWith("/api/v2/tree/children") == true -> if (publish.get()) response(directory("worker-received"))
                    else response("""{"parentFolderId":null,"items":[],"nextCursor":null}""")
                request.path?.startsWith("/api/v2/sync/pull") == true -> if (publish.get() && request.requestUrl!!.queryParameter("cursor") == "1")
                    response("""{"nextCursor":"7","changes":[${taskChange("worker-received")}],"hasMore":false}""")
                    else response("""{"nextCursor":"${if (publish.get()) "7" else "1"}","changes":[],"hasMore":false}""")
                else -> response("{}", 404)
            }
        }
        engine.prioritizeDirectory(null)
        withTimeout(3000) { engine.pageLoads.first { (it["directory:root"]?.loadedAt ?: 0) > 0 } }
        // Wait for the page's trailing sync before the worker takes over.
        engine.triggerSync()
        val workerEngine = SyncEngine(db, ApiClient(auth), auth)
        try {
            publish.set(true)
            assertEquals(SyncOutcome.Success, workerEngine.triggerSync())
            withTimeout(5000) { engine.directoryPages.first { "worker-received" in it["directory:root"]!!.taskIds } }
            assertTrue("worker-received" in engine.directoryPages.value["directory:root"]!!.taskIds)
        } finally { workerEngine.stop() }
    }

    @Test fun externalCursorChangeQueuesAFreshReadAfterAnOlderPageFlight() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        val entered = CompletableDeferred<Unit>()
        val release = java.util.concurrent.CountDownLatch(1)
        val pages = java.util.concurrent.atomic.AtomicInteger()
        val published = java.util.concurrent.atomic.AtomicBoolean(false)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path?.startsWith("/api/v2/tree/children") == true -> if (pages.incrementAndGet() == 1) {
                    entered.complete(Unit)
                    release.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    response("""{"parentFolderId":null,"items":[],"nextCursor":null}""")
                } else response(directory("created-during-page"))
                request.path?.startsWith("/api/v2/sync/pull") == true -> if (published.get() && request.requestUrl!!.queryParameter("cursor") == "1")
                    response("""{"nextCursor":"7","changes":[${taskChange("created-during-page")}],"hasMore":false}""")
                    else response("""{"nextCursor":"${if (published.get()) "7" else "1"}","changes":[],"hasMore":false}""")
                else -> response("{}", 404)
            }
        }
        val workerEngine = SyncEngine(db, ApiClient(auth), auth)
        engine.prioritizeDirectory(null)
        try {
            withTimeout(3000) { entered.await() }
            published.set(true)
            assertEquals(SyncOutcome.Success, workerEngine.triggerSync())
            release.countDown()
            withTimeout(5000) { engine.directoryPages.first { "created-during-page" in it["directory:root"]?.taskIds.orEmpty() } }
            assertTrue(pages.get() >= 2)
        } finally { release.countDown(); workerEngine.stop() }
    }

    @Test fun cancellingAuthenticationRecoveryClosesTheActualChallengeRequest() = runBlocking {
        auth.accessToken = "expired.fixture"
        auth.refreshToken = "synthetic-refresh-fixture"
        server.enqueue(response("""{"challenge":"fixture"}""").setBodyDelay(5, java.util.concurrent.TimeUnit.SECONDS))
        val recovery = async(Dispatchers.IO) { api.restoreSessionAsync() }
        withContext(Dispatchers.IO) { assertNotNull(server.takeRequest(2, java.util.concurrent.TimeUnit.SECONDS)) }
        withTimeout(1000) { recovery.cancelAndJoin() }
        assertTrue(auth.isLoggedIn)
        assertEquals("synthetic-refresh-fixture", auth.refreshToken)
        assertEquals(1, server.requestCount)
    }

    @Test fun authenticationChallengeAndRefreshShareOneDeadline() = runBlocking {
        auth.accessToken = "expired.fixture"
        auth.refreshToken = "synthetic-refresh-fixture"
        val shortBudgetApi = ApiClient(auth, authRecoveryBudgetMs = 500)
        server.enqueue(response("""{"challenge":"fixture"}""").setBodyDelay(300, java.util.concurrent.TimeUnit.MILLISECONDS))
        server.enqueue(response("{}").setBodyDelay(3, java.util.concurrent.TimeUnit.SECONDS))
        val began = System.nanoTime()
        assertFalse(withTimeout(2000) { shortBudgetApi.restoreSessionAsync() })
        assertTrue((System.nanoTime() - began) / 1_000_000 < 1500)
        assertTrue(auth.isLoggedIn)
        assertNotNull(auth.pendingRefreshToken)
    }

    @Test fun serverInitiatedWebSocketCloseReconnectsAndReceivesTheNextChange() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        val sockets = java.util.concurrent.atomic.AtomicInteger()
        val publish = java.util.concurrent.atomic.AtomicBoolean(false)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path == "/api/v2/ws" -> {
                    val number = sockets.incrementAndGet()
                    MockResponse().withWebSocketUpgrade(object : okhttp3.WebSocketListener() {
                        override fun onMessage(webSocket: okhttp3.WebSocket, text: String) {
                            webSocket.send("""{"type":"ready"}""")
                            if (number == 1) webSocket.close(1000, "rotate")
                            else { publish.set(true); webSocket.send("""{"type":"sync.required"}""") }
                        }
                        override fun onClosing(webSocket: okhttp3.WebSocket, code: Int, reason: String) { webSocket.close(code, null) }
                    })
                }
                request.path?.startsWith("/api/v2/sync/pull") == true -> if (publish.get())
                    response("""{"nextCursor":"7","changes":[${taskChange("after-reconnect")}],"hasMore":false}""")
                    else response("""{"nextCursor":"1","changes":[],"hasMore":false}""")
                else -> response("{}", 404)
            }
        }
        engine.start()
        withTimeout(10_000) { db.taskDao().getTaskByIdFlow("after-reconnect", owner).first { it != null } }
        assertTrue(sockets.get() >= 2)
    }

    @Test fun acknowledgedSingleBatchDoesNotMakeARedundantFinalPull() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        db.withTransaction {
            db.taskDao().upsertTask(task("local-edit", true))
            engine.recordLocalMutation("task.update", "local-edit", 1, mapOf("title" to "draft"))
        }
        var pulls = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path?.startsWith("/api/v2/sync/pull") == true -> {
                    pulls++
                    response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                }
                request.path == "/api/v2/sync/push" -> {
                    val mutation = api.json.parseToJsonElement(request.body.readUtf8()).jsonObject.getValue("mutations").jsonArray.single().jsonObject
                    val id = mutation.getValue("mutationId").jsonPrimitive.content
                    response("""{"results":[{"mutationId":"$id","status":"applied","result":null}]}""")
                }
                else -> response("{}", 404)
            }
        }
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertEquals(2, pulls)
    }

    @Test fun largeBootstrapYieldsCommittedProgressWithoutReportingANetworkError() = runBlocking {
        engine.stop()
        engine = SyncEngine(db, api, auth, bootstrapSliceMs = 0)
        val id = UUID.randomUUID().toString()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> response("""{"protocolVersion":2,"pagedSnapshot":true}""")
                request.path?.startsWith("/api/v2/sync/preview") == true -> response("""{"changes":[],"complete":false}""")
                request.path == "/api/v2/sync/bootstrap" -> response("""{"snapshotId":"$id","cursor":"7","expiresAt":"2099-01-01T00:00:00Z","pageCount":2,"protocolVersion":2}""")
                request.path?.endsWith("page=0") == true -> response("""{"snapshotId":"$id","cursor":"7","page":0,"pageCount":2,"nextPage":1,"protocolVersion":2,"changes":[${taskChange("first-slice")}]}""")
                request.path?.endsWith("page=1") == true -> response("""{"snapshotId":"$id","cursor":"7","page":1,"pageCount":2,"nextPage":null,"protocolVersion":2,"changes":[${taskChange("second-slice")}]}""")
                request.path?.startsWith("/api/v2/sync/pull") == true -> response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                else -> response("{}", 404)
            }
        }
        assertEquals(SyncOutcome.Continuing, engine.triggerSync())
        assertEquals(SyncState.IDLE, engine.syncState.value)
        assertNull(engine.lastSyncError.value)
        assertEquals(1, engine.loadProgress.value.completedPages)
        assertNull(db.syncMetaDao().get("v2:sync_cursor:$owner"))
        // Reconciliation can also be required while an older global cursor
        // remains valid (e.g. a terminal rejected optimistic creation).
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertNotNull(db.taskDao().getTaskById("first-slice", owner))
        assertNotNull(db.taskDao().getTaskById("second-slice", owner))
        assertEquals("7", db.syncMetaDao().get("v2:sync_cursor:$owner"))
    }

    @Test fun initialHttpFailureRetriesWithoutRefreshOrRestart() = runBlocking {
        var snapshots = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> response("{}", 404)
                request.path == "/api/v2/sync/status" -> capabilities()
                request.path == "/api/v2/sync/snapshot" -> if (++snapshots == 1) response("{}", 503) else response(snapshot())
                request.path?.startsWith("/api/v2/sync/pull") == true -> response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                else -> response("{}", 404)
            }
        }
        engine.start()
        withTimeout(10_000) { db.taskDao().getTaskByIdFlow("hub-task", owner).first { it != null } }
        assertTrue(snapshots >= 2)
    }

    @Test fun pageFailurePreservesCacheAndResumesWithoutAdvancingGlobalCursor() = runBlocking {
        db.taskDao().upsertTask(task("last-good-cache"))
        var pageZero = 0; var pageOne = 0
        val id = UUID.randomUUID().toString()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> response("""{"protocolVersion":2,"pagedSnapshot":true}""")
                request.path?.startsWith("/api/v2/sync/preview") == true -> response("""{"changes":[],"complete":false}""")
                request.path == "/api/v2/sync/bootstrap" -> response("""{"snapshotId":"$id","cursor":"7","expiresAt":"2099-01-01T00:00:00Z","pageCount":2,"protocolVersion":2}""")
                request.path?.endsWith("page=0") == true -> { pageZero++; response("""{"snapshotId":"$id","cursor":"7","page":0,"pageCount":2,"nextPage":1,"protocolVersion":2,"changes":[${taskChange("first-page") }]}""") }
                request.path?.endsWith("page=1") == true -> if (++pageOne == 1) response("{}", 503) else response("""{"snapshotId":"$id","cursor":"7","page":1,"pageCount":2,"nextPage":null,"protocolVersion":2,"changes":[${taskChange("second-page") }]}""")
                request.path?.startsWith("/api/v2/sync/pull") == true -> response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                else -> response("{}", 404)
            }
        }
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        assertNotNull(db.taskDao().getTaskById("last-good-cache", owner))
        assertNotNull(db.taskDao().getTaskById("first-page", owner))
        assertNull(db.syncMetaDao().get("v2:sync_cursor:$owner"))
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertEquals(1, pageZero)
        assertEquals("7", db.syncMetaDao().get("v2:sync_cursor:$owner"))
        assertNull(db.taskDao().getTaskById("last-good-cache", owner))
        assertNotNull(db.taskDao().getTaskById("second-page", owner))
    }

    @Test fun dateJoinObservesHubPlacementAndTaskUpdatesDespiteLocalDuplicate() = runBlocking {
        val date = "2026-10-13"
        db.taskDao().upsertTask(task("scheduled"))
        db.timePointDao().upsertTimePoints(listOf("local-date", "hub-date").map { TimePointEntity(it, owner,
            TimePointType.DATE, date, null, "1024", 1, null, null, now, now) })
        db.placementDao().upsertPlacement(PlacementEntity("placement", owner, "scheduled", "hub-date", "1024", 1, now, now))
        assertEquals("scheduled", db.placementDao().scheduledTasksFlow(owner, date).first().single().task.id)
        val updated = async { db.placementDao().scheduledTasksFlow(owner, date).first { it.singleOrNull()?.task?.status == TaskStatus.DONE } }
        db.taskDao().upsertTask(task("scheduled").copy(status = TaskStatus.DONE))
        assertEquals(TaskStatus.DONE, withTimeout(5_000) { updated.await() }.single().task.status)
    }

    @Test fun guardsRemainUntilLastMutationForAnEntityIsAcknowledged() = runBlocking {
        db.withTransaction {
            db.taskDao().upsertTask(task("edited", true))
            engine.recordLocalMutation("task.update", "edited", 1, mapOf("title" to "first"))
            engine.recordLocalMutation("task.update", "edited", 2, mapOf("title" to "second"))
        }
        val items = db.outboxDao().getPendingItems(owner)
        val guards = MutationGuards(db, api.json)
        db.withTransaction { guards.release(items[0]); db.outboxDao().deleteByMutationId(items[0].mutationId, owner) }
        assertTrue(db.taskDao().getTaskById("edited", owner)!!.pendingSync)
        db.withTransaction { guards.release(items[1]); db.outboxDao().deleteByMutationId(items[1].mutationId, owner) }
        assertFalse(db.taskDao().getTaskById("edited", owner)!!.pendingSync)
    }

    @Test fun incompleteLegacySnapshotCannotEraseCachedData() = runBlocking {
        db.taskDao().upsertTask(task("last-good-cache"))
        server.enqueue(response("{}", 404))
        server.enqueue(capabilities())
        server.enqueue(response("""{"tasks":[],"cursor":"10"}"""))
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        assertNotNull(db.taskDao().getTaskById("last-good-cache", owner))
        assertNull(db.syncMetaDao().get("v2:sync_cursor:$owner"))
    }

    @Test fun repairingLegacyProtectionDoesNotAssignUnrelatedRowsToTheFirstMutation() = runBlocking {
        db.withTransaction {
            db.taskDao().upsertTasks(listOf(task("one", true), task("two", true)))
            val first = OutboxEntity(mutationId = "first", clientId = auth.clientId, ownerId = owner, command = "task.update", entityId = "one", baseVersion = 1, payloadJson = "{\"title\":\"one\"}", occurredAt = now)
            val second = first.copy(mutationId = "second", entityId = "two")
            val guards = MutationGuards(db, api.json)
            guards.track(first); guards.track(second)
            guards.release(first)
            assertFalse(db.taskDao().getTaskById("one", owner)!!.pendingSync)
            assertTrue(db.taskDao().getTaskById("two", owner)!!.pendingSync)
        }
    }

    @Test fun incompletePushAcknowledgementPreservesAllPendingOperations() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        db.withTransaction {
            db.taskDao().upsertTask(task("edited", true))
            engine.recordLocalMutation("task.update", "edited", 1, mapOf("title" to "offline edit"))
        }
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path == "/api/v2/sync/push" -> response("{\"results\":[]}")
                request.path?.startsWith("/api/v2/sync/pull") == true -> response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                else -> response("{}", 404)
            }
        }
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        assertEquals(1, db.outboxDao().getPendingItems(owner).size)
        assertTrue(db.taskDao().getTaskById("edited", owner)!!.pendingSync)
    }

    @Test fun legacyMissingMarkdownMustNotBecomeAnExplicitClear() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        db.outboxDao().insert(OutboxEntity(
            mutationId = "old", clientId = auth.clientId, ownerId = owner, command = "note.update",
            entityId = "existing", baseVersion = 2, occurredAt = now, payloadJson = "{}",
        ))
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path?.startsWith("/api/v2/sync/pull") == true ->
                    response("""{"nextCursor":"1","changes":[],"hasMore":false}""")
                else -> response("{}", 400)
            }
        }
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        val retained = db.outboxDao().getPendingItems(owner).single()
        assertTrue(retained.lastError?.startsWith("TERMINAL:CLIENT_UPGRADE_REQUIRED") == true)
        assertEquals("{}", retained.payloadJson)
        assertEquals(2, server.requestCount)
    }

    @Test fun replayUsesTheOriginalClientIdentityEvenAfterDeviceMigration() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity(SyncEngine.v2SyncCursorKey(owner), "1"))
        db.withTransaction {
            db.taskDao().upsertTask(task("edited", true))
            engine.recordLocalMutation("task.update", "edited", 1, mapOf("title" to "edited"))
        }
        val original = java.util.UUID.randomUUID().toString()
        val item = db.outboxDao().getPendingItems(owner).single()
        db.outboxDao().insert(item.copy(clientId = original))
        val pull = """{"nextCursor":"1","changes":[],"hasMore":false}"""
        server.enqueue(capabilities())
        server.enqueue(response(pull))
        server.enqueue(response("{}", 503))
        server.enqueue(response(pull))
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        server.takeRequest()
        server.takeRequest()
        val push = server.takeRequest(2, java.util.concurrent.TimeUnit.SECONDS)!!
        val body = api.json.parseToJsonElement(push.body.readUtf8()).jsonObject
        assertEquals(original, body.getValue("clientId").jsonPrimitive.content)
        assertEquals(item.mutationId, db.outboxDao().getPendingItems(owner).single().mutationId)
    }

    @Test fun unrelatedAcknowledgementKeepsOutboxAndCannotOverwriteAnotherTask() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity(SyncEngine.v2SyncCursorKey(owner), "1"))
        db.withTransaction {
            db.taskDao().upsertTask(task("edited", true))
            db.taskDao().upsertTask(task("other"))
            engine.recordLocalMutation("task.update", "edited", 1, mapOf("title" to "edited"))
        }
        val id = db.outboxDao().getPendingItems(owner).single().mutationId
        val pull = """{"nextCursor":"1","changes":[],"hasMore":false}"""
        server.enqueue(capabilities())
        server.enqueue(response(pull))
        server.enqueue(response("""{"protocolVersion":2,"results":[{"mutationId":"$id","status":"applied","result":{"id":"other","referenceId":"task","title":"wrong","rank":"1024","version":2}}]}"""))
        server.enqueue(response(pull))
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        assertTrue(db.taskDao().getTaskById("edited", owner)!!.pendingSync)
        assertEquals("other", db.taskDao().getTaskById("other", owner)?.title)
        assertEquals(1, db.outboxDao().countPending(owner))
    }

    @Test fun sameOwnerOnDifferentHubsHasSeparateCacheWhileVerifiedAliasesShare() {
        auth.rememberHubIdentity("hub-a")
        val first = auth.databaseNamespace
        auth.hubOrigin = "https://second.test"; auth.rememberHubIdentity("hub-b")
        assertNotEquals(first, auth.databaseNamespace)
        auth.hubOrigin = "https://alias.test"; auth.rememberHubIdentity("hub-a")
        assertEquals(first, auth.databaseNamespace)
        auth.rememberHubIdentity("hub-replaced")
        assertNotEquals(first, auth.databaseNamespace)
    }

    @Test fun accountSwitchDuringHttpRequestCannotCommitOldData() = runBlocking {
        val received = CompletableDeferred<Unit>()
        val release = java.util.concurrent.CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/api/v2/sync/capabilities" -> response("{}", 404)
                "/api/v2/sync/status" -> capabilities()
                "/api/v2/sync/snapshot" -> { received.complete(Unit); release.await(5, java.util.concurrent.TimeUnit.SECONDS); response(snapshot("stale-response")) }
                else -> response("{}", 404)
            }
        }
        val flight = async { engine.triggerSync() }
        withTimeout(5_000) { received.await() }
        auth.ownerId = "different-owner"
        release.countDown()
        try { flight.await(); fail("stale request should be cancelled") } catch (_: CancellationException) { }
        assertNull(db.taskDao().getTaskById("stale-response", owner))
    }

    @Test fun pullKeepsRemoteShadowUntilThePendingMutationIsAcknowledged() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        val mutation = db.withTransaction {
            db.taskDao().upsertTask(task("edited", true))
            engine.recordLocalMutation("task.update", "edited", 1, mapOf("title" to "offline edit"))
            db.outboxDao().getPendingItems(owner).single()
        }
        var pushes = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path == "/api/v2/sync/push" -> if (++pushes == 1) response("{}", 503)
                    else response("""{"results":[{"mutationId":"${mutation.mutationId}","status":"applied","result":{"id":"edited","referenceId":"TEST-1","title":"confirmed edit","status":"TODO","rank":"1024","version":2}}]}""")
                request.path?.contains("cursor=1&") == true -> response("""{"nextCursor":"7","changes":[${taskChange("edited")}],"hasMore":false}""")
                request.path?.startsWith("/api/v2/sync/pull") == true -> response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                else -> response("{}", 404)
            }
        }
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        assertEquals(1, db.syncJournalDao().deferred().size)
        assertTrue(db.taskDao().getTaskById("edited", owner)!!.pendingSync)
        assertEquals("7", db.syncMetaDao().get("v2:sync_cursor:$owner"))
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertEquals("confirmed edit", db.taskDao().getTaskById("edited", owner)!!.title)
        assertTrue(db.syncJournalDao().deferred().isEmpty())
    }

    @Test fun boundedRefreshPreservesCacheAndDoesNotConfirmAnUnansweredRequest() = runBlocking {
        engine.stop()
        engine = SyncEngine(db, api, auth, syncBudgetMs = 250)
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        db.taskDao().upsertTask(task("cached"))
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = if (request.path == "/api/v2/sync/capabilities")
                capabilities() else MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
        }
        val result = withTimeout(5_000) { engine.triggerSync() }
        assertTrue(result is SyncOutcome.Failure)
        assertEquals(SyncState.ERROR, engine.syncState.value)
        assertNotNull(db.taskDao().getTaskById("cached", owner))
        assertNull(db.syncMetaDao().get("confirmed:$owner"))
    }

    @Test fun protectedDraftSurvivesAnUnexpectedSnapshotOwnerDuringDiscard() = runBlocking {
        db.withTransaction {
            db.taskDao().upsertTask(task("draft", true))
            engine.recordLocalMutation("task.create", "draft", null, mapOf("title" to "draft"))
        }
        val item = db.outboxDao().getPendingItems(owner).single()
        val affected = engine.discardPreview(item)
        server.enqueue(capabilities())
        server.enqueue(response(snapshot().replace(owner, "another-owner")))
        assertTrue(runCatching { engine.discardLocalMutation(item, affected) }.isFailure)
        assertEquals(listOf(item), db.outboxDao().getPendingItems(owner))
        assertTrue(db.taskDao().getTaskById("draft", owner)!!.pendingSync)
        assertNull(db.taskDao().getTaskById("hub-task", owner))
    }

    @Test fun discardRefusesUnexpectedDependantsEvenAfterAnExplicitPreview() = runBlocking {
        db.withTransaction {
            db.taskDao().upsertTask(task("draft", true))
            engine.recordLocalMutation("task.create", "draft", null, mapOf("title" to "draft"))
        }
        val item = db.outboxDao().getPendingItems(owner).single()
        val affected = engine.discardPreview(item)
        db.withTransaction {
            engine.recordLocalMutation("task.update", "draft", 1, mapOf("title" to "later draft"))
        }
        assertTrue(runCatching { engine.discardLocalMutation(item, affected) }.isFailure)
        assertEquals(0, server.requestCount)
        assertEquals(2, db.outboxDao().countPending(owner))
    }

    @Test fun unrelatedDelayedJournalCannotResurrectDeletedTaskAfterFullSnapshot() = runBlocking {
        db.taskDao().upsertTask(task("deleted"))
        db.syncJournalDao().defer(RemoteChangeEntity("task", "deleted", 1, taskChange("deleted")))
        server.enqueue(response("""{"protocolVersion":2,"pagedSnapshot":false}"""))
        server.enqueue(response(snapshot("only-task")))
        server.enqueue(response("""{"nextCursor":"7","changes":[],"hasMore":false}"""))
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertTrue(db.syncJournalDao().deferred().isEmpty())
        assertNull(db.taskDao().getTaskById("deleted", owner))
        assertNotNull(db.taskDao().getTaskById("only-task", owner))
    }

    @Test fun cursorAheadBlocksResetAndPushAndPreservesLocalIntent() = runBlocking {
        val key = SyncEngine.v2SyncCursorKey(owner)
        db.syncMetaDao().set(SyncMetaEntity(key, "91"))
        db.withTransaction {
            db.taskDao().upsertTask(task("keep", true))
            engine.recordLocalMutation("task.update", "keep", 1, mapOf("title" to "draft"))
        }
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path?.startsWith("/api/v2/sync/pull") == true -> response(
                    """{"code":"SYNC_CURSOR_EXPIRED","details":{"reason":"cursor_ahead"}}""", 410)
                else -> response("{}", 500)
            }
        }
        repeat(2) { assertTrue(engine.triggerSync() is SyncOutcome.Failure) }
        assertEquals(SyncState.INCOMPATIBLE, engine.syncState.value)
        assertEquals(2, server.requestCount)
        assertEquals("91", db.syncMetaDao().get(key))
        assertNull(db.syncMetaDao().get("confirmed:$owner"))
        assertEquals("draft", db.outboxDao().getPendingItems(owner).single().readableContent())
        assertTrue(db.taskDao().getTaskById("keep", owner)!!.pendingSync)
    }

    @Test fun missingCapabilitiesAndStatusNeverAuthorizeFullSnapshot() = runBlocking {
        db.taskDao().upsertTask(task("keep"))
        server.enqueue(response("{}", 404))
        server.enqueue(response("{}", 404))
        server.enqueue(response(snapshot()))
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        assertEquals(2, server.requestCount)
        assertNotNull(db.taskDao().getTaskById("keep", owner))
        assertNull(db.syncMetaDao().get(SyncEngine.v2SyncCursorKey(owner)))
    }

    @Test fun incompatibleWarmHubCannotWriteThroughPageOrOutbox() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity(SyncEngine.v2SyncCursorKey(owner), "1"))
        db.taskDao().upsertTask(task("keep"))
        server.enqueue(response("""{"protocolVersion":3}"""))
        server.enqueue(response(directory("untrusted")))
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        assertEquals(SyncState.INCOMPATIBLE, engine.syncState.value)
        assertTrue(engine.loadDirectoryPage(null) is SyncOutcome.Failure)
        assertEquals(1, server.requestCount)
        assertNotNull(db.taskDao().getTaskById("keep", owner))
        assertNull(db.taskDao().getTaskById("untrusted", owner))
    }

    @Test fun permissionDenialDoesNotPretendSessionOrProtocolExpired() = runBlocking {
        server.enqueue(response("""{"code":"FORBIDDEN"}""", 403))
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        assertEquals(SyncState.ERROR, engine.syncState.value)
        assertTrue(engine.lastSyncError.value.orEmpty().contains("权限"))
        assertTrue(auth.isLoggedIn)
        assertEquals(1, server.requestCount)
    }

    @Test fun expiredCursorRecoversThroughPagesWithoutDownloadingLegacySnapshot() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        db.taskDao().upsertTask(task("deleted-on-hub"))
        val id = UUID.randomUUID().toString()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path?.contains("cursor=1&") == true -> response("""{"code":"SYNC_CURSOR_EXPIRED","message":"expired"}""", 410)
                request.path == "/api/v2/sync/capabilities" -> response("""{"protocolVersion":2,"pagedSnapshot":true}""")
                request.path?.startsWith("/api/v2/sync/preview") == true -> response("""{"changes":[],"complete":false}""")
                request.path == "/api/v2/sync/bootstrap" -> response("""{"snapshotId":"$id","cursor":"7","expiresAt":"2099-01-01T00:00:00Z","pageCount":1,"protocolVersion":2}""")
                request.path?.endsWith("page=0") == true -> response("""{"snapshotId":"$id","cursor":"7","page":0,"pageCount":1,"nextPage":null,"protocolVersion":2,"changes":[${taskChange("current")}]}""")
                request.path?.startsWith("/api/v2/sync/pull") == true -> response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                else -> response("{}", 500)
            }
        }
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertNull(db.taskDao().getTaskById("deleted-on-hub", owner))
        assertNotNull(db.taskDao().getTaskById("current", owner))
        assertNotNull(db.syncMetaDao().get("confirmed:$owner"))
    }

    @Test fun revokedSessionCannotLeaveTheEngineSpinning() = runBlocking {
        auth.clearSession()
        try { engine.triggerSync(); fail("revoked session should cancel the old engine") }
        catch (_: CancellationException) { }
        assertEquals(SyncState.AUTH_REQUIRED, engine.syncState.value)
    }

    @Test fun missedSocketNotificationIsRecoveredByForegroundVerification() = runBlocking {
        engine.stop()
        engine = SyncEngine(db, api, auth, verificationIntervalMs = 200)
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        val publish = java.util.concurrent.atomic.AtomicBoolean(false)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path?.startsWith("/api/v2/sync/pull") == true -> if (publish.get())
                    response("""{"nextCursor":"7","changes":[${taskChange("missed-notification")}],"hasMore":false}""")
                    else response("""{"nextCursor":"1","changes":[],"hasMore":false}""")
                else -> response("{}", 404)
            }
        }
        engine.setForeground(true)
        engine.start()
        withTimeout(5_000) { db.syncMetaDao().observe("confirmed:$owner").first { it != null } }
        publish.set(true)
        withTimeout(5_000) { db.taskDao().getTaskByIdFlow("missed-notification", owner).first { it != null } }
        engine.setForeground(false)
    }

    @Test fun remoteChangesAreVisibleBeforeASlowUploadFinishes() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        db.withTransaction {
            db.taskDao().upsertTask(task("local-edit", true))
            engine.recordLocalMutation("task.update", "local-edit", 1, mapOf("title" to "draft"))
        }
        val uploading = CompletableDeferred<Unit>()
        val release = java.util.concurrent.CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path?.startsWith("/api/v2/sync/pull") == true -> response("""{"nextCursor":"7","changes":[${taskChange("remote-first")}],"hasMore":false}""")
                request.path == "/api/v2/sync/push" -> { uploading.complete(Unit); release.await(5, java.util.concurrent.TimeUnit.SECONDS); response("{}", 503) }
                else -> response("{}", 404)
            }
        }
        val flight = async { engine.triggerSync() }
        try {
            withTimeout(5_000) { uploading.await() }
            assertNotNull(db.taskDao().getTaskById("remote-first", owner))
            assertTrue(db.taskDao().getTaskById("local-edit", owner)!!.pendingSync)
        } finally { release.countDown() }
        assertTrue(flight.await() is SyncOutcome.Failure)
    }

    @Test fun returnedDateIdentityRewritesDependentPlacementsAndOutbox() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        db.withTransaction {
            db.timePointDao().upsertTimePoint(TimePointEntity("local-date", owner, TimePointType.DATE,
                "2026-10-13", null, "1024", 1, null, null, now, now, pendingSync = true))
            engine.recordLocalMutation("timePoint.date.create", "local-date", null, mapOf("localDate" to "2026-10-13"))
            db.placementDao().upsertPlacement(PlacementEntity("local-placement", owner, "scheduled", "local-date", "1024", 1, now, now, pendingSync = true))
            engine.recordLocalMutation("placement.create", "local-placement", null, mapOf("taskId" to "scheduled", "timePointId" to "local-date"))
        }
        var requests = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path == "/api/v2/sync/push" -> {
                    val body = api.json.parseToJsonElement(request.body.readUtf8()).jsonObject
                    val item = body.getValue("mutations").jsonArray.single().jsonObject
                    val mutationId = item.getValue("mutationId").jsonPrimitive.content
                    if (++requests == 1) response("""{"results":[{"mutationId":"$mutationId","status":"applied","result":{"id":"hub-date","type":"DATE","localDate":"2026-10-13","rank":"1024","version":1}}]}""")
                    else {
                        assertEquals("hub-date", item.getValue("payload").jsonObject.getValue("timePointId").jsonPrimitive.content)
                        response("""{"results":[{"mutationId":"$mutationId","status":"applied","result":{"id":"local-placement","taskId":"scheduled","timePointId":"hub-date","rank":"1024","version":1}}]}""")
                    }
                }
                request.path?.startsWith("/api/v2/sync/pull") == true -> response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                else -> response("{}", 404)
            }
        }
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertNull(db.timePointDao().getTimePointByIdIncludingDeleted("local-date", owner))
        assertEquals("hub-date", db.placementDao().getById("local-placement", owner)!!.timePointId)
        assertTrue(db.outboxDao().getPendingItems(owner).isEmpty())
    }

    @Test fun foregroundVerificationPullsWithoutReloadingThePage() = runBlocking {
        engine.stop()
        engine = SyncEngine(db, api, auth, verificationIntervalMs = 200)
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        val previews = java.util.concurrent.atomic.AtomicInteger(0)
        val pulls = java.util.concurrent.atomic.AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path?.startsWith("/api/v2/tree/children") == true -> {
                    previews.incrementAndGet()
                    response("""{"parentFolderId":null,"items":[],"nextCursor":null}""")
                }
                request.path?.startsWith("/api/v2/sync/pull") == true -> {
                    pulls.incrementAndGet()
                    response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                }
                request.path == "/api/v2/sync/capabilities" ->
                    response("""{"protocolVersion":2,"pagedSnapshot":true}""")
                else -> response("{}", 404)
            }
        }
        engine.setForeground(true)
        engine.start()
        withTimeout(5_000) { db.syncMetaDao().observe("confirmed:$owner").first { it != null } }
        withTimeout(5_000) { engine.syncState.first { it == SyncState.IDLE } }

        // A page entry reads its directory once; only the periodic verification
        // after it must stay on the incremental feed.
        engine.prioritizePage("directory:root", force = true)
        withTimeout(5_000) {
            engine.pageLoads.first { states -> (states["directory:root"]?.loadedAt ?: 0L) > 0L }
        }
        delay(250)
        val previewsAfterPage = previews.get()
        val pullsAfterPage = pulls.get()
        assertEquals(1, previewsAfterPage)

        delay(900)
        assertEquals(previewsAfterPage, previews.get())
        assertTrue(pulls.get() > pullsAfterPage)
        engine.setForeground(false)
    }

    @Test fun sameDateCapturesShareOneBatchAndKeepTheirPlacements() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        db.withTransaction {
            db.timePointDao().upsertTimePoint(TimePointEntity("local-date", owner, TimePointType.DATE,
                "2026-10-13", null, "1024", 1, null, null, now, now, pendingSync = true))
            for (id in listOf("a", "b")) {
                db.taskDao().upsertTask(task(id, true))
                db.placementDao().upsertPlacement(PlacementEntity("p-$id", owner, id, "local-date", "1024", 1, now, now, pendingSync = true))
                engine.recordLocalMutation("task.create", id, null, mapOf(
                    "title" to id, "localDate" to "2026-10-13", "datePointId" to "local-date", "placementId" to "p-$id",
                ))
            }
        }
        var pushes = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> response("""{"protocolVersion":2}""")
                request.path?.startsWith("/api/v2/sync/pull") == true -> response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                request.path == "/api/v2/sync/push" -> {
                    pushes++
                    val items = api.json.parseToJsonElement(request.body.readUtf8()).jsonObject.getValue("mutations").jsonArray
                    val results = items.joinToString(",") {
                        val id = it.jsonObject.getValue("mutationId")
                        """{"mutationId":$id,"status":"applied","result":{"point":{"id":"hub-date","type":"DATE","localDate":"2026-10-13","rank":"1024","version":1}}}"""
                    }
                    response("""{"protocolVersion":2,"results":[$results]}""")
                }
                else -> response("{}", 404)
            }
        }
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertEquals(1, pushes)
        assertEquals("hub-date", db.placementDao().getById("p-a", owner)?.timePointId)
        assertEquals("hub-date", db.placementDao().getById("p-b", owner)?.timePointId)
        assertTrue(db.syncJournalDao().guards().isEmpty())
        assertEquals(0, db.outboxDao().countPending(owner))
    }

    @Test fun rejectedWriteRemainsProtectedUntilSnapshotRetryCommits() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        db.withTransaction {
            db.taskDao().upsertTask(task("rejected", true))
            engine.recordLocalMutation("task.create", "rejected", null, mapOf("title" to "local draft"))
        }
        val id = db.outboxDao().getPendingItems(owner).single().mutationId
        var snapshots = 0
        var pushes = 0
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> response("""{"protocolVersion":2}""")
                request.path?.startsWith("/api/v2/sync/pull") == true -> response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                request.path == "/api/v2/sync/push" -> {
                    pushes++
                    response("""{"protocolVersion":2,"results":[{"mutationId":"$id","status":"rejected","error":{"code":"VALIDATION_FAILED"}}]}""")
                }
                request.path == "/api/v2/sync/snapshot" -> if (++snapshots == 1) response("{}", 503) else response(snapshot())
                else -> response("{}", 404)
            }
        }
        assertTrue(engine.triggerSync() is SyncOutcome.Failure)
        assertTrue(db.taskDao().getTaskById("rejected", owner)!!.pendingSync)
        assertTrue(db.outboxDao().getPendingItems(owner).single().needsReconciliation())
        engine.stop()
        engine = SyncEngine(db, api, auth)
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertNull(db.taskDao().getTaskById("rejected", owner))
        val retained = db.outboxDao().getPendingItems(owner).single()
        assertEquals("local draft", retained.readableContent())
        assertFalse(retained.needsReconciliation())
        assertEquals(SyncOutcome.Success, engine.triggerSync())
        assertEquals(2, snapshots)
        assertEquals(1, pushes)
    }

    @Test fun sessionChangeCancellationDoesNotLeaveTheEngineSyncing() = runBlocking {
        db.syncMetaDao().set(SyncMetaEntity("v2:sync_cursor:$owner", "1"))
        val pullStarted = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.path == "/api/v2/sync/capabilities" -> capabilities()
                request.path?.startsWith("/api/v2/sync/pull") == true -> {
                    pullStarted.countDown()
                    release.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    response("""{"nextCursor":"7","changes":[],"hasMore":false}""")
                }
                else -> response("{}", 404)
            }
        }
        // UNDISPATCHED is required: blocking on the latch must not starve the
        // test event loop before triggerSync has started its engine flight.
        val flight = async(start = CoroutineStart.UNDISPATCHED) { engine.triggerSync() }
        assertTrue(pullStarted.await(5, java.util.concurrent.TimeUnit.SECONDS))
        auth.advanceSession()
        release.countDown()
        runCatching { withTimeout(5_000) { flight.await() } }
        assertEquals(SyncState.IDLE, engine.syncState.value)
    }
}
