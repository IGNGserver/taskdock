package com.devtodo.app.data.sync

import com.devtodo.app.data.model.SyncCapabilities
import com.devtodo.app.data.model.ChangeItem
import com.devtodo.app.data.remote.ApiClientException
import com.devtodo.app.data.remote.ApiFailureCategory
import com.devtodo.app.data.update.SemanticVersion
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

internal class SyncBlocked(message: String) : IllegalStateException(message)

internal fun requireProtocol(version: Int?) {
    if (version != null && version != 2) throw SyncBlocked(
        if (version > 2) "请更新 TaskDock 客户端，当前仅支持同步协议 2"
        else "请升级中枢至支持同步协议 2 的版本",
    )
}

internal fun SyncCapabilities.validate(client: String?, expectedHub: String?) {
    if (hubId != null && expectedHub != hubId) throw SyncBlocked("中枢身份已变化，请核对地址并重新登录。原数据已隔离")
    requireProtocol(protocolVersion)
    if (supportedSyncProtocols?.contains(2) == false) throw SyncBlocked("双方没有共同的同步协议，请核对中枢和客户端版本")
    if (minClientVersion != null) {
        val minimum = SemanticVersion.parse(minClientVersion) ?: throw SyncBlocked("中枢返回的最低版本无效，请检查部署")
        val installed = SemanticVersion.parse(client) ?: throw SyncBlocked("无法识别本机版本，请检查安装包")
        if (installed < minimum) throw SyncBlocked("请更新 TaskDock 客户端至 $minimum 或更高版本")
    }
}

internal fun validateCheckpoint(cursor: String, local: String?, pages: Int, next: Int) {
    require(cursor.matches(Regex("[0-9]+")) && pages > 0 && next in 0..pages) { "无效的快照进度" }
    if (local != null && cursor.toBigInteger() < local.toBigInteger())
        throw SyncBlocked("中枢快照早于本地进度，已暂停同步。请核对中枢及备份")
}

internal fun validateFeed(changes: List<ChangeItem>) {
    for (change in changes) {
        if ((change.entityType !in MutationGuards.tables && change.entityType !in setOf("settings", "archiveOperation")) ||
            change.entityId.isBlank() || change.entityType == "project" ||
            (change.snapshot as? JsonObject)?.get("version")?.let { it.jsonPrimitive.longOrNull != change.entityVersion } == true ||
            !(change.operation == "delete" || change.operation == "upsert" && change.snapshot is JsonObject)
        ) throw SyncBlocked("中枢返回了无法识别的变更，请核对双方版本")
    }
}

internal fun syncFailureMessage(error: Throwable): String = when (error) {
    is SyncBlocked -> error.message!!
    is ApiClientException -> when {
        error.errorCode == "CLIENT_UPGRADE_REQUIRED" -> "请更新 TaskDock 客户端后重试"
        error.category == ApiFailureCategory.INCOMPATIBLE -> "同步协议不兼容，请检查双方版本"
        error.statusCode == 403 -> "访问被拒绝，请检查账户权限和代理规则"
        error.statusCode == 401 -> "请重新验证登录状态"
        error.errorCode == "ENTITY_NOT_FOUND" -> "中枢未找到该内容，请核对是否已删除"
        error.statusCode == 404 || error.statusCode in 300..399 -> "未找到中枢接口，请检查地址和反向代理"
        error.statusCode == 429 -> "请求过于频繁，稍后自动重试"
        else -> "中枢请求失败（HTTP ${error.statusCode}）"
    }
    is java.net.UnknownHostException -> "无法解析中枢域名，请检查地址和 DNS"
    is javax.net.ssl.SSLException -> "安全连接失败，请检查证书和设备时间"
    is java.net.SocketTimeoutException -> "中枢响应超时，已有内容已保留"
    is java.io.IOException -> "无法连接中枢，请检查当前网络和中枢地址"
    is kotlinx.serialization.SerializationException -> "中枢响应格式异常，请检查版本和代理"
    else -> "无法验证中枢数据，已保留本地内容"
}
