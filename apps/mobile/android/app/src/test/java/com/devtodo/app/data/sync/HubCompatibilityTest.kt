package com.devtodo.app.data.sync

import com.devtodo.app.data.model.ChangeItem
import com.devtodo.app.data.model.SyncCapabilities
import com.devtodo.app.data.remote.ApiClientException
import com.devtodo.app.data.remote.ApiFailureCategory
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class HubCompatibilityTest {
    private val v2 = SyncCapabilities(2, serverVersion = "9.0.0", minClientVersion = "2.1.0", hubId = "hub")

    @Test fun differentBuildAndMissingOptimizationsAreCompatible() {
        v2.copy(directoryPaging = false, preview = false).validate("2.1.0", "hub")
        SyncCapabilities(2).validate(null, null)
        v2.validate("2.1.1-rc.1", "hub")
    }

    @Test fun blockedHubOrClientCannotAuthorizeUpload() {
        assertThrows(SyncBlocked::class.java) { v2.validate("2.1.0-rc.9", "hub") }
        assertThrows(SyncBlocked::class.java) { v2.validate("2.1.0", "old-hub") }
        assertThrows(SyncBlocked::class.java) { v2.copy(protocolVersion = 3).validate("2.1.0", "hub") }
        assertThrows(SyncBlocked::class.java) { v2.copy(supportedSyncProtocols = listOf(1)).validate("2.1.0", "hub") }
        assertThrows(SyncBlocked::class.java) { v2.copy(minClientVersion = "?").validate("2.1.0", "hub") }
    }

    @Test fun monotonicitySurvivesProcessRestartAndBigCursors() {
        validateCheckpoint("18446744073709551610", "9223372036854775807", 2, 2)
        assertThrows(SyncBlocked::class.java) { validateCheckpoint("1", "7", 2, 1) }
        assertThrows(IllegalArgumentException::class.java) { validateCheckpoint("7", "7", 2, 3) }
        assertThrows(IllegalArgumentException::class.java) { validateCheckpoint("7", null, 0, 0) }
    }

    @Test fun unrecognizedChangesCannotAdvanceTheCursor() {
        val row = ChangeItem("8", "task", "row", 3, "delete")
        validateFeed(listOf(row))
        assertThrows(SyncBlocked::class.java) { validateFeed(listOf(row.copy(entityType = "unknown"))) }
        assertThrows(SyncBlocked::class.java) { validateFeed(listOf(row.copy(operation = "upsert"))) }
        assertThrows(SyncBlocked::class.java) {
            validateFeed(listOf(row.copy(operation = "upsert", snapshot = Json.parseToJsonElement("""{"version":1}"""))))
        }
    }

    @Test fun networkMessagesDoNotEchoServerBodies() {
        fun message(code: Int) = syncFailureMessage(ApiClientException(code, null, ApiFailureCategory.REQUEST_REJECTED, "private"))
        assertTrue(message(403).contains("权限"))
        assertTrue(message(404).contains("代理"))
        assertTrue(message(401).contains("登录"))
        assertFalse(message(500).contains("private"))
        assertFalse(message(403).contains("不兼容"))
    }
}
