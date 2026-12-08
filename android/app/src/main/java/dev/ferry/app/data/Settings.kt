package dev.ferry.app.data

import android.content.Context
import android.os.Build
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private val Context.dataStore by preferencesDataStore(name = "ferry-settings")

/**
 * Everything this install needs to reach the server and the PC.
 *
 * Two things are deliberately *not* here any more. There is no shared token to type in:
 * the device enrolls with a one-time code and the server hands back a credential that
 * belongs to this install alone, so the phone and the tablet can be revoked separately.
 * And there is no "route everything through tsnet" switch: sync and artwork always go
 * straight out to the internet, agent traffic always goes through the tailnet, and
 * [dev.ferry.app.net.FerryHttp] decides per host rather than per setting. Nothing in
 * this repo contains a credential.
 */
data class FerrySettings(
    /** The Vercel production URL. Reached over the ordinary internet. */
    val serverUrl: String,
    /** `<deviceId>.<secret>`, obtained by enrolling. Empty until then. */
    val serverToken: String,
    /** This device's id, the lookup half of the token. */
    val deviceId: String,
    /** The agent's tailnet address, e.g. https://ferry-pc.tail-scale.ts.net:8443. */
    val agentUrl: String,
    /** Vercel Deployment Protection bypass secret. Empty when protection is off. */
    val protectionBypass: String,
    /** tsnet node hostname: ferry-phone, ferry-tablet. One node per device. */
    val tsnetHostname: String,
    val tsnetAuthKey: String,
    /** Keep the download window filled automatically. On by default. */
    val autoDownload: Boolean,
) {
    /** Enrolled and pointed at a server: sync and browsing can work. */
    val configured: Boolean get() = serverUrl.isNotBlank() && serverToken.isNotBlank()

    /** Downloads additionally need somewhere to download *from*. */
    val canDownload: Boolean get() = configured && agentUrl.isNotBlank()
}

class SettingsStore(private val context: Context) {
    private object Keys {
        val serverUrl = stringPreferencesKey("server_url")
        val serverToken = stringPreferencesKey("server_token")
        val deviceId = stringPreferencesKey("device_id")
        val agentUrl = stringPreferencesKey("agent_url")
        val protectionBypass = stringPreferencesKey("protection_bypass")
        val tsnetHostname = stringPreferencesKey("tsnet_hostname")
        val tsnetAuthKey = stringPreferencesKey("tsnet_auth_key")
        val autoDownload = booleanPreferencesKey("auto_download")
    }

    val flow: Flow<FerrySettings> = context.dataStore.data.map { prefs ->
        FerrySettings(
            serverUrl = prefs[Keys.serverUrl]?.trimEnd('/') ?: "",
            serverToken = prefs[Keys.serverToken] ?: "",
            deviceId = prefs[Keys.deviceId] ?: "",
            agentUrl = prefs[Keys.agentUrl]?.trimEnd('/') ?: "",
            protectionBypass = prefs[Keys.protectionBypass] ?: "",
            tsnetHostname = prefs[Keys.tsnetHostname] ?: defaultHostname(),
            tsnetAuthKey = prefs[Keys.tsnetAuthKey] ?: "",
            autoDownload = prefs[Keys.autoDownload] ?: true,
        )
    }

    suspend fun current(): FerrySettings = flow.first()

    /**
     * A device id to propose at enrollment.
     *
     * Derived from the screen size rather than asked for, because "is this the phone or
     * the tablet" is a question the device can answer itself, and the id ends up in the
     * tailnet hostname and every log line. It stays editable: two tablets would
     * otherwise both propose `ferry-tablet` and the second enrollment would be refused.
     */
    fun suggestedDeviceId(isTablet: Boolean): String = if (isTablet) "ferry-tablet" else "ferry-phone"

    private fun defaultHostname(): String =
        // Matches suggestedDeviceId's shape; replaced at enrollment by the real id.
        if (Build.MODEL.contains("tablet", ignoreCase = true)) "ferry-tablet" else "ferry-phone"

    /**
     * Store the credential enrollment just produced.
     *
     * The tsnet hostname is set to the device id at the same time, so the tailnet node
     * and the server credential cannot end up named differently - which was otherwise
     * a very easy way to spend an evening wondering which device was which.
     */
    suspend fun saveEnrollment(serverUrl: String, deviceId: String, token: String) {
        context.dataStore.edit { prefs ->
            prefs[Keys.serverUrl] = serverUrl.trim().trimEnd('/')
            prefs[Keys.deviceId] = deviceId
            prefs[Keys.serverToken] = token
            prefs[Keys.tsnetHostname] = deviceId
        }
    }

    suspend fun clearEnrollment() {
        context.dataStore.edit { prefs ->
            prefs.remove(Keys.serverToken)
            prefs.remove(Keys.deviceId)
        }
    }

    suspend fun update(
        serverUrl: String? = null,
        agentUrl: String? = null,
        protectionBypass: String? = null,
        tsnetHostname: String? = null,
        tsnetAuthKey: String? = null,
        autoDownload: Boolean? = null,
    ) {
        context.dataStore.edit { prefs ->
            serverUrl?.let { prefs[Keys.serverUrl] = it.trim().trimEnd('/') }
            agentUrl?.let { prefs[Keys.agentUrl] = it.trim().trimEnd('/') }
            protectionBypass?.let { prefs[Keys.protectionBypass] = it.trim() }
            tsnetHostname?.let { prefs[Keys.tsnetHostname] = it.trim() }
            tsnetAuthKey?.let { prefs[Keys.tsnetAuthKey] = it.trim() }
            autoDownload?.let { prefs[Keys.autoDownload] = it }
        }
    }
}
