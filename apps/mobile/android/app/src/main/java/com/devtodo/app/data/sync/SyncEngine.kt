package com.devtodo.app.data.sync

import androidx.room.withTransaction
import com.devtodo.app.data.local.*
import com.devtodo.app.data.model.*
import com.devtodo.app.data.remote.ApiClient
import com.devtodo.app.data.remote.ApiClientException
import com.devtodo.app.data.remote.ApiFailureCategory
import com.devtodo.app.data.security.SecureAuthManager
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.*
import java.util.concurrent.ThreadLocalRandom

enum class SyncState {
    IDLE, SYNCING, OFFLINE, AUTH_REQUIRED, INCOMPATIBLE, SERVER_UNAVAILABLE, ERROR
}

sealed interface SyncOutcome {
    data object Success : SyncOutcome
    /** Durable bootstrap checkpoint; callers must continue rather than claim completion. */
    data object Continuing : SyncOutcome
    data class Failure(val message: String) : SyncOutcome
}

data class LoadProgress(val phase: String = "cache", val completedPages: Int = 0, val totalPages: Int = 0,
    val complete: Boolean = false)

class SyncEngine(
    private val db: AppDatabase,
    private val api: ApiClient,
    private val authManager: SecureAuthManager,
    private val syncBudgetMs: Long = 45_000L,
    private val verificationIntervalMs: Long = 60_000L,
    private val bootstrapSliceMs: Long = 8_000L,
) {
    private class BootstrapPending : Exception()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val _syncState = MutableStateFlow(SyncState.IDLE)
    val syncState: StateFlow<SyncState> = _syncState.asStateFlow()

    private val _lastSyncError = MutableStateFlow<String?>(null)
    val lastSyncError: StateFlow<String?> = _lastSyncError.asStateFlow()
    private val _loadProgress = MutableStateFlow(LoadProgress())
    val loadProgress: StateFlow<LoadProgress> = _loadProgress.asStateFlow()
    private val _pageLoads = MutableStateFlow<Map<String, PageLoadState>>(emptyMap())
    val pageLoads = _pageLoads.asStateFlow()
    private val _directoryPages = MutableStateFlow<Map<String, DirectoryPageState>>(emptyMap())
    val directoryPages = _directoryPages.asStateFlow()
    @Volatile private var foreground = false
    @Volatile private var activePage: String? = null
    @Volatile private var embeddedPage: String? = null
    private class UnsupportedRead : Exception()
    private fun visible(key: String) = activePage == null || key == activePage || key == embeddedPage
    fun setEmbeddedTask(taskId: String?) {
        val key = taskId?.let { "task:$it" }
        val previous = embeddedPage
        embeddedPage = key
        if (previous != null && previous != key && previous != activePage) cancelPage(previous)
        if (key != null && networkAvailable) scope.launch { readPage(key) }
    }
    private fun cancelPage(key: String) = synchronized(pageFlights) {
        pageFlights.remove(key)?.cancel()
        _pageLoads.update { pages ->
            pages[key]?.let { pages + (key to it.copy(loading = false)) } ?: pages
        }
    }
    private val pageFlights = mutableMapOf<String, Deferred<SyncOutcome>>()
    private val priorityReads = Semaphore(2)
    private val flightLock = Any()
    private var syncFlight: Deferred<SyncOutcome>? = null
    private var syncRequested = 0L
    private var retrySyncJob: Job? = null
    private var retrySyncAttempt = 0
    private var engineEpoch = 0L
    private var sharedCursorObserver: Job? = null
    @Volatile private var lastAppliedCursor: String? = null
    private val boundSession = authManager.sessionKey

    private val capabilityLock = Mutex()
    private var capabilityTime = 0L
    @Volatile private var capabilities: SyncCapabilities? = null
    private val _hubInfo = MutableStateFlow<String?>(null)
    val hubInfo = _hubInfo.asStateFlow()

    internal suspend fun ensureCompatible(force: Boolean = false): SyncCapabilities = capabilityLock.withLock {
        ensureSession()
        val checked = capabilities
        if (!force && checked != null && System.nanoTime() - capabilityTime in 0 until 300_000_000_000L) {
            return@withLock checked
        }
        capabilities = null
        val result = api.syncCapabilities()
        val info = result.getOrElse { error ->
            if (error !is ApiClientException || error.statusCode != 404 || error.errorCode == "INVALID_RESPONSE") throw error
            // A missing route alone does not establish legacy support.
            SyncCapabilities(api.legacyProtocol(), preview = false, directoryPaging = false)
        }
        ensureSession()
        _hubInfo.value = "客户端 ${api.installedVersion ?: "未知"} · 中枢 ${info.serverVersion ?: "版本未知"} · 协议 ${info.protocolVersion}" +
            (if (info.pagedSnapshot) "" else " · 整包兼容模式")
        info.validate(api.installedVersion, authManager.verifiedHubId)
        capabilityTime = System.nanoTime()
        capabilities = info
        info
    }

    private suspend fun ensureSession() {
        currentCoroutineContext().ensureActive()
        if (authManager.sessionKey != boundSession) {
            if (!authManager.isLoggedIn) {
                _syncState.value = SyncState.AUTH_REQUIRED
                _lastSyncError.value = "登录已失效，请重新登录"
            }
            throw CancellationException("账户或中枢已变化")
        }
    }

    /** All callers share an engine-owned flight. Logout cancels manual refresh too. */
    suspend fun recheckCompatibility(): SyncOutcome {
        capabilities = null
        _syncState.value = SyncState.IDLE
        return triggerSync()
    }

    suspend fun triggerSync(): SyncOutcome {
        if (_syncState.value == SyncState.INCOMPATIBLE) return SyncOutcome.Failure(_lastSyncError.value ?: "需要检查中枢兼容性")
        val flight = synchronized(flightLock) {
            syncRequested++
            syncFlight?.takeIf { it.isActive } ?: scope.async {
                var outcome: SyncOutcome
                var passes = 0
                var consumedRequest = 0L
                val flightStartedAt = System.nanoTime()
                do {
                    val requested = synchronized(flightLock) { syncRequested }
                    consumedRequest = requested
                    outcome = try {
                        val remaining = syncBudgetMs - (System.nanoTime() - flightStartedAt) / 1_000_000
                        withTimeout(remaining.coerceAtLeast(1L)) { runSync() }
                    } catch (timeout: TimeoutCancellationException) {
                        currentCoroutineContext().ensureActive()
                        val message = "更新超时，已保留缓存和加载进度，可重试"
                        _syncState.value = SyncState.ERROR
                        _lastSyncError.value = message
                        SyncOutcome.Failure(message)
                    }
                    passes++
                    if (outcome !is SyncOutcome.Success) break
                } while (passes < 2 && synchronized(flightLock) { requested != syncRequested })
                if (outcome is SyncOutcome.Failure) scheduleSyncRetry()
                else { retrySyncAttempt = 0; retrySyncJob?.cancel() }
                if (outcome is SyncOutcome.Success && synchronized(flightLock) { consumedRequest != syncRequested }) {
                    // Notifications during the final pass must not wait for polling.
                    currentCoroutineContext()[Job]?.invokeOnCompletion {
                        if (started) scope.launch { triggerSync() }
                    }
                }
                android.util.Log.d("TaskDockSync", "stage=sync passes=$passes durationMs=${(System.nanoTime()-flightStartedAt)/1_000_000} state=${_syncState.value}")
                outcome
            }.also { syncFlight = it }
        }
        return flight.await()
    }

    private fun scheduleSyncRetry() {
        if (!started || !networkAvailable || !authManager.isLoggedIn ||
            _syncState.value in setOf(SyncState.AUTH_REQUIRED, SyncState.INCOMPATIBLE) ||
            retrySyncJob?.isActive == true) return
        val delayMs = (1_000L shl retrySyncAttempt.coerceAtMost(5)).coerceAtMost(30_000L)
        retrySyncAttempt++
        retrySyncJob = scope.launch {
            delay(delayMs + ThreadLocalRandom.current().nextLong(500))
            retrySyncJob = null
            triggerSync()
        }
    }

    private val socketLock = Any()
    @Volatile private var activeWebSocket: WebSocket? = null
    private var socketConnecting = false
    @Volatile private var started = false
    @Volatile private var networkAvailable = true
    private var socketGeneration = 0L
    private var reconnectAttempt = 0
    private var reconnectJob: Job? = null
    @Volatile private var socketReady = false
    private var socketAuthTimeout: Job? = null

    // Outbox mutations are recorded inside Room transactions; a sync fired from
    // inside the transaction can read the pre-commit snapshot and find nothing
    // to push. Observing the outbox table fires after commit, so every write is
    // pushed immediately no matter where it was recorded.
    private val outboxRequests = Channel<Unit>(Channel.CONFLATED)

    companion object {
        private const val SYNC_CURSOR_KEY = "sync_cursor"
        private const val OUTBOX_DEBOUNCE_MS = 80L
        private const val MAX_PUSH_MUTATIONS = 100
        private const val MAX_PUSH_BYTES = 900_000
        private const val TARGET_PUSH_BYTES = 256_000

        /**
         * The activity and the widget worker can both hold a SyncEngine in the
         * same process. A process-wide gate prevents two push/pull flights from
         * racing the same outbox and entity versions.
         */
        private val PROCESS_SYNC_MUTEX = Mutex()

        fun v2SyncCursorKey(ownerId: String): String = "v2:$SYNC_CURSOR_KEY:$ownerId"
    }

    private fun syncCursorKey(ownerId: String): String = "$SYNC_CURSOR_KEY:$ownerId"

    private val isoFormat: SimpleDateFormat
        get() = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }

    fun start() {
        watchSharedCursor()
        val alreadyStarted = synchronized(socketLock) {
            if (started) true
            else {
                started = true
                reconnectAttempt = 0
                false
            }
        }
        if (alreadyStarted) {
            if (networkAvailable && synchronized(flightLock) { syncFlight?.isActive != true }) scope.launch { triggerSync() }
            return
        }
        connectWebSocket()
        scope.launch { outboxSyncLoop() }
        scope.launch { observeOutbox() }
        scope.launch {
            triggerSync()
        }
        scope.launch {
            while (isActive) {
                // Only accelerate foreground recovery when realtime is unavailable.
                val interval = if (!socketReady) minOf(verificationIntervalMs, 15_000L)
                    else if (api.isConstrainedNetwork) verificationIntervalMs * 3 else verificationIntervalMs
                delay(interval)
                if (!foreground || !networkAvailable || !authManager.isLoggedIn) continue
                // The visible page is rendered from Room, so the incremental
                // feed already refreshes it. A periodic page preview would send
                // the same entities twice and make the status banner look like
                // stale cache during every check.
                if (_syncState.value == SyncState.SYNCING) continue
                triggerSync()
            }
        }
    }

    fun setForeground(value: Boolean) { foreground = value }

    private fun watchSharedCursor() {
        if (sharedCursorObserver?.isActive == true) return
        val owner = authManager.ownerId ?: return
        sharedCursorObserver = scope.launch {
            val key = v2SyncCursorKey(owner)
            var previous = db.syncMetaDao().get(key)
            db.syncMetaDao().observe(key).collect { cursor ->
                if (cursor != previous && cursor != lastAppliedCursor) {
                    // Widget/other engine consumed the shared feed. Its private
                    // membership map cannot update ours; revalidate the visible page.
                    activePage?.takeIf { it.startsWith("directory:") }?.let { page ->
                        scope.launch { refreshDirectoryPage(page.removePrefix("directory:").takeUnless { it == "root" }) }
                    }
                }
                previous = cursor
            }
        }
    }

    fun prioritizePage(key: String, force: Boolean = false) {
        val previousPage = activePage
        activePage = key
        if (previousPage != null && previousPage != key && previousPage != embeddedPage) cancelPage(previousPage)
        if (!networkAvailable || !authManager.isLoggedIn) return
        val previous = _pageLoads.value[key]
        if (!force && previous?.error == null && previous != null &&
            System.currentTimeMillis() - previous.loadedAt in 0 until verificationIntervalMs) return
        scope.launch {
            if (activePage != key) return@launch
            readPage(key)
            // start() already schedules the initial catch-up. Do not add a second
            // pass to every navigation when a recent complete feed is available.
            if (!started || _syncState.value != SyncState.SYNCING &&
                !isRecentlyConfirmed(authManager.ownerId?.let {
                    db.syncMetaDao().get("confirmed:$it")?.toLongOrNull()
                } ?: 0L, System.currentTimeMillis(), verificationIntervalMs)) triggerSync()
        }
    }

    private suspend fun readPage(key: String): SyncOutcome? = when {
        key.startsWith("task:") -> loadTaskDetails(key.removePrefix("task:"))
        key.startsWith("directory:") -> loadDirectoryPage(key.removePrefix("directory:").takeUnless { it == "root" })
        key == "today" -> loadPreview(key)
        else -> null
    }

    /** The indicator waits for the visible scope. The engine owns both flights. */
    suspend fun refreshVisible(key: String?): SyncOutcome {
        if (_syncState.value == SyncState.INCOMPATIBLE) return recheckCompatibility()
        val global = scope.async { triggerSync() }
        if (!networkAvailable || key == null) return global.await()
        val local = if (key.startsWith("directory:")) {
            refreshDirectoryPage(key.removePrefix("directory:").takeUnless { it == "root" })
        } else readPage(key)
        return if (local == null || _pageLoads.value[key]?.unsupported == true) global.await() else local
    }

    private suspend fun pageRequest(key: String, block: suspend () -> PageLoadState): SyncOutcome {
        val flight = synchronized(pageFlights) {
            if (pageFlights.size >= 48) {
                pageFlights.entries.removeAll { !it.value.isActive && it.key != key && it.key != activePage }
                _pageLoads.update { states -> states.filterKeys { it in pageFlights || it == key || it == activePage } }
                _directoryPages.update { states -> states.filterKeys { it in pageFlights || it == key || it == activePage } }
            }
            pageFlights[key]?.takeIf { it.isActive } ?: scope.async(start = CoroutineStart.LAZY) {
                val job = currentCoroutineContext()[Job]
                fun publish(transform: (PageLoadState) -> PageLoadState) = synchronized(pageFlights) {
                    if (pageFlights[key] === job) _pageLoads.update { it + (key to transform(it[key] ?: PageLoadState())) }
                }
                fun failure(message: String): SyncOutcome.Failure {
                    publish { it.copy(loading = false, error = message) }
                    return SyncOutcome.Failure(message)
                }
                if (!visible(key)) throw CancellationException("页面已变化")
                publish { it.copy(loading = true, error = null) }
                try {
                    val start = System.nanoTime()
                    val result = withTimeout(12_000L) {
                        priorityReads.withPermit {
                            if (_syncState.value == SyncState.INCOMPATIBLE) throw SyncBlocked(_lastSyncError.value ?: "请检查兼容性")
                            ensureCompatible()
                            block().also { ensureSession() }
                        }
                    }
                    publish { result.copy(loadedAt = System.currentTimeMillis()) }
                    android.util.Log.d("TaskDockSync", "stage=page scope=${key.substringBefore(':')} durationMs=${(System.nanoTime()-start)/1_000_000} partial=${result.partial}")
                    SyncOutcome.Success
                } catch (_: UnsupportedRead) {
                    publish { PageLoadState(unsupported = true) }
                    SyncOutcome.Success
                } catch (timeout: TimeoutCancellationException) {
                    currentCoroutineContext().ensureActive()
                    failure("页面更新超时，显示已缓存内容")
                } catch (cancelled: CancellationException) { throw cancelled
                } catch (error: Exception) {
                    ensureSession()
                    if (error is SyncBlocked) {
                        _lastSyncError.value = syncFailureMessage(error)
                        _syncState.value = SyncState.INCOMPATIBLE
                    }
                    failure(syncFailureMessage(error))
                } finally {
                    publish { it.copy(loading = false) }
                }
            }.also { pageFlights[key] = it; it.start() }
        }
        return flight.await()
    }

    private suspend fun loadPreview(key: String): SyncOutcome = pageRequest(key) {
        val owner = authManager.ownerId ?: error("账户不可用")
        val date = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply {
            timeZone = TimeZone.getTimeZone(db.settingsDao().getSettings(owner)?.timezone ?: "Asia/Shanghai")
        }.format(Date())
        val folder = key.takeIf { it.startsWith("directory:") }?.removePrefix("directory:")?.takeUnless { it == "root" }
        if (capabilities?.preview == false) throw UnsupportedRead()
        val generation = db.syncMetaDao().get("reconciled:$owner")
        val response = api.syncPreview(date, folder)
        val failure = response.exceptionOrNull() as? ApiClientException
        // Older v2 Hubs have no preview route. The caller still runs the
        // authoritative global sync; absence is not a page failure forever.
        if (failure?.statusCode == 404 && failure.errorCode != "INVALID_RESPONSE") throw UnsupportedRead()
        val preview = response.getOrThrow()
        require(!preview.complete) { "首屏响应不能作为完整快照" }
        validateFeed(preview.changes)
        require(preview.coverage?.localDate?.let { it == date } != false)
        db.withTransaction {
            ensureSession()
            require(generation == db.syncMetaDao().get("reconciled:$owner"))
            applyV2Changes(preview.changes, owner)
        }
        PageLoadState(partial = preview.coverage?.placementsHasMore != false, localDate = date)
    }

    suspend fun loadDirectoryPage(parent: String?, append: Boolean = false): SyncOutcome {
        watchSharedCursor()
        val key = "directory:${parent ?: "root"}"
        return pageRequest(key) {
            if (capabilities?.directoryPaging == false) throw UnsupportedRead()
            _directoryPages.update { if (key in it) it else it + (key to DirectoryPageState()) }
            val previous = _directoryPages.value[key] ?: DirectoryPageState()
            if (append && (!previous.initialized || previous.nextCursor == null)) throw CancellationException("没有更多目录页")
            var extending = append
            val owner = authManager.ownerId ?: error("账户不可用")
            val generationKey = "reconciled:$owner"
            var generation = db.syncMetaDao().get(generationKey)
            var result = api.directoryChildren(parent, previous.nextCursor.takeIf { append })
            if (generation != db.syncMetaDao().get(generationKey)) {
                // A complete snapshot removed missing rows while this request
                // was in flight. Never resurrect them using an older partial read.
                extending = false
                generation = db.syncMetaDao().get(generationKey)
                result = api.directoryChildren(parent)
            }
            if ((result.exceptionOrNull() as? ApiClientException)?.statusCode == 404 &&
                (result.exceptionOrNull() as? ApiClientException)?.errorCode !in setOf("ENTITY_NOT_FOUND", "INVALID_RESPONSE")) throw UnsupportedRead()
            val expired = (result.exceptionOrNull() as? ApiClientException)?.category == ApiFailureCategory.CURSOR_EXPIRED
            val page = if (expired && append) {
                // A revision change invalidates the chain, not the Room cache.
                extending = false
                api.directoryChildren(parent).getOrThrow()
            } else result.getOrThrow()
            require(page.parentFolderId == parent) { "目录页面不属于当前目录" }
            val changes = page.items.map { item ->
                when (item.kind) {
                    "TASK" -> {
                        val task = requireNotNull(item.task)
                        require(item.folder == null && task.parentFolderId == parent)
                        ChangeItem("0", "task", task.id, task.version, "upsert", api.json.encodeToJsonElement(task))
                    }
                    "FOLDER" -> {
                        val folder = requireNotNull(item.folder)
                        require(item.task == null && folder.parentFolderId == parent && item.aggregate != null)
                        ChangeItem("0", "folder", folder.id, folder.version, "upsert", api.json.encodeToJsonElement(folder))
                    }
                    else -> error("未知目录项目类型")
                }
            }
            require(page.nextCursor == null || page.nextCursor != previous.nextCursor || !extending) { "目录游标未前进" }
            db.withTransaction {
                ensureSession()
                require(generation == db.syncMetaDao().get(generationKey)) { "目录读取期间快照已更新，请重试" }
                applyV2Changes(changes, owner)
            }
            ensureSession()
            _directoryPages.update { pages ->
                pages + (key to (pages[key] ?: DirectoryPageState()).merge(page, extending))
            }
            PageLoadState(partial = page.nextCursor != null)
        }
    }

    suspend fun refreshDirectoryPage(parent: String?): SyncOutcome {
        val key = "directory:${parent ?: "root"}"
        // A manual refresh arriving during pagination must eventually read a
        // new first page, not mistake the next-page flight for a full refresh.
        try {
            synchronized(pageFlights) { pageFlights[key]?.takeIf { it.isActive } }?.await()
        } catch (_: CancellationException) {
            currentCoroutineContext().ensureActive()
        }
        return loadDirectoryPage(parent)
    }

    /** Feed updates and acknowledged local creations stay visible in loaded directories. */
    private fun includeDirectoryChanges(changes: List<ChangeItem>) {
        _directoryPages.update { pages ->
            pages.mapValues { (key, state) ->
                run {
                    val parent = key.removePrefix("directory:").takeUnless { it == "root" }
                    val relevant = changes.filter { change ->
                        change.entityType in setOf("task", "folder") && change.operation == "upsert" &&
                            change.snapshot?.jsonObject?.get("parentFolderId")?.jsonPrimitive?.contentOrNull == parent
                    }
                    state.copy(
                        taskIds = state.taskIds + relevant.filter { it.entityType == "task" }.map { it.entityId },
                        folderIds = state.folderIds + relevant.filter { it.entityType == "folder" }.map { it.entityId },
                        retainedTaskIds = state.retainedTaskIds + relevant.filter { it.entityType == "task" }.map { it.entityId },
                        retainedFolderIds = state.retainedFolderIds + relevant.filter { it.entityType == "folder" }.map { it.entityId },
                    )
                }
            }
        }
    }

    private suspend fun outboxSyncLoop() {
        for (request in outboxRequests) {
            // Coalesce bursts (a capture writes task + note + placement) into a
            // single push instead of one request per mutation.
            delay(OUTBOX_DEBOUNCE_MS)
            triggerSync()
        }
    }

    private suspend fun observeOutbox() {
        val ownerId = authManager.ownerId ?: return
        var seen = emptySet<String>()
        db.outboxDao().getPendingItemsFlow(ownerId).collect { pending ->
            val ids = pending.map { it.mutationId }.toSet()
            if ((ids - seen).isNotEmpty()) outboxRequests.trySend(Unit)
            seen = ids
        }
    }

    fun stop() {
        engineEpoch++
        api.cancelSessionCalls(boundSession)
        val socket = synchronized(socketLock) {
            started = false
            reconnectJob?.cancel()
            reconnectJob = null
            reconnectAttempt = 0
            val current = activeWebSocket
            activeWebSocket = null
            socketConnecting = false
            current
        }
        // Stop cancels every in-flight sync, refresh, and reconnect child as
        // well as the socket. The parent scope stays reusable when the app
        // logs out/in again, while no old engine generation can continue to
        // mutate the database after stop.
        scope.coroutineContext.cancelChildren()
        synchronized(flightLock) { syncFlight = null }
        synchronized(pageFlights) { pageFlights.clear() }
        _pageLoads.value = emptyMap()
        _directoryPages.value = emptyMap()
        sharedCursorObserver = null
        socketReady = false
        socketAuthTimeout?.cancel()
        socketAuthTimeout = null
        retrySyncJob = null
        socket?.close(1000, "App closed")
        _syncState.value = SyncState.IDLE
    }

    fun setNetworkAvailable(available: Boolean, routeChanged: Boolean = false) {
        val socketToCancel = synchronized(socketLock) {
            if (networkAvailable == available && !routeChanged) return
            networkAvailable = available
            capabilities = null
            // A default route can be replaced without an intervening offline callback.
            socketGeneration++
            reconnectJob?.cancel()
            reconnectJob = null
            reconnectAttempt = 0
            socketAuthTimeout?.cancel()
            socketReady = false
            socketConnecting = false
            activeWebSocket.also { activeWebSocket = null }
        }
        socketToCancel?.cancel()
        if (!available) {
            if (started) _syncState.value = SyncState.OFFLINE
            return
        }
        if (started) {
            if (_syncState.value == SyncState.OFFLINE) _syncState.value = SyncState.IDLE
            connectWebSocket()
            scope.launch {
                synchronized(flightLock) { syncFlight?.takeIf { it.isActive } }?.join()
                if (networkAvailable) triggerSync()
            }
        }
    }

    private fun connectWebSocket() {
        if (!started || !networkAvailable || !authManager.isLoggedIn) return
        val generation: Long
        synchronized(socketLock) {
            if (!started || !networkAvailable || activeWebSocket != null || socketConnecting) return
            generation = ++socketGeneration
            socketConnecting = true
            socketReady = false
        }
        try {
            val socket = api.createV2WebSocket(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (isCurrentSocket(webSocket, generation)) {
                        android.util.Log.d("TaskDockSync", "realtime=handshake")
                    }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (!isCurrentSocket(webSocket, generation)) return
                    try {
                        val element = api.json.parseToJsonElement(text).jsonObject
                        val type = element["type"]?.jsonPrimitive?.content
                        if (type == "ready") {
                            if (element["protocolVersion"]?.jsonPrimitive?.intOrNull?.let { it != 2 } == true) {
                                // Realtime is optional. Verify HTTP compatibility independently.
                                capabilities = null
                                webSocket.close(1000, "Unsupported realtime protocol")
                                scope.launch { triggerSync() }
                                return
                            }
                            socketReady = true
                            socketAuthTimeout?.cancel()
                            synchronized(socketLock) { reconnectAttempt = 0 }
                            android.util.Log.d("TaskDockSync", "realtime=ready")
                        }
                        if (type in setOf("sync.required", "ready")) {
                            // During first bootstrap, the global feed cannot yet
                            // advance. Refresh just the visible page independently.
                            if (type == "sync.required" && !_loadProgress.value.complete) activePage?.let { page ->
                                if (page.startsWith("directory:")) {
                                    scope.launch { refreshDirectoryPage(page.removePrefix("directory:").takeUnless { it == "root" }) }
                                } else prioritizePage(page, force = true)
                            }
                            scope.launch { triggerSync() }
                        }
                    } catch (_: Exception) {}
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    handleWebSocketEnd(webSocket, generation)
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    // Reply to the close frame; otherwise onClosed may never arrive.
                    webSocket.close(code, null)
                    handleWebSocketEnd(webSocket, generation)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    handleWebSocketEnd(webSocket, generation)
                }
            })
            synchronized(socketLock) {
                if (started && networkAvailable && socketGeneration == generation &&
                    (socketConnecting || activeWebSocket === socket) && (activeWebSocket == null || activeWebSocket === socket)) {
                    activeWebSocket = socket
                    socketConnecting = false
                    socketAuthTimeout?.cancel()
                    socketAuthTimeout = scope.launch {
                        delay(10_000L)
                        if (isCurrentSocket(socket, generation) && !socketReady) {
                            socket.cancel()
                            handleWebSocketEnd(socket, generation)
                        }
                    }
                } else {
                    socket.cancel()
                }
            }
        } catch (_: Exception) {
            synchronized(socketLock) { if (socketGeneration == generation) socketConnecting = false }
            scheduleReconnect()
        }
    }

    private fun isCurrentSocket(socket: WebSocket, generation: Long): Boolean = synchronized(socketLock) {
        // A localhost/pooled handshake can callback before newWebSocket returns.
        if (socketGeneration == generation && socketConnecting && activeWebSocket == null && started && networkAvailable) {
            activeWebSocket = socket
        }
        activeWebSocket === socket && socketGeneration == generation && authManager.sessionKey == boundSession
    }

    private fun handleWebSocketEnd(socket: WebSocket, generation: Long) {
        val shouldReconnect = synchronized(socketLock) {
            if (socketGeneration != generation || (activeWebSocket !== socket && !(activeWebSocket == null && socketConnecting))) return@synchronized false
            activeWebSocket = null
            socketConnecting = false
            socketReady = false
            socketAuthTimeout?.cancel()
            started && networkAvailable && authManager.isLoggedIn
        }
        if (shouldReconnect) {
            scope.launch {
                // Refresh an expired short-lived access token before opening
                // the next first-message-authenticated WebSocket.
                api.restoreSessionAsync()
                scheduleReconnect()
            }
        }
    }

    private fun scheduleReconnect() {
        synchronized(socketLock) {
            if (!started || !networkAvailable || !authManager.isLoggedIn || reconnectJob?.isActive == true)
                return
            val attempt = reconnectAttempt.coerceAtMost(6)
            reconnectAttempt = (reconnectAttempt + 1).coerceAtMost(7)
            val backoffMs = (1_000L shl attempt).coerceAtMost(60_000L)
            val jitterMs = ThreadLocalRandom.current().nextLong(0L, 1_001L)
            reconnectJob = scope.launch {
                delay(backoffMs + jitterMs)
                synchronized(socketLock) { reconnectJob = null }
                if (started && networkAvailable && authManager.isLoggedIn) connectWebSocket()
            }
        }
    }

    private suspend fun triggerV1Sync() = withContext(Dispatchers.IO) {
        if (!authManager.isLoggedIn) return@withContext
        val ownerId = authManager.ownerId ?: return@withContext
        if (_syncState.value == SyncState.SYNCING) return@withContext
        _syncState.value = SyncState.SYNCING
        _lastSyncError.value = null

        try {
            val cursorKey = v2SyncCursorKey(ownerId)
            var cursor = db.syncMetaDao().get(cursorKey)
            if (cursor == null) {
                val snapshotRes = api.getSnapshot()
                if (snapshotRes.isSuccess) {
                    val snap = snapshotRes.getOrThrow()
                    applySnapshot(snap, ownerId)
                    cursor = snap.cursor
                    db.syncMetaDao().set(SyncMetaEntity(cursorKey, cursor))
                } else {
                    throw snapshotRes.exceptionOrNull() ?: Exception("Failed to fetch snapshot")
                }
            }

            val pending = db.outboxDao().getPendingItems(ownerId)
            if (pending.isNotEmpty()) {
                val mutations = pending.map { out ->
                    Mutation(
                        mutationId = out.mutationId,
                        command = out.command,
                        entityId = out.entityId,
                        baseVersion = out.baseVersion,
                        occurredAt = out.occurredAt,
                        payload = api.json.decodeFromString(out.payloadJson)
                    )
                }
                val pushRes = api.pushSync(mutations)
                if (pushRes.isFailure) {
                    throw pushRes.exceptionOrNull() ?: IOException("Push sync failed")
                }
                val results = pushRes.getOrThrow().results
                for (res in results) {
                    if (res.status == "applied") {
                        db.outboxDao().deleteByMutationId(res.mutationId, ownerId)
                    } else if (res.status == "conflict") {
                        db.outboxDao().deleteByMutationId(res.mutationId, ownerId)
                        val original = pending.find { it.mutationId == res.mutationId }
                        db.conflictDao().insert(
                            ConflictEntity(
                                mutationId = res.mutationId,
                                ownerId = ownerId,
                                command = original?.command,
                                entityType = original?.command?.split(".")?.getOrNull(0) ?: "unknown",
                                entityId = original?.entityId ?: "",
                                localJson = original?.payloadJson ?: "{}",
                                serverJson = res.result?.toString() ?: "{}",
                                createdAt = isoFormat.format(Date())
                            )
                        )
                    } else {
                        db.outboxDao().deleteByMutationId(res.mutationId, ownerId)
                    }
                }
            }

            var currentCursor = db.syncMetaDao().get(cursorKey) ?: "0"
            var hasMore = true
            while (hasMore) {
                val pullRes = api.pullSync(currentCursor, 100)
                if (pullRes.isSuccess) {
                    val result = pullRes.getOrThrow()
                    applyChanges(result.changes, ownerId)
                    currentCursor = result.cursor
                    db.syncMetaDao().set(SyncMetaEntity(cursorKey, currentCursor))
                    hasMore = result.hasMore
                } else {
                    throw pullRes.exceptionOrNull() ?: IOException("Pull sync failed")
                }
            }

            _syncState.value = SyncState.IDLE
        } catch (e: Exception) {
            _syncState.value = classifyError(e)
            _lastSyncError.value = e.message
        }
    }

    private suspend fun runSync(): SyncOutcome = PROCESS_SYNC_MUTEX.withLock {
        withContext(Dispatchers.IO) {
            ensureSession()
            if (!authManager.isLoggedIn) {
                val message = "登录已失效，请重新登录"
                _syncState.value = SyncState.AUTH_REQUIRED
                _lastSyncError.value = message
                return@withContext SyncOutcome.Failure(message)
            }
            val ownerId = authManager.ownerId
            if (ownerId.isNullOrBlank()) {
                val message = "账户信息不可用，请重新登录"
                _syncState.value = SyncState.AUTH_REQUIRED
                _lastSyncError.value = message
                return@withContext SyncOutcome.Failure(message)
            }
            if (!networkAvailable) {
                _loadProgress.value = LoadProgress("cache", complete = db.syncMetaDao().get(v2SyncCursorKey(ownerId)) != null)
                val message = "当前处于离线状态，请检查网络后重试"
                _syncState.value = SyncState.OFFLINE
                _lastSyncError.value = message
                return@withContext SyncOutcome.Failure(message)
            }
            _syncState.value = SyncState.SYNCING
            _lastSyncError.value = null
            try {
                ensureCompatible()
                repairProtection(ownerId)
                val cursorKey = v2SyncCursorKey(ownerId)
                var cursor = db.syncMetaDao().get(cursorKey)
                if (cursor == null || db.syncMetaDao().get("bootstrap:$ownerId") != null) {
                    bootstrap(ownerId)
                    cursor = db.syncMetaDao().get(cursorKey)
                } else {
                    _loadProgress.value = LoadProgress("refresh", complete = true)
                }

                // Remote reads must not wait behind a large or failing Outbox.
                // Pending rows are protected and their remote versions journalled.
                pullRemote(ownerId)

                // Confirm the remote history before consuming a rejection from a previous run.
                reconcileRejectedMutations(ownerId)
                val hadPending = db.outboxDao().getPendingItems(ownerId).isNotEmpty()
                var pushFailure: Exception? = null
                val blockedMutation = try { pushPendingV2(ownerId) }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (failure: Exception) {
                    if (classifyError(failure) in setOf(SyncState.AUTH_REQUIRED, SyncState.INCOMPATIBLE)) throw failure
                    pushFailure = failure
                    null
                }
                val reconciledRejected = reconcileRejectedMutations(ownerId)

                // Each successful upload batch already pulled its changes. Only
                // an uncertain response or a reconciliation needs a final pull.
                if ((hadPending && pushFailure != null) || reconciledRejected) pullRemote(ownerId)
                replayDeferred(ownerId)
                _loadProgress.value = LoadProgress("ready", complete = true)
                pushFailure?.let { throw it }
                if (blockedMutation != null) {
                    _syncState.value = SyncState.ERROR
                    val message = "有未提交的操作，请在设置中检查队列"
                    _lastSyncError.value = message
                    SyncOutcome.Failure(message)
                } else {
                    _syncState.value = if (networkAvailable) SyncState.IDLE else SyncState.OFFLINE
                    SyncOutcome.Success
                }
            } catch (_: BootstrapPending) {
                // A committed checkpoint is progress, not a network failure.
                // Finish this flight so priority reads and other workers get a turn.
                _syncState.value = SyncState.IDLE
                currentCoroutineContext()[Job]?.invokeOnCompletion {
                    if (started) scope.launch { delay(250); triggerSync() }
                }
                SyncOutcome.Continuing
            } catch (cancelled: CancellationException) {
                // A timeout is handled by triggerSync, which marks ERROR. A
                // session/hub change instead cancels this flight while the
                // coroutine is still active; never leave the UI in SYNCING.
                if (currentCoroutineContext().isActive && _syncState.value == SyncState.SYNCING) {
                    _syncState.value =
                        if (authManager.isLoggedIn) SyncState.IDLE else SyncState.AUTH_REQUIRED
                }
                throw cancelled
            } catch (error: Exception) {
                ensureSession()
                _syncState.value = classifyError(error)
                val message = syncFailureMessage(error)
                if (_syncState.value == SyncState.INCOMPATIBLE) capabilities = null
                _lastSyncError.value = message
                SyncOutcome.Failure(message)
            }
        }
    }

    private suspend fun pullRemote(ownerId: String) {
        val cursorKey = v2SyncCursorKey(ownerId)
        var cursor = db.syncMetaDao().get(cursorKey) ?: "0"
        var resynced = false
        while (true) {
            val startedAt = System.nanoTime()
            val result = try { api.pullSyncV2(cursor, 200).getOrThrow() }
            catch (error: ApiClientException) {
                if (error.reason == "cursor_ahead") throw SyncBlocked("中枢历史发生回退，已暂停同步。请核对备份和中枢地址")
                if (error.category != ApiFailureCategory.CURSOR_EXPIRED || resynced) throw error
                bootstrap(ownerId)
                cursor = db.syncMetaDao().get(cursorKey) ?: error("缺少快照游标")
                resynced = true
                continue
            }
            ensureSession()
            requireProtocol(result.protocolVersion)
            validateFeed(result.changes)
            require(result.cursor.matches(Regex("\\d+")) && result.cursor.toBigInteger() >= cursor.toBigInteger() &&
                (!result.hasMore || result.cursor.toBigInteger() > cursor.toBigInteger())) { "增量游标未正确前进" }
            db.withTransaction {
                applyV2Changes(result.changes, ownerId)
                if (result.changes.isNotEmpty()) lastAppliedCursor = result.cursor
                db.syncMetaDao().set(SyncMetaEntity(cursorKey, result.cursor))
                if (!result.hasMore) db.syncMetaDao().set(SyncMetaEntity("confirmed:$ownerId", System.currentTimeMillis().toString()))
            }
            android.util.Log.d("TaskDockSync", "stage=pullAndApply rows=${result.changes.size} durationMs=${(System.nanoTime()-startedAt)/1_000_000} more=${result.hasMore}")
            includeDirectoryChanges(result.changes)
            cursor = result.cursor
            if (!result.hasMore) break
        }
    }

    private suspend fun bootstrap(ownerId: String) {
        val sliceStarted = System.nanoTime()
        _loadProgress.value = LoadProgress("preview")
        val support = ensureCompatible()
        if (!support.pagedSnapshot) {
            _loadProgress.value = LoadProgress("snapshot")
            applyV2Snapshot(api.getSnapshotV2().getOrThrow(), ownerId)
            return
        }

        val key = "bootstrap:$ownerId"
        val pageKey = "$key:page"
        val format = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply {
            timeZone = TimeZone.getTimeZone(db.settingsDao().getSettings(ownerId)?.timezone ?: "Asia/Shanghai")
        }
        var date = format.format(Date())
        var restarted = false
        while (true) {
            var manifest = db.syncMetaDao().get(key)?.let { api.json.decodeFromString<BootstrapManifest>(it) }
            if (manifest == null) {
                val priorityFolder = activePage?.takeIf { it.startsWith("directory:") }
                    ?.removePrefix("directory:")?.takeUnless { it == "root" }
                if (support.preview) {
                    // Optional acceleration. An old v2 hub can lack preview even with paged bootstrap.
                    suspend fun previewAt(day: String) {
                        // The visible Today page uses this same unfiltered preview.
                        // Join its flight rather than spending another round trip.
                        if (activePage == "today" && priorityFolder == null) {
                            val current = _pageLoads.value["today"]
                            if (current?.localDate == day && current.error == null &&
                                isRecentlyConfirmed(current.loadedAt, System.currentTimeMillis(), verificationIntervalMs)) return
                            try {
                                loadPreview("today")
                            } catch (_: CancellationException) {
                                currentCoroutineContext().ensureActive()
                            }
                            if (_syncState.value == SyncState.INCOMPATIBLE)
                                throw SyncBlocked(_lastSyncError.value ?: "请检查中枢兼容性")
                            return
                        }
                        val generation = db.syncMetaDao().get("reconciled:$ownerId")
                        val result = api.syncPreview(day, priorityFolder)
                        if ((result.exceptionOrNull() as? ApiClientException)?.statusCode == 404) return
                        val page = result.getOrThrow()
                        require(!page.complete && page.coverage?.localDate?.let { it == day } != false)
                        validateFeed(page.changes)
                        db.withTransaction {
                            ensureSession()
                            require(generation == db.syncMetaDao().get("reconciled:$ownerId"))
                            applyV2Changes(page.changes, ownerId)
                        }
                    }
                    previewAt(date)
                    format.timeZone = TimeZone.getTimeZone(db.settingsDao().getSettings(ownerId)?.timezone ?: "Asia/Shanghai")
                    val correctedDate = format.format(Date())
                    if (correctedDate != date) {
                        date = correctedDate
                        previewAt(date)
                    }
                }
                manifest = api.createBootstrap(date).getOrThrow()
                requireProtocol(manifest.protocolVersion)
                validateCheckpoint(manifest.cursor, db.syncMetaDao().get(v2SyncCursorKey(ownerId)), manifest.pageCount, 0)
                db.withTransaction {
                    ensureSession()
                    db.syncJournalDao().resetBootstrap()
                    db.syncMetaDao().set(SyncMetaEntity(key, api.json.encodeToString(manifest)))
                    db.syncMetaDao().set(SyncMetaEntity(pageKey, "0"))
                }
            }
            requireProtocol(manifest.protocolVersion)
            var page = db.syncMetaDao().get(pageKey)?.toIntOrNull() ?: 0
            // An interrupted upgrade or a missing checkpoint must not turn
            // incomplete membership into permission to delete unobserved rows.
            if (page !in 0..manifest.pageCount || page != db.syncJournalDao().bootstrapPageCount()) {
                db.withTransaction {
                    ensureSession()
                    db.syncJournalDao().resetBootstrap()
                    db.syncMetaDao().set(SyncMetaEntity(pageKey, "0"))
                }
                page = 0
            }
            validateCheckpoint(manifest.cursor, db.syncMetaDao().get(v2SyncCursorKey(ownerId)), manifest.pageCount, page)
            _loadProgress.value = LoadProgress("bootstrap", page, manifest.pageCount)
            try {
                while (page < manifest.pageCount) {
                    // Do not start another bulk page while a visible-page read
                    // is waiting. The immutable page checkpoint remains intact.
                    while (api.isConstrainedNetwork && synchronized(pageFlights) { pageFlights.values.any { it.isActive } }) {
                        ensureSession()
                        delay(100)
                    }
                    val batch = api.bootstrapPage(manifest.snapshotId, page).getOrThrow()
                    requireProtocol(batch.protocolVersion)
                    validateFeed(batch.changes)
                    require(batch.snapshotId == manifest.snapshotId && batch.cursor == manifest.cursor &&
                        batch.page == page && batch.pageCount == manifest.pageCount && batch.protocolVersion == 2 &&
                        batch.nextPage == (page + 1).takeIf { it < manifest.pageCount }) { "快照页面校验失败，已保留缓存" }
                    require(batch.changes.isNotEmpty() && batch.changes.all { it.snapshot != null && it.operation == "upsert" &&
                        (it.entityType in MutationGuards.tables || it.entityType == "settings") })
                    db.withTransaction {
                        ensureSession()
                        applyV2Changes(batch.changes, ownerId)
                        db.syncJournalDao().seen(batch.changes.map { BootstrapRowEntity(it.entityType, it.entityId) } +
                            BootstrapRowEntity("__page", page.toString()))
                        db.syncMetaDao().set(SyncMetaEntity(pageKey, (page + 1).toString()))
                    }
                    page++
                    _loadProgress.value = LoadProgress("bootstrap", page, manifest.pageCount)
                    android.util.Log.d("TaskDockSync", "bootstrap pages=$page/${manifest.pageCount} rows=${batch.changes.size}")
                    if (page < manifest.pageCount && (System.nanoTime() - sliceStarted) / 1_000_000 >= bootstrapSliceMs) {
                        throw BootstrapPending()
                    }
                    yield()
                }
                db.withTransaction {
                    ensureSession()
                    require(db.syncJournalDao().bootstrapPageCount() == manifest.pageCount)
                    // Never infer deletion from a partial page or preview.
                    for ((type, table) in MutationGuards.tables.filterKeys { it != "project" }) {
                        db.openHelper.writableDatabase.execSQL("DELETE FROM $table WHERE ownerId = ? AND pendingSync = 0 AND id NOT IN (SELECT entityId FROM bootstrap_rows WHERE entityType = ?)", arrayOf(ownerId, type))
                    }
                    clearDeferredAfterCheckpoint(ownerId)
                    db.syncMetaDao().set(SyncMetaEntity(v2SyncCursorKey(ownerId), manifest.cursor))
                    db.syncMetaDao().set(SyncMetaEntity("reconciled:$ownerId", UUID.randomUUID().toString()))
                    db.syncMetaDao().set(SyncMetaEntity("protocol:$ownerId", "2"))
                    db.syncMetaDao().remove(key)
                    db.syncMetaDao().remove(pageKey)
                    db.syncJournalDao().resetBootstrap()
                }
                return
            } catch (error: ApiClientException) {
                if (error.category != ApiFailureCategory.CURSOR_EXPIRED || restarted) throw error
                db.withTransaction { ensureSession(); db.syncMetaDao().remove(key); db.syncMetaDao().remove(pageKey) }
                restarted = true
            }
        }
    }

    suspend fun loadTaskDetails(taskId: String): SyncOutcome = pageRequest("task:$taskId") {
            val epoch = engineEpoch
            ensureSession()
            val owner = authManager.ownerId ?: error("账户不可用")
            val generation = db.syncMetaDao().get("reconciled:$owner")
            val detail = api.taskDetails(taskId).getOrThrow()
            require(detail.task.id == taskId && detail.note.taskId == taskId &&
                detail.steps.all { it.taskId == taskId } && detail.placements.all { it.taskId == taskId })
            if (epoch != engineEpoch) throw CancellationException("详情请求已失效")
            fun <T> change(type: String, id: String, version: Long, value: T, serializer: kotlinx.serialization.SerializationStrategy<T>) =
                ChangeItem("0", type, id, version, "upsert", api.json.encodeToJsonElement(serializer, value))
            val changes = buildList {
                add(change("task", detail.task.id, detail.task.version, detail.task, TreeTaskDto.serializer()))
                add(change("note", detail.note.id, detail.note.version, detail.note, NoteDto.serializer()))
                detail.steps.forEach { add(change("taskStep", it.id, it.version, it, TaskStepDto.serializer())) }
                detail.placements.forEach { add(change("placement", it.id, it.version, it, PlacementDto.serializer())) }
                detail.workflowMemberships.forEach {
                    require(it.taskId == taskId)
                    add(change("workflowTaskMembership", it.id, it.version, it, WorkflowTaskMembershipDto.serializer()))
                }
            }
            db.withTransaction {
                ensureSession()
                require(generation == db.syncMetaDao().get("reconciled:$owner")) { "详情读取期间快照已更新，请重试" }
                applyV2Changes(changes, owner)
            }
            PageLoadState()
    }

    fun prioritizeDirectory(folderId: String?) {
        prioritizePage("directory:${folderId ?: "root"}")
    }

    /**
     * Clear the optimistic `pendingSync` flag for the entity an applied mutation
     * targeted, so a later snapshot resync can reconcile it like any server row.
     * Cascading deletes also clear the child tombstones that the server mutation
     * owns; otherwise the pull guard would intentionally preserve them forever.
     */
    private suspend fun markEntitySynced(ownerId: String, item: OutboxEntity) {
        require(item.ownerId == ownerId)
        MutationGuards(db, api.json).release(item)
    }

    private suspend fun reconcileRejectedMutations(ownerId: String): Boolean {
        val pending = db.outboxDao().getPendingItems(ownerId)
        val rejected = pending.filter { it.needsReconciliation() }.map { it.mutationId }.toSet()
        if (rejected.isEmpty()) return false
        // A timeout, process death or failed snapshot leaves both the original
        // bytes and the need to reconcile durable. Retry on the next flight.
        val snapshot = api.getSnapshotV2().getOrThrow()
        db.withTransaction {
            ensureSession()
            val current = db.outboxDao().getPendingItems(ownerId)
            val stillRejected = current.filter { it.mutationId in rejected && it.needsReconciliation() }
                .map { it.mutationId }.toSet()
            if (stillRejected.isEmpty()) return@withTransaction
            val closure = mutationClosure(current, db.syncJournalDao().guards(), stillRejected)
            current.filter { it.mutationId in closure }.forEach { item ->
                val reason = item.lastError?.removePrefix("TERMINAL:") ?: "DEPENDENCY_REJECTED: 前置操作被中枢拒绝"
                db.outboxDao().recordAttempt(item.id, ownerId, Long.MAX_VALUE, RECONCILED + reason)
                markEntitySynced(ownerId, item)
            }
            applyV2Snapshot(snapshot, ownerId)
        }
        return true
    }

    suspend fun readConflictVersion(item: OutboxEntity): JsonObject {
        ensureSession()
        require(item.ownerId == authManager.ownerId && item.command in setOf("task.update", "note.update"))
        ensureCompatible()
        val detail = api.taskDetails(item.entityId).getOrThrow()
        ensureSession()
        require(detail.task.id == item.entityId && detail.note.taskId == item.entityId &&
            detail.task.ownerId.let { it == null || it == item.ownerId } &&
            detail.note.ownerId.let { it == null || it == item.ownerId }) { "中枢版本与当前任务不匹配" }
        return if (item.command == "note.update") api.json.encodeToJsonElement(detail.note).jsonObject
            else api.json.encodeToJsonElement(detail.task).jsonObject
    }

    suspend fun discardPreview(item: OutboxEntity): List<OutboxEntity> = db.withTransaction {
        ensureSession()
        require(item.ownerId == authManager.ownerId) { "操作不属于当前账户" }
        val pending = db.outboxDao().getPendingItems(item.ownerId)
        require(item in pending) { "待提交操作已变化，请重新查看" }
        val closure = mutationClosure(pending, db.syncJournalDao().guards(), setOf(item.mutationId))
        pending.filter { it.mutationId in closure }
    }

    suspend fun discardLocalMutation(item: OutboxEntity, confirmed: List<OutboxEntity>) = PROCESS_SYNC_MUTEX.withLock {
        require(discardPreview(item) == confirmed) { "受影响操作已变化，请重新确认" }
        ensureCompatible()
        val snapshot = api.getSnapshotV2().getOrThrow()
        db.withTransaction {
            ensureSession()
            require(discardPreview(item) == confirmed) { "受影响操作已变化，请重新确认" }
            confirmed.forEach {
                markEntitySynced(item.ownerId, it)
                db.outboxDao().deleteByMutationId(it.mutationId, item.ownerId)
                db.conflictDao().markResolvedByMutationId(it.mutationId, item.ownerId, isoFormat.format(Date()))
            }
            applyV2Snapshot(snapshot, item.ownerId)
        }
    }

    private fun classifyError(error: Throwable): SyncState {
        var current: Throwable? = error
        while (current != null) {
            if (current is SyncBlocked) return SyncState.INCOMPATIBLE
            if (current is ApiClientException) {
                return when (current.category) {
                    ApiFailureCategory.AUTH_REQUIRED -> SyncState.AUTH_REQUIRED
                    ApiFailureCategory.INCOMPATIBLE -> SyncState.INCOMPATIBLE
                    ApiFailureCategory.SERVER_UNAVAILABLE -> SyncState.SERVER_UNAVAILABLE
                    ApiFailureCategory.REQUEST_REJECTED -> SyncState.ERROR
                    ApiFailureCategory.CURSOR_EXPIRED -> SyncState.ERROR
                }
            }
            if (current is IOException) return if (networkAvailable) SyncState.SERVER_UNAVAILABLE else SyncState.OFFLINE
            current = current.cause
        }
        return SyncState.ERROR
    }

    private data class ConvertedOutbox(val source: OutboxEntity, val mutation: Mutation)

    private data class PendingEntityIds(
        val folders: Set<String>,
        val tasks: Set<String>,
        val notes: Set<String>,
        val taskSteps: Set<String>,
        val timePoints: Set<String>,
        val placements: Set<String>,
        val workflows: Set<String>,
        val workflowStages: Set<String>,
        val memberships: Set<String>,
        val settings: Boolean,
    )

    private suspend fun pendingEntityIds(ownerId: String): PendingEntityIds = PendingEntityIds(
        folders = db.folderDao().getPendingIds(ownerId).toSet(),
        tasks = db.taskDao().getPendingIds(ownerId).toSet(),
        notes = db.noteDao().getPendingIds(ownerId).toSet(),
        taskSteps = db.taskStepDao().getPendingIds(ownerId).toSet(),
        timePoints = db.timePointDao().getPendingIds(ownerId).toSet() + db.syncJournalDao().guards().filter { it.entityType == "timePoint" }.map { it.entityId },
        placements = db.placementDao().getPendingIds(ownerId).toSet() + db.syncJournalDao().guards().filter { it.entityType == "placement" }.map { it.entityId },
        workflows = db.workflowDao().getPendingWorkflowIds(ownerId).toSet(),
        workflowStages = db.workflowDao().getPendingStageIds(ownerId).toSet(),
        memberships = db.workflowDao().getPendingMembershipIds(ownerId).toSet(),
        settings = db.outboxDao().getPendingItems(ownerId).any { it.command == "settings.update" && it.lastError?.startsWith(RECONCILED) != true },
    )

    /**
     * Pushes only due, non-terminal mutations in bounded requests. A single
     * oversized request used to poison the entire queue because the API rejects
     * more than 500 mutations (and also has a body-size limit).
     *
     * @return a user-actionable message when the server permanently rejected or
     * conflicted with at least one mutation.
     */
    private suspend fun pushPendingV2(ownerId: String): String? {
        val pending = db.outboxDao().getDueItems(ownerId, System.currentTimeMillis())
        if (pending.isEmpty()) return null
        db.withTransaction {
            ensureSession()
            val tracked = db.syncJournalDao().guards().map { it.mutationId }.toSet()
            pending.filter { it.mutationId !in tracked }.forEach { MutationGuards(db, api.json).track(it) }
        }

        var blockedMessage: String? = null
        val converted = mutableListOf<ConvertedOutbox>()
        for (item in pending) {
            if (item.lastError?.startsWith("CLIENT_UPGRADE_REQUIRED") == true ||
                item.lastError?.startsWith("TERMINAL:CLIENT_UPGRADE_REQUIRED") == true
            ) continue
            val archiveOperationId = pending
                .firstOrNull { it.command == "project.archive" && it.entityId == item.entityId }
                ?.mutationId
            val convertedItem = convertV1Outbox(item, archiveOperationId)
            if (convertedItem != null) {
                converted += convertedItem
            } else {
                blockedMessage = blockedMessage ?: "有本地操作需要升级后才能同步"
            }
        }
        if (converted.isEmpty()) return blockedMessage

        for (batch in splitPushBatches(converted)) {
            if (batch.size == 1 && encodedPushSize(batch) > MAX_PUSH_BYTES) {
                val source = batch.single().source
                val message = "TERMINAL:mutation payload exceeds the sync request limit"
                db.withTransaction {
                    ensureSession()
                    db.outboxDao().recordAttempt(source.id, ownerId, Long.MAX_VALUE, message)
                }
                blockedMessage = blockedMessage ?: message.removePrefix("TERMINAL:")
                continue
            }

            ensureSession()
            // A date creation may return the existing server ID. Re-read later
            // dependent batches after the acknowledged mapping was committed.
            val live = db.outboxDao().getPendingItems(ownerId).associateBy { it.mutationId }
            val blocked = live.values.filter { it.blocksDependants() }
                .map { it.mutationId }.toSet()
            val blockedIds = if (blocked.isEmpty()) emptySet() else mutationClosure(
                live.values.toList(), db.syncJournalDao().guards(), blocked)
            val refreshed = batch.mapNotNull { converted ->
                live[converted.source.mutationId]?.let { item ->
                    if (item.mutationId in blockedIds || item.lastError?.startsWith("TERMINAL:") == true) {
                        blockedMessage = blockedMessage ?: "前置操作待处理，已保留后续修改"
                        null
                    } else if (item == converted.source) converted else convertV1Outbox(item, null)
                }
            }
            if (refreshed.isEmpty()) continue
            val pushStarted = System.nanoTime()
            val push = api.pushSyncV2(refreshed.map { it.mutation }, refreshed.first().source.clientId).getOrThrow()
            requireProtocol(push.protocolVersion)
            ensureSession()
            android.util.Log.d("TaskDockSync", "stage=push mutations=${refreshed.size} durationMs=${(System.nanoTime() - pushStarted) / 1_000_000}")
            require(push.results.map { it.mutationId }.toSet() == refreshed.map { it.mutation.mutationId }.toSet() &&
                push.results.size == refreshed.size && push.results.all { it.status in setOf("applied", "conflict", "rejected") }) { "上传结果不完整，离线队列已保留" }
            val submitted = refreshed.associate { it.mutation.mutationId to it.source }
            push.results.filter { it.status == "applied" }.forEach {
                validateAcknowledgement(submitted.getValue(it.mutationId), it.result)
            }
            for (result in push.results) {
                val original = submitted.getValue(result.mutationId)
                when (result.status) {
                    "applied" -> {
                        db.withTransaction {
                            ensureSession()
                            reconcileReturnedIds(ownerId, original, result.result)
                            db.outboxDao().deleteByMutationId(result.mutationId, ownerId)
                            db.conflictDao().markResolvedByMutationId(result.mutationId, ownerId, isoFormat.format(Date()))
                            // The optimistic row is now authoritative on the server,
                            // so drop its pending flag before the next pull.
                            markEntitySynced(ownerId, original)
                            // A replayed legacy receipt can describe a folder deleted since the first upload.
                            if (!original.isRetiredFolderStatus()) applyReturnedResult(ownerId, original.command, result.result)
                        }
                    }
                    "conflict" -> {
                        val detail = result.error?.toString() ?: result.message ?: "VERSION_CONFLICT"
                        val message = "CONFLICT:$detail"
                        db.withTransaction {
                            ensureSession()
                            db.outboxDao().recordAttempt(original.id, ownerId, Long.MAX_VALUE, message)
                            db.conflictDao().markResolvedByMutationId(original.mutationId, ownerId, isoFormat.format(Date()))
                            db.conflictDao().insert(
                                ConflictEntity(
                                    mutationId = original.mutationId,
                                    ownerId = ownerId,
                                    command = original.command,
                                    entityType = original.command.substringBefore('.'),
                                    entityId = original.entityId,
                                    localJson = original.payloadJson,
                                    serverJson = result.error?.toString() ?: "{}",
                                    createdAt = isoFormat.format(Date()),
                                ),
                            )
                        }
                        blockedMessage = blockedMessage ?: "有同步冲突需要处理"
                    }
                    else -> {
                        val detail = result.error?.toString() ?: result.message ?: "v2 mutation 未应用"
                        val message = "TERMINAL:$detail"
                        db.withTransaction {
                            ensureSession()
                            db.outboxDao().recordAttempt(original.id, ownerId, Long.MAX_VALUE, message)
                        }
                        blockedMessage = blockedMessage ?: "有同步操作被中枢拒绝"
                    }
                }
            }
            // Yield between bounded uploads so other devices' changes remain visible.
            pullRemote(ownerId)
        }
        return blockedMessage
    }

    private suspend fun splitPushBatches(items: List<ConvertedOutbox>): List<List<ConvertedOutbox>> {
        val batches = mutableListOf<List<ConvertedOutbox>>()
        var current = mutableListOf<ConvertedOutbox>()
        val guards = db.syncJournalDao().guards().groupBy { it.mutationId }
        val writes = items.associate { it.source.mutationId to writeTargets(it.source, guards[it.source.mutationId].orEmpty()) }
        fun targets(item: ConvertedOutbox) = writes.getValue(item.source.mutationId)
        for (item in items) {
            if (item.source.command in setOf("timePoint.date.create", "placement.create", "placement.copy", "placement.move")) {
                if (current.isNotEmpty()) batches += current
                batches += listOf(item)
                current = mutableListOf()
                continue
            }
            val candidate = current + item
            val dependencies = targets(item) + references(item.source)
            if (current.isNotEmpty() &&
                (current.first().source.clientId != item.source.clientId ||
                    candidate.size > MAX_PUSH_MUTATIONS || encodedPushSize(candidate) > TARGET_PUSH_BYTES ||
                    current.any { previous -> targets(previous).any { it in dependencies } })
            ) {
                batches += current
                current = mutableListOf(item)
            } else {
                current += item
            }
        }
        if (current.isNotEmpty()) batches += current
        return batches
    }

    private fun encodedPushSize(batch: List<ConvertedOutbox>): Int =
        api.json.encodeToString(
            V2PushRequest(
                clientId = batch.first().source.clientId,
                mutations = batch.map { it.mutation },
            ),
        ).toByteArray(Charsets.UTF_8).size

    private suspend fun convertV1Outbox(item: OutboxEntity, archiveOperationId: String?): ConvertedOutbox? {
        val payload = api.json.decodeFromString<Map<String, JsonElement>>(item.payloadJson)
        val converted = when (item.command) {
            "project.create" -> Mutation(item.mutationId, "folder.create", item.entityId, null, item.occurredAt,
                mapOf("parentFolderId" to JsonNull, "title" to (payload["name"] ?: JsonPrimitive("未命名目录"))))
            "project.update" -> Mutation(item.mutationId, "folder.update", item.entityId, item.baseVersion, item.occurredAt,
                mapOf("title" to (payload["name"] ?: return markUpgradeRequired(item))))
            "project.archive" -> Mutation(item.mutationId, "folder.archiveTree", item.entityId, item.baseVersion, item.occurredAt,
                mapOf("operationId" to JsonPrimitive(archiveOperationId ?: item.mutationId)))
            "project.restore" -> Mutation(item.mutationId, "folder.restoreTree", item.entityId, null, item.occurredAt,
                mapOf("operationId" to (payload["operationId"] ?: JsonPrimitive(archiveOperationId ?: item.entityId))))
            "task.create" -> {
                val parent = payload["projectId"] ?: payload["parentFolderId"] ?: JsonNull
                val title = payload["title"] ?: return markUpgradeRequired(item)
                Mutation(item.mutationId, "task.create", item.entityId, null, item.occurredAt,
                    buildMap {
                        put("parentFolderId", parent)
                        put("title", title)
                        payload["noteId"]?.let { put("noteId", it) }
                        payload["localDate"]?.let { put("localDate", it) }
                        payload["timePointId"]?.let { put("timePointId", it) }
                        payload["datePointId"]?.let { put("datePointId", it) }
                        payload["placementId"]?.let { put("placementId", it) }
                    })
            }
            "task.update" -> {
                if (payload.keys.any { it in setOf("projectId", "category", "priority", "rank") }) return markUpgradeRequired(item)
                Mutation(item.mutationId, "task.update", item.entityId, item.baseVersion, item.occurredAt,
                    payload.filterKeys { it == "title" || it == "status" })
            }
            "task.archive", "task.restore", "task.duplicate", "task.delete" -> Mutation(item.mutationId, item.command, item.entityId, item.baseVersion, item.occurredAt, payload)
            "note.update" -> {
                // Absence in an older outbox is not an explicit request to erase a note.
                val content = (payload["contentMarkdown"] as? JsonPrimitive)?.takeIf { it.isString }
                    ?: return markUpgradeRequired(item)
                if (item.baseVersion == null || (payload.containsKey("taskId") &&
                    payload["taskId"] != JsonPrimitive(item.entityId))) return markUpgradeRequired(item)
                Mutation(item.mutationId, "note.update", item.entityId, item.baseVersion, item.occurredAt,
                    mapOf("taskId" to JsonPrimitive(item.entityId), "contentMarkdown" to content))
            }
            "timePoint.date.create", "timePoint.event.create", "timePoint.update",
            "timePoint.reach", "timePoint.unreach", "timePoint.archive", "timePoint.restore", "timePoint.delete",
            "timePoint.reorder",
            "placement.create", "placement.remove", "placement.move", "placement.copy", "placement.reorder" ->
                Mutation(item.mutationId, item.command, item.entityId, item.baseVersion, item.occurredAt, payload)
            "folder.create", "folder.update", "folder.archiveTree", "folder.restoreTree", "folder.deleteTree",
            "tree.move", "taskStep.create", "taskStep.update", "taskStep.move", "taskStep.delete",
            "workflow.create", "workflow.update", "workflow.archive", "workflow.restore", "workflow.delete",
            "workflowStage.create", "workflowStage.update", "workflowStage.move", "workflowStage.delete",
            "workflowTask.add", "workflowTask.move", "workflowTask.remove" ->
                Mutation(item.mutationId, item.command, item.entityId, item.baseVersion, item.occurredAt, payload)
            "settings.update" ->
                Mutation(item.mutationId, item.command, item.entityId, item.baseVersion, item.occurredAt, payload)
            else -> return markUpgradeRequired(item)
        }
        return ConvertedOutbox(item, converted)
    }

    private suspend fun markUpgradeRequired(item: OutboxEntity): ConvertedOutbox? {
        db.withTransaction {
            ensureSession()
            db.outboxDao().recordAttempt(item.id, item.ownerId, Long.MAX_VALUE, "TERMINAL:CLIENT_UPGRADE_REQUIRED: ${item.command} 需要确认后转换")
        }
        return null
    }

    // Called inside the checkpoint transaction. Paging has already recorded
    // each seen id. With a full response we record only protected rows below.
    private suspend fun clearDeferredAfterCheckpoint(ownerId: String) {
        ensureSession()
        require(ownerId == authManager.ownerId)
        db.openHelper.writableDatabase.execSQL("""
            DELETE FROM remote_changes WHERE
              NOT EXISTS (SELECT 1 FROM sync_guards g WHERE g.entityType = remote_changes.entityType AND g.entityId = remote_changes.entityId)
              OR NOT EXISTS (SELECT 1 FROM bootstrap_rows b WHERE b.entityType = remote_changes.entityType AND b.entityId = remote_changes.entityId)
        """.trimIndent())
    }

    private suspend fun applyV2Snapshot(snapshot: V2SnapshotResult, ownerId: String) {
        val now = isoFormat.format(Date())
        db.withTransaction {
                ensureSession()
                val pending = pendingEntityIds(ownerId)
                val cursor = db.syncMetaDao().get(v2SyncCursorKey(ownerId))
                requireProtocol(snapshot.protocolVersion)
                validateCheckpoint(snapshot.cursor, cursor, 1, 0)
                require(snapshot.settings?.ownerId == ownerId && snapshot.archiveOperations.all {
                    it.ownerId == null || it.ownerId == ownerId
                }) { "快照账户不匹配" }

                // No second JSON copy of the entire account. Validate ownership
                // before deleting anything, serialize only the protected rows.
                val protectedRows = mutableListOf<ChangeItem>()
                fun checkRow(type: String, id: String, owner: String?, version: Long, ids: Set<String>, encode: () -> JsonElement) {
                    require(owner == null || owner == ownerId) { "快照账户不匹配" }
                    if (id in ids) protectedRows += ChangeItem(snapshot.cursor, type, id, version, "upsert", encode())
                }
                snapshot.folders.forEach { checkRow("folder", it.id, it.ownerId, it.version, pending.folders) { api.json.encodeToJsonElement(it) } }
                snapshot.tasks.forEach { checkRow("task", it.id, it.ownerId, it.version, pending.tasks) { api.json.encodeToJsonElement(it) } }
                snapshot.notes.forEach { checkRow("note", it.id, it.ownerId, it.version, pending.notes) { api.json.encodeToJsonElement(it) } }
                snapshot.taskSteps.forEach { checkRow("taskStep", it.id, it.ownerId, it.version, pending.taskSteps) { api.json.encodeToJsonElement(it) } }
                snapshot.timePoints.forEach { checkRow("timePoint", it.id, it.ownerId, it.version, pending.timePoints) { api.json.encodeToJsonElement(it) } }
                snapshot.placements.forEach { checkRow("placement", it.id, it.ownerId, it.version, pending.placements) { api.json.encodeToJsonElement(it) } }
                snapshot.workflows.forEach { checkRow("workflow", it.id, it.ownerId, it.version, pending.workflows) { api.json.encodeToJsonElement(it) } }
                snapshot.workflowStages.forEach { checkRow("workflowStage", it.id, it.ownerId, it.version, pending.workflowStages) { api.json.encodeToJsonElement(it) } }
                snapshot.workflowTaskMemberships.forEach { checkRow("workflowTaskMembership", it.id, it.ownerId, it.version, pending.memberships) { api.json.encodeToJsonElement(it) } }
                snapshot.settings?.takeIf { pending.settings }?.let {
                    protectedRows += ChangeItem(snapshot.cursor, "settings", ownerId, it.version, "upsert", api.json.encodeToJsonElement(it))
                }
                db.syncJournalDao().resetBootstrap()
                if (protectedRows.isNotEmpty()) {
                    db.syncJournalDao().seen(protectedRows.map { BootstrapRowEntity(it.entityType, it.entityId) })
                    applyV2Changes(protectedRows, ownerId)
                }
                clearDeferredAfterCheckpoint(ownerId)
                db.syncJournalDao().resetBootstrap()
                db.syncMetaDao().remove("bootstrap:$ownerId")
                db.syncMetaDao().remove("bootstrap:$ownerId:page")
                // Clear non-pending entities to avoid stale local ghosts, but protect local pending outbox
                db.folderDao().clearNonPending(ownerId)
                db.taskDao().clearNonPending(ownerId)
                db.taskStepDao().clearNonPending(ownerId)
                db.workflowDao().clearNonPendingWorkflows(ownerId)
                db.workflowDao().clearNonPendingStages(ownerId)
                db.workflowDao().clearNonPendingMemberships(ownerId)
                db.archiveOperationDao().clearArchiveOperations(ownerId)
                db.noteDao().clearNonPending(ownerId)
                db.timePointDao().clearNonPending(ownerId)
                db.placementDao().clearNonPending(ownerId)

                db.folderDao().upsertAll(snapshot.folders
                    .filter { (it.ownerId == null || it.ownerId == ownerId) && it.id !in pending.folders }
                    .map { folderEntity(it, ownerId, now) })
                val tasks = snapshot.tasks
                    .filter { (it.ownerId == null || it.ownerId == ownerId) && it.id !in pending.tasks }
                    .map { treeTaskEntity(it, ownerId, now) }
                db.taskDao().upsertTasks(tasks)
                db.noteDao().upsertNotes(snapshot.notes
                    .filter { (it.ownerId == null || it.ownerId == ownerId) && it.id !in pending.notes }
                    .map { noteEntity(it, ownerId, now) })
                db.taskStepDao().upsertAll(snapshot.taskSteps
                    .filter { (it.ownerId == null || it.ownerId == ownerId) && it.id !in pending.taskSteps }
                    .map { stepEntity(it, ownerId, now) })
                db.timePointDao().upsertTimePoints(snapshot.timePoints
                    .filter { (it.ownerId == null || it.ownerId == ownerId) && it.id !in pending.timePoints }
                    .map { timePointEntity(it, ownerId, now) })
                db.placementDao().upsertPlacements(snapshot.placements
                    .filter { (it.ownerId == null || it.ownerId == ownerId) && it.id !in pending.placements }
                    .map { placementEntity(it, ownerId, now) })
                db.workflowDao().upsertWorkflows(snapshot.workflows
                    .filter { (it.ownerId == null || it.ownerId == ownerId) && it.id !in pending.workflows }
                    .map { workflowEntity(it, ownerId, now) })
                db.workflowDao().upsertStages(snapshot.workflowStages
                    .filter { (it.ownerId == null || it.ownerId == ownerId) && it.id !in pending.workflowStages }
                    .map { stageEntity(it, ownerId, now) })
                db.workflowDao().upsertMemberships(snapshot.workflowTaskMemberships
                    .filter { (it.ownerId == null || it.ownerId == ownerId) && it.id !in pending.memberships }
                    .map { membershipEntity(it, ownerId, now) })
                db.archiveOperationDao().upsertAll(snapshot.archiveOperations.filter { it.ownerId == null || it.ownerId == ownerId }.map { archiveEntity(it, ownerId, now) })
                snapshot.settings?.takeIf { it.ownerId == ownerId && !pending.settings }?.let { settings ->
                    db.settingsDao().upsertSettings(
                        SettingsEntity(
                            ownerId = ownerId,
                            timezone = settings.timezone,
                            defaultCaptureTarget = settings.defaultCaptureTarget,
                            recentProjectId = null,
                            weekStartsOn = settings.weekStartsOn,
                            createdAt = settings.updatedAt ?: now,
                            updatedAt = settings.updatedAt ?: now,
                            version = settings.version,
                        )
                    )
                }
                db.syncMetaDao().set(SyncMetaEntity("protocol:$ownerId", "2"))
                db.syncMetaDao().set(SyncMetaEntity(v2SyncCursorKey(ownerId), snapshot.cursor))
                db.syncMetaDao().set(SyncMetaEntity("reconciled:$ownerId", UUID.randomUUID().toString()))
                ensureSession()
        }
    }

    private suspend fun applyV2Changes(changes: List<ChangeItem>, ownerId: String) {
        val startedAt = System.nanoTime()
        val now = isoFormat.format(Date())
        db.withTransaction {
                ensureSession()
                val pending = pendingEntityIds(ownerId)
                val deferred = db.syncJournalDao().deferred().associateBy { it.entityType to it.entityId }.toMutableMap()
                if (changes.any { it.operation == "delete" }) {
                    // A partial read begun before a deletion may include a row
                    // that never existed locally, so no tombstone can guard it.
                    db.syncMetaDao().set(SyncMetaEntity("reconciled:$ownerId", UUID.randomUUID().toString()))
                }
                for (change in changes) {
                    val snapshot = change.snapshot
                    (snapshot as? JsonObject)?.let { obj ->
                        val returnedOwner = obj["ownerId"]?.jsonPrimitive?.contentOrNull
                        require(returnedOwner == null || returnedOwner == ownerId) { "响应账户不匹配" }
                        val returnedId = obj["id"]?.jsonPrimitive?.contentOrNull
                        require(returnedId == null || returnedId == change.entityId) { "响应实体 ID 不匹配" }
                    }
                    require(change.operation == "delete" || snapshot is JsonObject) { "缺少变更内容" }
                    val isPending = when (change.entityType) {
                        "folder" -> change.entityId in pending.folders
                        "task" -> change.entityId in pending.tasks
                        "note" -> change.entityId in pending.notes
                        "taskStep" -> change.entityId in pending.taskSteps
                        "timePoint" -> change.entityId in pending.timePoints
                        "placement" -> change.entityId in pending.placements
                        "workflow" -> change.entityId in pending.workflows
                        "workflowStage" -> change.entityId in pending.workflowStages
                        "workflowTaskMembership" -> change.entityId in pending.memberships
                        "settings" -> pending.settings
                        else -> false
                    }
                    // A remote pull must never overwrite an optimistic local
                    // row whose outbox mutation has not reached a terminal
                    // server result yet. The next pull will reconcile it after
                    // the mutation is applied or explicitly blocked.
                    if (isPending) {
                        val existing = deferred[change.entityType to change.entityId]
                        if (existing == null || existing.version < change.entityVersion ||
                            (existing.version == change.entityVersion && change.operation == "delete")) {
                            val shadow = RemoteChangeEntity(change.entityType, change.entityId,
                                change.entityVersion, api.json.encodeToString(change))
                            db.syncJournalDao().defer(shadow)
                            deferred[change.entityType to change.entityId] = shadow
                        }
                        continue
                    }
                    if (snapshot == null || change.operation == "delete") {
                        when (change.entityType) {
                            "folder" -> db.folderDao().getById(change.entityId, ownerId)?.let {
                                if (it.version <= change.entityVersion) {
                                    db.folderDao().upsert(it.copy(deletedAt = now, version = change.entityVersion.toLong(), pendingSync = false))
                                }
                            }
                            "task" -> db.taskDao().getTaskByIdIncludingDeleted(change.entityId, ownerId)?.let {
                                if (it.version <= change.entityVersion) {
                                    db.taskDao().upsertTask(it.copy(deletedAt = now, version = change.entityVersion.toLong(), pendingSync = false))
                                }
                            }
                            "note" -> db.noteDao().getById(change.entityId, ownerId)?.let {
                                if (it.version <= change.entityVersion) {
                                    db.noteDao().upsertNote(it.copy(deletedAt = now, version = change.entityVersion.toLong(), pendingSync = false))
                                }
                            }
                            "taskStep" -> db.taskStepDao().getById(change.entityId, ownerId)?.let {
                                if (it.version <= change.entityVersion) {
                                    db.taskStepDao().upsert(it.copy(deletedAt = now, version = change.entityVersion.toLong(), pendingSync = false))
                                }
                            }
                            "timePoint" -> db.timePointDao().getTimePointByIdIncludingDeleted(change.entityId, ownerId)?.let {
                                if (it.version <= change.entityVersion) {
                                    db.timePointDao().upsertTimePoint(it.copy(deletedAt = now, version = change.entityVersion.toLong(), pendingSync = false))
                                }
                            }
                            "placement" -> db.placementDao().getById(change.entityId, ownerId)?.let {
                                if (it.version <= change.entityVersion) {
                                    db.placementDao().upsertPlacement(it.copy(deletedAt = now, version = change.entityVersion.toLong(), pendingSync = false))
                                }
                            }
                            // Tombstone the existing row instead of fabricating an
                            // empty "deleted" stub, which used to show up in the
                            // workflow list as a nameless entry.
                            "workflow" -> db.workflowDao().getWorkflowById(change.entityId, ownerId)?.let {
                                if (it.version <= change.entityVersion) {
                                    db.workflowDao().upsertWorkflow(it.copy(deletedAt = now, version = change.entityVersion.toLong(), pendingSync = false))
                                }
                            }
                            "workflowStage" -> db.workflowDao().getStageById(change.entityId, ownerId)?.let {
                                if (it.version <= change.entityVersion) {
                                    db.workflowDao().upsertStages(listOf(it.copy(deletedAt = now, version = change.entityVersion.toLong(), pendingSync = false)))
                                }
                            }
                            "workflowTaskMembership" -> db.workflowDao().getMembershipById(change.entityId, ownerId)?.let {
                                if (it.version <= change.entityVersion) {
                                    db.workflowDao().upsertMemberships(listOf(it.copy(deletedAt = now, version = change.entityVersion.toLong(), pendingSync = false)))
                                }
                            }
                            "archiveOperation" -> db.archiveOperationDao().getById(change.entityId, ownerId)?.let {
                                db.archiveOperationDao().upsertAll(listOf(it.copy(restoredAt = now)))
                            }
                        }
                        continue
                    }
                    when (change.entityType) {
                        "folder" -> {
                            val folder = folderEntity(api.json.decodeFromJsonElement(snapshot), ownerId, now)
                            val local = db.folderDao().getById(folder.id, ownerId)
                            if (local == null || (local.deletedAt == null && local.version <= folder.version && local != folder)) db.folderDao().upsert(folder)
                        }
                        "task" -> {
                            val task = treeTaskEntity(api.json.decodeFromJsonElement(snapshot), ownerId, now)
                            val local = db.taskDao().getTaskByIdIncludingDeleted(task.id, ownerId)
                            if (local == null || (local.deletedAt == null && local.version <= task.version && local != task)) db.taskDao().upsertTask(task)
                        }
                        "note" -> {
                            val note = noteEntity(api.json.decodeFromJsonElement(snapshot), ownerId, now)
                            val local = db.noteDao().getById(note.id, ownerId)
                            if (local == null || (local.deletedAt == null && local.version <= note.version && local != note)) db.noteDao().upsertNote(note)
                        }
                        "taskStep" -> {
                            val step = stepEntity(api.json.decodeFromJsonElement(snapshot), ownerId, now)
                            val local = db.taskStepDao().getById(step.id, ownerId)
                            if (local == null || (local.deletedAt == null && local.version <= step.version && local != step)) db.taskStepDao().upsert(step)
                        }
                        "timePoint" -> {
                            val timePoint = timePointEntity(api.json.decodeFromJsonElement(snapshot), ownerId, now)
                            val local = db.timePointDao().getTimePointByIdIncludingDeleted(timePoint.id, ownerId)
                            if (local == null || (local.deletedAt == null && local.version <= timePoint.version && local != timePoint)) db.timePointDao().upsertTimePoint(timePoint)
                        }
                        "placement" -> {
                            val placement = placementEntity(api.json.decodeFromJsonElement(snapshot), ownerId, now)
                            val local = db.placementDao().getById(placement.id, ownerId)
                            if (local == null || (local.deletedAt == null && local.version <= placement.version && local != placement)) db.placementDao().upsertPlacement(placement)
                        }
                        "workflow" -> {
                            val workflow = workflowEntity(api.json.decodeFromJsonElement(snapshot), ownerId, now)
                            val local = db.workflowDao().getWorkflowById(workflow.id, ownerId)
                            if (local == null || (local.deletedAt == null && local.version <= workflow.version && local != workflow)) db.workflowDao().upsertWorkflow(workflow)
                        }
                        "workflowStage" -> {
                            val stage = stageEntity(api.json.decodeFromJsonElement(snapshot), ownerId, now)
                            val local = db.workflowDao().getStageById(stage.id, ownerId)
                            if (local == null || (local.deletedAt == null && local.version <= stage.version && local != stage)) db.workflowDao().upsertStages(listOf(stage))
                        }
                        "workflowTaskMembership" -> {
                            val membership = membershipEntity(api.json.decodeFromJsonElement(snapshot), ownerId, now)
                            val local = db.workflowDao().getMembershipById(membership.id, ownerId)
                            if (local == null || (local.deletedAt == null && local.version <= membership.version && local != membership)) db.workflowDao().upsertMemberships(listOf(membership))
                        }
                        "settings" -> {
                            val settings = api.json.decodeFromJsonElement<V2SettingsDto>(snapshot)
                            if (settings.ownerId == ownerId) {
                                val local = db.settingsDao().getSettings(ownerId)
                                if (local == null || local.version <= settings.version) {
                                    db.settingsDao().upsertSettings(
                                        SettingsEntity(
                                            ownerId = ownerId,
                                            timezone = settings.timezone,
                                            defaultCaptureTarget = settings.defaultCaptureTarget,
                                            recentProjectId = null,
                                            weekStartsOn = settings.weekStartsOn,
                                            createdAt = settings.updatedAt ?: now,
                                            updatedAt = settings.updatedAt ?: now,
                                            version = settings.version,
                                        ),
                                    )
                                }
                            }
                        }
                        "archiveOperation" -> db.archiveOperationDao().upsertAll(listOf(archiveEntity(api.json.decodeFromJsonElement(snapshot), ownerId, now)))
                    }
                }
                ensureSession()
        }
        android.util.Log.d("TaskDockSync", "stage=apply rows=${changes.size} durationMs=${(System.nanoTime() - startedAt) / 1_000_000}")
    }

    private suspend fun replayDeferred(ownerId: String) {
        db.withTransaction {
            ensureSession()
            val waiting = db.syncJournalDao().deferred()
            if (waiting.isEmpty()) return@withTransaction
            val ready = mutableListOf<ChangeItem>()
            for (item in waiting) {
                if (db.syncJournalDao().guardCount(item.entityType, item.entityId) != 0) continue
                if (item.entityType == "settings" && db.outboxDao().getPendingItems(ownerId).any {
                    it.command == "settings.update" && it.lastError?.startsWith(RECONCILED) != true }) continue
                ready += api.json.decodeFromString<ChangeItem>(item.json)
                db.syncJournalDao().removeDeferred(item.entityType, item.entityId)
            }
            if (ready.isNotEmpty()) applyV2Changes(ready, ownerId)
        }
    }

    private fun validateAcknowledgement(item: OutboxEntity, result: JsonElement?) {
        // Some v2 operations acknowledge without returning an entity. If an
        // entity is present it must describe the mutation we actually sent.
        val obj = result as? JsonObject ?: return
        fun checkReference(row: JsonObject?, key: String, expected: String) {
            val id = (row?.get(key) as? JsonPrimitive)?.contentOrNull ?: return
            require(id == expected) { "中枢确认了其他记录，已保留离线队列" }
        }
        checkReference(obj, "ownerId", item.ownerId)
        when (item.command) {
            "task.create" -> {
                checkReference(obj["task"] as? JsonObject, "id", item.entityId)
                checkReference(obj["note"] as? JsonObject, "taskId", item.entityId)
                checkReference(obj["placement"] as? JsonObject, "taskId", item.entityId)
            }
            "task.update", "task.delete", "task.archive", "task.restore" -> checkReference(obj, "id", item.entityId)
            "note.update" -> checkReference(obj, "taskId", item.entityId)
        }
    }

    private suspend fun reconcileReturnedIds(ownerId: String, item: OutboxEntity, result: JsonElement?) {
        val obj = result as? JsonObject ?: return
        val capture = item.command == "task.create"
        if (!capture && item.command !in setOf("placement.create", "placement.copy", "placement.move", "timePoint.date.create")) return
        val payload = api.json.parseToJsonElement(item.payloadJson).jsonObject
        val entity = when {
            capture -> obj["point"] as? JsonObject ?: return
            item.command.startsWith("placement.") -> obj["placement"] as? JsonObject ?: obj
            else -> obj
        }
        val target = entity["id"]?.jsonPrimitive?.contentOrNull ?: return
        val source = when {
            capture -> payload["datePointId"]?.jsonPrimitive?.contentOrNull ?: return
            item.command in setOf("placement.copy", "placement.move") -> payload["targetPlacementId"]?.jsonPrimitive?.contentOrNull ?: return
            item.command in setOf("timePoint.date.create", "placement.create") -> item.entityId
            else -> return
        }
        if (target == source) return
        val type = if (capture) "timePoint" else item.command.substringBefore('.')
        fun remap(value: JsonElement, reference: Boolean = false): JsonElement = when (value) {
            is JsonObject -> JsonObject(value.mapValues { (key, child) -> remap(child, key in setOf("id", "entityId", "timePointId", "targetPlacementId", "ids")) })
            is JsonArray -> JsonArray(value.map { remap(it, reference) })
            is JsonPrimitive -> if (reference && value.isString && value.content == source) JsonPrimitive(target) else value
            else -> value
        }
        require((entity["ownerId"] as? JsonPrimitive)?.contentOrNull.let { it == null || it == ownerId }) {
            "中枢返回的安排不属于当前账户"
        }
        if (type == "timePoint") {
            val returned = api.json.decodeFromJsonElement<TimePointDto>(entity)
            require(returned.type == TimePointType.DATE && returned.localDate == payload["localDate"]?.jsonPrimitive?.content) {
                "中枢返回的日期与本地安排不符"
            }
            // Every capture in a date batch may acknowledge the same alias.
            // The first one remaps all placements, the remaining ones are no-ops.
            if (capture && db.timePointDao().getTimePointByIdIncludingDeleted(source, ownerId) == null) return
            db.placementDao().remapDate(ownerId, source, target)
            if (db.timePointDao().getTimePointByIdIncludingDeleted(target, ownerId) == null) {
                db.timePointDao().upsertTimePoint(timePointEntity(returned, ownerId, isoFormat.format(Date())))
            }
            db.openHelper.writableDatabase.execSQL("DELETE FROM time_points WHERE id = ? AND ownerId = ?", arrayOf(source, ownerId))
        } else {
            db.placementDao().upsertPlacement(placementEntity(api.json.decodeFromJsonElement(entity), ownerId, isoFormat.format(Date())))
            db.openHelper.writableDatabase.execSQL("DELETE FROM placements WHERE id = ? AND ownerId = ?", arrayOf(source, ownerId))
        }
        db.outboxDao().getPendingItems(ownerId).filter { it.id != item.id }.forEach { pending ->
            // Preserve task.create's datePointId as sent: a lost response must
            // replay exactly the same mutation. localDate is authoritative.
            val updated = remap(api.json.parseToJsonElement(pending.payloadJson)).toString()
            if (updated != pending.payloadJson || pending.entityId == source) {
                db.outboxDao().remap(pending.id, updated, if (pending.entityId == source) target else pending.entityId)
            }
        }
        db.openHelper.writableDatabase.execSQL("INSERT OR IGNORE INTO sync_guards (mutationId, entityType, entityId) SELECT mutationId, entityType, ? FROM sync_guards WHERE entityId = ? AND entityType = ?", arrayOf(target, source, type))
        db.openHelper.writableDatabase.execSQL("DELETE FROM sync_guards WHERE entityId = ? AND entityType = ?", arrayOf(source, type))
        val table = MutationGuards.tables.getValue(type)
        db.openHelper.writableDatabase.execSQL("UPDATE $table SET pendingSync = 1 WHERE id = ? AND ownerId = ?", arrayOf(target, ownerId))
    }

    private suspend fun repairProtection(ownerId: String) = db.withTransaction {
        ensureSession()
        val items = db.outboxDao().getPendingItems(ownerId)
        val tracker = MutationGuards(db, api.json)
        val tracked = db.syncJournalDao().guards().map { it.mutationId }.toSet()
        val (retired, active) = items.partition { it.isRetiredFolderStatus() }
        active.filter { it.mutationId !in tracked && it.lastError?.startsWith(RECONCILED) != true }
            .forEach { tracker.track(it) }
        if (retired.isNotEmpty()) {
            // Undo only the old UI's unconfirmed version increments, newest first.
            // A real rename, move or delete retains its own guard and version.
            val ids = retired.map { it.mutationId }.toSet()
            val protectedFolders = db.syncJournalDao().guards().filter {
                it.entityType == "folder" && it.mutationId !in ids
            }.map { it.entityId }.toSet()
            for (item in retired.asReversed()) {
                val base = item.baseVersion ?: continue
                if (item.entityId !in protectedFolders && base > 0) {
                    db.openHelper.writableDatabase.execSQL(
                        "UPDATE folders SET version = ? WHERE ownerId = ? AND id = ? AND pendingSync = 1 AND deletedAt IS NULL AND version = ?",
                        arrayOf(base, ownerId, item.entityId, base + 1),
                    )
                }
            }
            retired.filter { it.mutationId in tracked }.forEach { tracker.release(it) }
        }
        for ((type, table) in MutationGuards.tables) {
            db.openHelper.writableDatabase.execSQL("UPDATE $table SET pendingSync = 0 WHERE ownerId = ? AND pendingSync = 1 AND NOT EXISTS (SELECT 1 FROM sync_guards WHERE entityType = ? AND entityId = $table.id)", arrayOf(ownerId, type))
        }
    }

    private suspend fun applyReturnedResult(ownerId: String, command: String, result: JsonElement?) {
        if (result == null) return
        val returned = mutableListOf<ChangeItem>()
        fun collect(type: String, value: JsonElement) {
            if (value is JsonArray) { value.forEach { collect(type, it) }; return }
            val obj = value as? JsonObject ?: return
            val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return
            val version = obj["version"]?.jsonPrimitive?.longOrNull ?: return
            if (type !in MutationGuards.tables && type != "settings") return
            returned += ChangeItem("0", type, id, version, if (obj["deletedAt"] is JsonPrimitive && obj["deletedAt"] != JsonNull) "delete" else "upsert", obj)
        }
        var primary = command.substringBefore('.')
        if (primary == "workflowTask") primary = "workflowTaskMembership"
        if (primary == "tree") primary = "task"
        collect(primary, result)
        (result as? JsonObject)?.let { obj ->
            for ((key, type) in mapOf("task" to "task", "folder" to "folder", "note" to "note", "steps" to "taskStep", "point" to "timePoint", "placement" to "placement", "workflow" to "workflow", "stage" to "workflowStage")) {
                obj[key]?.let { collect(type, it) }
            }
        }
        applyV2Changes(returned, ownerId)
        includeDirectoryChanges(returned)
    }

    private fun folderEntity(dto: FolderDto, ownerId: String, now: String) = FolderEntity(
        dto.id,
        dto.ownerId ?: ownerId,
        dto.parentFolderId,
        dto.title,
        dto.rank,
        dto.version,
        dto.archivedAt,
        dto.archivedByOperationId,
        dto.createdAt ?: now,
        dto.updatedAt ?: now,
        null,
        false,
    )
    private fun treeTaskEntity(dto: TreeTaskDto, ownerId: String, now: String) = TaskEntity(dto.id, dto.ownerId ?: ownerId, null, dto.referenceId, dto.title, dto.status, TaskCategory.MISC, TaskPriority.NONE, dto.rank, dto.version, dto.archivedAt, dto.createdAt ?: now, dto.updatedAt ?: now, dto.parentFolderId, dto.completedAt, dto.archivedByOperationId, dto.deletedAt, false)
    private fun noteEntity(dto: NoteDto, ownerId: String, now: String) = NoteEntity(dto.id, dto.ownerId ?: ownerId, dto.taskId, dto.contentMarkdown, dto.version, dto.createdAt ?: now, dto.updatedAt ?: now, dto.deletedAt, false)
    private fun stepEntity(dto: TaskStepDto, ownerId: String, now: String) = TaskStepEntity(dto.id, dto.ownerId ?: ownerId, dto.taskId, dto.title, dto.noteMarkdown, dto.status, dto.rank, dto.completedAt, dto.version, dto.createdAt ?: now, dto.updatedAt ?: now, dto.deletedAt, false)
    private fun timePointEntity(dto: TimePointDto, ownerId: String, now: String) = TimePointEntity(dto.id, dto.ownerId ?: ownerId, dto.type, dto.localDate, dto.title, dto.rank, dto.version, dto.reachedAt, dto.archivedAt, dto.createdAt ?: now, dto.updatedAt ?: now, dto.deletedAt, false)
    private fun placementEntity(dto: PlacementDto, ownerId: String, now: String) = PlacementEntity(dto.id, dto.ownerId ?: ownerId, dto.taskId, dto.timePointId, dto.rank, dto.version, dto.createdAt ?: now, dto.updatedAt ?: now, dto.deletedAt, false)
    private fun workflowEntity(dto: WorkflowDto, ownerId: String, now: String) = WorkflowEntity(dto.id, dto.ownerId ?: ownerId, dto.name, dto.rank, dto.version, dto.archivedAt, dto.createdAt ?: now, dto.updatedAt ?: now, dto.deletedAt, false)
    private fun stageEntity(dto: WorkflowStageDto, ownerId: String, now: String) = WorkflowStageEntity(dto.id, dto.ownerId ?: ownerId, dto.workflowId, dto.name, dto.rank, dto.version, dto.createdAt ?: now, dto.updatedAt ?: now, dto.deletedAt, false)
    private fun membershipEntity(dto: WorkflowTaskMembershipDto, ownerId: String, now: String) = WorkflowTaskMembershipEntity(dto.id, dto.ownerId ?: ownerId, dto.workflowId, dto.stageId, dto.taskId, dto.rank, dto.version, dto.createdAt ?: now, dto.updatedAt ?: now, dto.deletedAt, false)
    private fun archiveEntity(dto: ArchiveOperationDto, ownerId: String, now: String) = ArchiveOperationEntity(dto.id, dto.ownerId ?: ownerId, dto.rootFolderId, dto.rootBaseVersion, dto.folderCount, dto.taskCount, dto.createdAt ?: now, dto.restoredAt)

    private suspend fun applySnapshot(snap: SnapshotResult, ownerId: String) {
        val now = isoFormat.format(Date())
        db.projectDao().upsertProjects(snap.projects.filter { it.ownerId == null || it.ownerId == ownerId }.map { p ->
            ProjectEntity(
                id = p.id,
                ownerId = p.ownerId ?: ownerId,
                name = p.name,
                slug = p.slug ?: p.taskPrefix ?: p.name.lowercase(),
                description = p.description,
                rank = p.rank,
                version = p.version,
                archivedAt = p.archivedAt,
                createdAt = p.createdAt ?: now,
                updatedAt = p.updatedAt ?: now
            )
        })
        db.taskDao().upsertTasks(snap.tasks.filter { it.ownerId == null || it.ownerId == ownerId }.map { t ->
            TaskEntity(
                id = t.id,
                ownerId = t.ownerId ?: ownerId,
                projectId = t.projectId,
                referenceId = t.referenceId,
                title = t.title,
                status = t.status,
                category = t.category,
                priority = t.priority,
                rank = t.rank,
                version = t.version,
                archivedAt = t.archivedAt,
                createdAt = t.createdAt ?: now,
                updatedAt = t.updatedAt ?: now
            )
        })
        db.noteDao().upsertNotes(snap.notes.filter { it.ownerId == null || it.ownerId == ownerId }.map { n ->
            NoteEntity(
                id = n.id,
                ownerId = n.ownerId ?: ownerId,
                taskId = n.taskId,
                contentMarkdown = n.contentMarkdown,
                version = n.version,
                createdAt = n.createdAt ?: now,
                updatedAt = n.updatedAt ?: now
            )
        })
        db.timePointDao().upsertTimePoints(snap.timePoints.filter { it.ownerId == null || it.ownerId == ownerId }.map { tp ->
            TimePointEntity(
                id = tp.id,
                ownerId = tp.ownerId ?: ownerId,
                type = tp.type,
                localDate = tp.localDate,
                title = tp.title,
                rank = tp.rank,
                version = tp.version,
                reachedAt = tp.reachedAt,
                archivedAt = tp.archivedAt,
                createdAt = tp.createdAt ?: now,
                updatedAt = tp.updatedAt ?: now
            )
        })
        db.placementDao().upsertPlacements(snap.placements.filter { it.ownerId == null || it.ownerId == ownerId }.map { pl ->
            PlacementEntity(
                id = pl.id,
                ownerId = pl.ownerId ?: ownerId,
                taskId = pl.taskId,
                timePointId = pl.timePointId,
                rank = pl.rank,
                version = pl.version,
                createdAt = pl.createdAt ?: now,
                updatedAt = pl.updatedAt ?: now
            )
        })
        snap.settings?.takeIf { it.ownerId == ownerId }?.let { s ->
            db.settingsDao().upsertSettings(
                SettingsEntity(
                    ownerId = s.ownerId,
                    timezone = s.timezone,
                    defaultCaptureTarget = s.defaultCaptureTarget,
                    recentProjectId = s.recentProjectId,
                    createdAt = s.createdAt ?: now,
                    updatedAt = s.updatedAt ?: now
                )
            )
        }
    }

    private suspend fun applyChanges(changes: List<ChangeItem>, ownerId: String) {
        val now = isoFormat.format(Date())
        for (c in changes) {
            when (c.entityType) {
                "task" -> {
                    if (c.operation == "delete") db.taskDao().deleteTask(c.entityId, ownerId)
                    else c.snapshot?.let {
                        val task = api.json.decodeFromJsonElement<TaskDto>(it)
                        if (task.ownerId != null && task.ownerId != ownerId) return@let
                        db.taskDao().upsertTask(
                            TaskEntity(
                                id = task.id,
                                ownerId = task.ownerId ?: ownerId,
                                projectId = task.projectId,
                                referenceId = task.referenceId,
                                title = task.title,
                                status = task.status,
                                category = task.category,
                                priority = task.priority,
                                rank = task.rank,
                                version = task.version,
                                archivedAt = task.archivedAt,
                                createdAt = task.createdAt ?: now,
                                updatedAt = task.updatedAt ?: now
                            )
                        )
                    }
                }
                "placement" -> {
                    c.snapshot?.let {
                        val pl = api.json.decodeFromJsonElement<PlacementDto>(it)
                        if (pl.ownerId != null && pl.ownerId != ownerId) return@let
                        db.placementDao().upsertPlacement(
                            PlacementEntity(
                                id = pl.id,
                                ownerId = pl.ownerId ?: ownerId,
                                taskId = pl.taskId,
                                timePointId = pl.timePointId,
                                rank = pl.rank,
                                version = pl.version,
                                createdAt = pl.createdAt ?: now,
                                updatedAt = pl.updatedAt ?: now,
                                deletedAt = pl.deletedAt
                            )
                        )
                    } ?: run {
                        if (c.operation == "delete") {
                            db.placementDao().deletePlacement(c.entityId, ownerId)
                        }
                    }
                }
                "settings" -> {
                    c.snapshot?.let {
                        val settings = api.json.decodeFromJsonElement<V2SettingsDto>(it)
                        if (settings.ownerId != ownerId) return@let
                        db.settingsDao().upsertSettings(
                            SettingsEntity(
                                ownerId = settings.ownerId,
                                timezone = settings.timezone,
                                defaultCaptureTarget = settings.defaultCaptureTarget,
                                recentProjectId = null,
                                weekStartsOn = settings.weekStartsOn,
                                createdAt = settings.updatedAt ?: now,
                                updatedAt = settings.updatedAt ?: now,
                                version = settings.version,
                            )
                        )
                    }
                }
                "note" -> {
                    c.snapshot?.let {
                        val n = api.json.decodeFromJsonElement<NoteDto>(it)
                        if (n.ownerId != null && n.ownerId != ownerId) return@let
                        db.noteDao().upsertNote(
                            NoteEntity(
                                id = n.id,
                                ownerId = n.ownerId ?: ownerId,
                                taskId = n.taskId,
                                contentMarkdown = n.contentMarkdown,
                                version = n.version,
                                createdAt = n.createdAt ?: now,
                                updatedAt = n.updatedAt ?: now,
                                deletedAt = n.deletedAt
                            )
                        )
                    } ?: run {
                        if (c.operation == "delete") {
                            db.noteDao().deleteNoteByTaskId(c.entityId, ownerId)
                        }
                    }
                }
                "project" -> {
                    if (c.operation == "delete") db.projectDao().deleteProject(c.entityId, ownerId)
                    else c.snapshot?.let {
                        val p = api.json.decodeFromJsonElement<ProjectDto>(it)
                        if (p.ownerId != null && p.ownerId != ownerId) return@let
                        db.projectDao().upsertProject(
                            ProjectEntity(
                                id = p.id,
                                ownerId = p.ownerId ?: ownerId,
                                name = p.name,
                                slug = p.slug ?: p.taskPrefix ?: p.name.lowercase(),
                                description = p.description,
                                rank = p.rank,
                                version = p.version,
                                archivedAt = p.archivedAt,
                                createdAt = p.createdAt ?: now,
                                updatedAt = p.updatedAt ?: now
                            )
                        )
                    }
                }
            }
        }
    }

    suspend fun recordLocalMutation(
        command: String,
        entityId: String,
        baseVersion: Long?,
        payload: Map<String, Any?>,
        ownerId: String = authManager.ownerId
            ?: throw IllegalStateException("登录状态已失效，请重新登录"),
        additionalEntityKeys: Set<Pair<String, String>> = emptySet(),
    ) {
        require(authManager.ownerId == ownerId && boundSession == authManager.sessionKey) { "当前账户或中枢已变化" }
        if (command in setOf("task.create", "task.update", "taskStep.create", "taskStep.update")) {
            (payload["title"] as? String)?.let { require(it.trim().length in 1..500) { "标题需要 1 到 500 字" } }
        }
        val jsonPayload = api.json.encodeToString(payload.mapValues { (_, value) -> jsonElement(value) })
        val item = OutboxEntity(
            mutationId = UUID.randomUUID().toString(),
            clientId = authManager.clientId,
            ownerId = ownerId,
            command = command,
            entityId = entityId,
            baseVersion = baseVersion,
            occurredAt = isoFormat.format(Date()),
            payloadJson = jsonPayload
        )
        if (command == "note.update") {
            val converted = requireNotNull(convertV1Outbox(item, null))
            require(encodedPushSize(listOf(converted)) <= MAX_PUSH_BYTES) { "备注超过单次提交上限，已保留编辑，请缩短后保存" }
        }
        db.outboxDao().insert(item)
        MutationGuards(db, api.json).track(item, additionalEntityKeys)
        // Retain locally accepted rows even if an older in-flight first page
        // returns after their ACK. Membership is not permission to drop edits.
        if (command.substringBefore('.') in setOf("task", "tree", "folder")) {
            val task = db.taskDao().getTaskById(entityId, ownerId)
            val folder = if (task == null) db.folderDao().getById(entityId, ownerId) else null
            val parent = task?.parentFolderId ?: folder?.parentFolderId
            val key = "directory:${parent ?: "root"}"
            _directoryPages.update { pages ->
                val state = pages[key]
                if (state == null) pages else pages + (key to state.copy(
                    taskIds = state.taskIds + listOfNotNull(task?.id),
                    folderIds = state.folderIds + listOfNotNull(folder?.id),
                    retainedTaskIds = state.retainedTaskIds + listOfNotNull(task?.id),
                    retainedFolderIds = state.retainedFolderIds + listOfNotNull(folder?.id),
                ))
            }
        }
        // The outbox observer picks this up after the surrounding transaction
        // commits, so callers may record mutations from inside `withTransaction`.
    }

    private fun jsonElement(value: Any?): JsonElement = when (value) {
        null -> JsonNull
        is JsonElement -> value
        is Map<*, *> -> buildJsonObject {
            value.forEach { (key, nested) -> if (key is String) put(key, jsonElement(nested)) }
        }
        is Iterable<*> -> buildJsonArray { value.forEach { add(jsonElement(it)) } }
        is String -> JsonPrimitive(value)
        is Number -> JsonPrimitive(value)
        is Boolean -> JsonPrimitive(value)
        else -> JsonPrimitive(value.toString())
    }
}
