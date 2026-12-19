package com.devtodo.app.data.security

import android.content.Context
import android.util.Base64
import androidx.core.content.edit
import org.json.JSONObject

class SecureAuthManager(private val context: Context) {
    private val tokenStore = SecureTokenStore(context)
    private val plainPrefs = context.applicationContext
        .getSharedPreferences("devtodo_config", Context.MODE_PRIVATE)

    /** Long-lived application context for background/widget helpers. */
    val appContext: Context get() = context.applicationContext

    companion object {
        private const val KEY_HUB_ORIGIN = "hub_origin"
        private const val KEY_OWNER_ID = "owner_id"
        private const val KEY_USERNAME = "username"
        private const val KEY_CLIENT_ID = "client_id"
        private const val KEY_THEME_MODE = "theme_mode"
        private const val KEY_DYNAMIC_COLOR = "dynamic_color"
        private const val KEY_PURE_BLACK = "pure_black"
        private const val KEY_WIDGET_HIDE_TITLES = "widget_hide_titles"
    }

    var accessToken: String?
        get() = tokenStore.get(AUTH_ACCESS_TOKEN_KEY)
        set(value) {
            if (value.isNullOrBlank()) tokenStore.remove(AUTH_ACCESS_TOKEN_KEY)
            else tokenStore.put(AUTH_ACCESS_TOKEN_KEY, value)
        }

    var refreshToken: String?
        get() = tokenStore.get(AUTH_REFRESH_TOKEN_KEY)
        set(value) {
            if (value.isNullOrBlank()) tokenStore.remove(AUTH_REFRESH_TOKEN_KEY)
            else tokenStore.put(AUTH_REFRESH_TOKEN_KEY, value)
        }

    /**
     * Replacement secret staged before a refresh request is sent. Keeping it
     * durable is what lets a lost reply be retried with the same pair instead of
     * replaying a spent token and getting the whole session chain revoked.
     */
    var pendingRefreshToken: String?
        get() = tokenStore.get(AUTH_PENDING_REFRESH_TOKEN_KEY)
        set(value) {
            if (value.isNullOrBlank()) tokenStore.remove(AUTH_PENDING_REFRESH_TOKEN_KEY)
            else tokenStore.put(AUTH_PENDING_REFRESH_TOKEN_KEY, value)
        }

    fun setSessionTokens(nextAccessToken: String, nextRefreshToken: String) {
        tokenStore.putAll(
            mapOf(
                AUTH_ACCESS_TOKEN_KEY to nextAccessToken,
                AUTH_REFRESH_TOKEN_KEY to nextRefreshToken,
            ),
        )
        pendingRefreshToken = null
    }

    var hubOrigin: String
        get() = plainPrefs.getString(KEY_HUB_ORIGIN, "") ?: ""
        set(value) = plainPrefs.edit { putString(KEY_HUB_ORIGIN, value.trimEnd('/')) }

    var ownerId: String?
        get() = plainPrefs.getString(KEY_OWNER_ID, null)
        set(value) = plainPrefs.edit { putString(KEY_OWNER_ID, value) }

    /** Token rotation does not change the identity of an in-flight sync. */
    val sessionKey: String get() = "$hubOrigin|$databaseNamespace|${plainPrefs.getLong("session_epoch", 0)}"
    fun advanceSession() { plainPrefs.edit(commit = true) { putLong("session_epoch", plainPrefs.getLong("session_epoch", 0) + 1) } }
    val verifiedHubId: String? get() = plainPrefs.getString("hub_identity:$hubOrigin", null)
    val databaseNamespace: String get() {
        val identity = plainPrefs.getString("hub_identity:$hubOrigin", null)
        val storage = identity ?: "unverified:$hubOrigin"
        return "$storage|${ownerId.orEmpty()}"
    }
    fun rememberHubIdentity(id: String) {
        require(id.isNotBlank())
        plainPrefs.edit(commit = true) {
            putString("hub_identity:$hubOrigin", id)
        }
    }
    fun scopedDatabase() = com.devtodo.app.data.local.AppDatabase.getScopedInstance(context, databaseNamespace)
    val hasLegacyCache: Boolean get() = com.devtodo.app.data.local.LegacyCacheBackup.exists(context)
    suspend fun exportLegacyCache(destination: android.net.Uri) = com.devtodo.app.data.local.LegacyCacheBackup.export(context, destination)

    var username: String?
        get() = plainPrefs.getString(KEY_USERNAME, null)
        set(value) = plainPrefs.edit { putString(KEY_USERNAME, value) }

    var clientId: String
        get() {
            var id = plainPrefs.getString(KEY_CLIENT_ID, null)
            if (id == null) {
                id = java.util.UUID.randomUUID().toString()
                plainPrefs.edit { putString(KEY_CLIENT_ID, id) }
            }
            return id
        }
        private set(_) {}

    var themeMode: String
        get() = plainPrefs.getString(KEY_THEME_MODE, "SYSTEM") ?: "SYSTEM"
        set(value) = plainPrefs.edit { putString(KEY_THEME_MODE, value) }

    var dynamicColor: Boolean
        get() = plainPrefs.getBoolean(KEY_DYNAMIC_COLOR, false)
        set(value) = plainPrefs.edit { putBoolean(KEY_DYNAMIC_COLOR, value) }

    var pureBlack: Boolean
        get() = plainPrefs.getBoolean(KEY_PURE_BLACK, false)
        set(value) = plainPrefs.edit { putBoolean(KEY_PURE_BLACK, value) }

    /** Desktop widgets can show counts/status without exposing task titles. */
    var widgetHideTitles: Boolean
        get() = plainPrefs.getBoolean(KEY_WIDGET_HIDE_TITLES, false)
        set(value) = plainPrefs.edit { putBoolean(KEY_WIDGET_HIDE_TITLES, value) }

    val isLoggedIn: Boolean
        get() = hasUsableAccessToken || !refreshToken.isNullOrEmpty()

    /**
     * Re-reads the encrypted store after a failure so a Keystore that was only
     * briefly unavailable cannot leave a signed-in device on the login screen.
     */
    fun retrySecureStore(): Boolean {
        tokenStore.forceReopenPrimary()
        return isLoggedIn
    }

    /**
     * Access tokens are deliberately short-lived. A persisted access token
     * alone is not a session, so an old APK must not reopen the workspace and
     * start syncing with an expired bearer token after an app restart.
     */
    val hasUsableAccessToken: Boolean
        get() = isAccessTokenUsable(accessToken)

    private fun isAccessTokenUsable(token: String?): Boolean {
        val payload = token
            ?.split('.')
            ?.getOrNull(1)
            ?.takeIf { it.isNotBlank() }
            ?: return false
        return try {
            val decoded = Base64.decode(
                payload,
                Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
            )
            val expiresAtSeconds = JSONObject(String(decoded, Charsets.UTF_8)).optLong("exp", 0L)
            expiresAtSeconds > (System.currentTimeMillis() / 1000L) + 30L
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Drops the credentials. The account name is not a secret and staying
     * behind lets a forced re-login start pre-filled instead of blank.
     */
    fun clearSession() {
        advanceSession()
        tokenStore.removeAll(
            setOf(
                AUTH_ACCESS_TOKEN_KEY,
                AUTH_REFRESH_TOKEN_KEY,
                AUTH_PENDING_REFRESH_TOKEN_KEY,
            ),
        )
        plainPrefs.edit { remove(KEY_OWNER_ID) }
    }
}
