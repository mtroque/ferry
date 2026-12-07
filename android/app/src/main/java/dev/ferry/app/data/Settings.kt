package dev.ferry.app.data

import android.content.Context
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import java.util.UUID

private val Context.dataStore by preferencesDataStore(name = "ferry-settings")

/**
 * Everything the app needs to reach the tailnet, plus the two behaviour toggles.
 *
 * Tokens live here rather than in the APK: nothing in this repo contains a credential.
 */
data class FerrySettings(
    val serverUrl: String,
    val serverToken: String,
    val agentUrl: String,
    val deviceId: String,
    val useTsnet: Boolean,
    val tsnetHostname: String,
    val tsnetAuthKey: String,
    val autoDeleteWatched: Boolean,
) {
    val configured: Boolean get() = serverUrl.isNotBlank() && serverToken.isNotBlank()
}

class SettingsStore(private val context: Context) {
    private object Keys {
        val serverUrl = stringPreferencesKey("server_url")
        val serverToken = stringPreferencesKey("server_token")
        val agentUrl = stringPreferencesKey("agent_url")
        val deviceId = stringPreferencesKey("device_id")
        val useTsnet = booleanPreferencesKey("use_tsnet")
        val tsnetHostname = stringPreferencesKey("tsnet_hostname")
        val tsnetAuthKey = stringPreferencesKey("tsnet_auth_key")
        val autoDeleteWatched = booleanPreferencesKey("auto_delete_watched")
    }

    val flow: Flow<FerrySettings> = context.dataStore.data.map { prefs ->
        FerrySettings(
            serverUrl = prefs[Keys.serverUrl]?.trimEnd('/') ?: "",
            serverToken = prefs[Keys.serverToken] ?: "",
            agentUrl = prefs[Keys.agentUrl]?.trimEnd('/') ?: "",
            deviceId = prefs[Keys.deviceId] ?: "",
            // tsnet is only usable in a build that has the .aar; the UI reflects that.
            useTsnet = prefs[Keys.useTsnet] ?: dev.ferry.app.BuildConfig.HAVE_TSNET,
            tsnetHostname = prefs[Keys.tsnetHostname] ?: "ferry-phone",
            tsnetAuthKey = prefs[Keys.tsnetAuthKey] ?: "",
            autoDeleteWatched = prefs[Keys.autoDeleteWatched] ?: false,
        )
    }

    suspend fun current(): FerrySettings {
        val settings = flow.first()
        if (settings.deviceId.isNotBlank()) return settings
        // A stable per-install device id: it ends up on every progress event.
        val generated = "android-" + UUID.randomUUID().toString().take(8)
        context.dataStore.edit { it[Keys.deviceId] = generated }
        return settings.copy(deviceId = generated)
    }

    suspend fun update(
        serverUrl: String? = null,
        serverToken: String? = null,
        agentUrl: String? = null,
        useTsnet: Boolean? = null,
        tsnetHostname: String? = null,
        tsnetAuthKey: String? = null,
        autoDeleteWatched: Boolean? = null,
    ) {
        context.dataStore.edit { prefs ->
            serverUrl?.let { prefs[Keys.serverUrl] = it.trim().trimEnd('/') }
            serverToken?.let { prefs[Keys.serverToken] = it.trim() }
            agentUrl?.let { prefs[Keys.agentUrl] = it.trim().trimEnd('/') }
            useTsnet?.let { prefs[Keys.useTsnet] = it }
            tsnetHostname?.let { prefs[Keys.tsnetHostname] = it.trim() }
            tsnetAuthKey?.let { prefs[Keys.tsnetAuthKey] = it.trim() }
            autoDeleteWatched?.let { prefs[Keys.autoDeleteWatched] = it }
        }
    }
}
