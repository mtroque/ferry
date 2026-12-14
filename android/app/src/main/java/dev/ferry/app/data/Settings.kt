package dev.ferry.app.data

import android.content.Context
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.core.stringSetPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import dev.ferry.app.download.DownloadWindow
import dev.ferry.app.net.FerryJson
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.serialization.Serializable

private val Context.dataStore by preferencesDataStore(name = "ferry-settings")

/**
 * Remembered playback settings for a single series, shared across episodes, app
 * restarts, and devices. Merged with last-write-wins by [updatedAt] during `/sync`.
 */
@Serializable
data class PlaybackPrefs(
    val speed: Double = 1.0,
    val audioLang: String? = null,
    val subtitleLang: String? = null,
    /** null = no explicit preference yet; false = subtitles turned off; true = subtitles on. */
    val subtitlesEnabled: Boolean? = null,
    val updatedAt: Long = 0L,
)

/**
 * Everything this install needs to reach the sync server and the local media host.
 */
data class FerrySettings(
    /** The sync server URL (e.g. Vercel deployment). Reached over the ordinary internet. */
    val serverUrl: String,
    /** `<deviceId>.<secret>`, obtained by enrolling. Empty until then. */
    val serverToken: String,
    /** This device's id, the lookup half of the token. */
    val deviceId: String,
    /** The media host's local network address, e.g. http://192.168.1.50:8788. */
    val agentUrl: String,
    /** Vercel Deployment Protection bypass secret. Empty when protection is off. */
    val protectionBypass: String,
    /** Keep the download window filled automatically. On by default. */
    val autoDownload: Boolean,
    /** How many unwatched episodes per enabled show to keep downloaded. */
    val downloadWindowSize: Int = DownloadWindow.WINDOW_SIZE,
    /** Automatically skip Opening / Intro MKV chapters when present. */
    val autoSkipIntro: Boolean = false,
    /** Automatically jump to a newer watch point synced from another device instead of prompting. */
    val autoResumeCrossDevice: Boolean = false,
    /** Automatically start the next downloaded episode when the current one ends. */
    val autoPlayNext: Boolean = true,
    /** Legacy opt-out set; migrated once into [enabledShows] on upgrade. */
    val excludedShows: Set<String> = emptySet(),
    /** Shows explicitly opted into the automatic download window on this device. */
    val enabledShows: Set<String> = emptySet(),
    /** True once legacy [excludedShows] have been migrated into opt-in [enabledShows]. */
    val autoSyncOptInMigrated: Boolean = false,
    /**
     * Individual episodes or movies explicitly chosen for download on this device
     * (e.g. picking specific movies inside a franchise whose Auto-sync is turned off).
     */
    val pinnedEpisodes: Set<String> = emptySet(),
    /** Remembered speed, audio language, and subtitle preference keyed by show name. */
    val showPlaybackPrefs: Map<String, PlaybackPrefs> = emptyMap(),
) {
    /** Enrolled and pointed at a server: sync and browsing can work. */
    val configured: Boolean get() = serverUrl.isNotBlank() && serverToken.isNotBlank()

    /** Downloads additionally need somewhere to download *from*. */
    val canDownload: Boolean get() = configured && agentUrl.isNotBlank()

    /** Whether [show] is included in this device's automatic download window. */
    fun isShowDownloadEnabled(show: String): Boolean =
        if (autoSyncOptInMigrated) show in enabledShows else show !in excludedShows

    /** Effective excluded-show set for [DownloadWindow.targetSet] across [allShows]. */
    fun excludedShowsFor(allShows: Collection<String>): Set<String> =
        allShows.filterNot { isShowDownloadEnabled(it) }.toSet()

    /** Remembered playback settings for [show], or defaults if none have been saved yet. */
    fun playbackPrefsFor(show: String): PlaybackPrefs = showPlaybackPrefs[show] ?: PlaybackPrefs()
}

class SettingsStore(private val context: Context) {
    private object Keys {
        val serverUrl = stringPreferencesKey("server_url")
        val serverToken = stringPreferencesKey("server_token")
        val deviceId = stringPreferencesKey("device_id")
        val agentUrl = stringPreferencesKey("agent_url")
        val protectionBypass = stringPreferencesKey("protection_bypass")
        val autoDownload = booleanPreferencesKey("auto_download")
        val downloadWindowSize = intPreferencesKey("download_window_size")
        val autoSkipIntro = booleanPreferencesKey("auto_skip_intro")
        val autoResumeCrossDevice = booleanPreferencesKey("auto_resume_cross_device")
        val autoPlayNext = booleanPreferencesKey("auto_play_next")
        val excludedShows = stringSetPreferencesKey("excluded_shows")
        val enabledShows = stringSetPreferencesKey("enabled_shows")
        val autoSyncOptInMigrated = booleanPreferencesKey("auto_sync_opt_in_migrated")
        val pinnedEpisodes = stringSetPreferencesKey("pinned_episodes")
        val showPlaybackPrefs = stringPreferencesKey("show_playback_prefs")
    }

    val flow: Flow<FerrySettings> = context.dataStore.data.map { prefs ->
        FerrySettings(
            serverUrl = prefs[Keys.serverUrl]?.trimEnd('/') ?: "",
            serverToken = prefs[Keys.serverToken] ?: "",
            deviceId = prefs[Keys.deviceId] ?: "",
            agentUrl = prefs[Keys.agentUrl]?.trimEnd('/') ?: "",
            protectionBypass = prefs[Keys.protectionBypass] ?: "",
            autoDownload = prefs[Keys.autoDownload] ?: true,
            downloadWindowSize = (prefs[Keys.downloadWindowSize] ?: DownloadWindow.WINDOW_SIZE)
                .coerceIn(MIN_WINDOW_SIZE, MAX_WINDOW_SIZE),
            autoSkipIntro = prefs[Keys.autoSkipIntro] ?: false,
            autoResumeCrossDevice = prefs[Keys.autoResumeCrossDevice] ?: false,
            autoPlayNext = prefs[Keys.autoPlayNext] ?: true,
            excludedShows = prefs[Keys.excludedShows] ?: emptySet(),
            enabledShows = prefs[Keys.enabledShows] ?: emptySet(),
            autoSyncOptInMigrated = prefs[Keys.autoSyncOptInMigrated] ?: false,
            pinnedEpisodes = prefs[Keys.pinnedEpisodes] ?: emptySet(),
            showPlaybackPrefs = decodeShowPrefs(prefs[Keys.showPlaybackPrefs]),
        )
    }

    suspend fun current(): FerrySettings = flow.first()

    /** A device id to propose at enrollment, derived from the screen size. */
    fun suggestedDeviceId(isTablet: Boolean): String = if (isTablet) "ferry-tablet" else "ferry-phone"

    suspend fun saveEnrollment(serverUrl: String, deviceId: String, token: String) {
        context.dataStore.edit { prefs ->
            prefs[Keys.serverUrl] = serverUrl.trim().trimEnd('/')
            prefs[Keys.deviceId] = deviceId
            prefs[Keys.serverToken] = token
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
        autoDownload: Boolean? = null,
        downloadWindowSize: Int? = null,
        autoSkipIntro: Boolean? = null,
        autoResumeCrossDevice: Boolean? = null,
        autoPlayNext: Boolean? = null,
    ) {
        context.dataStore.edit { prefs ->
            serverUrl?.let { prefs[Keys.serverUrl] = it.trim().trimEnd('/') }
            agentUrl?.let { prefs[Keys.agentUrl] = it.trim().trimEnd('/') }
            protectionBypass?.let { prefs[Keys.protectionBypass] = it.trim() }
            autoDownload?.let { prefs[Keys.autoDownload] = it }
            downloadWindowSize?.let {
                prefs[Keys.downloadWindowSize] = it.coerceIn(MIN_WINDOW_SIZE, MAX_WINDOW_SIZE)
            }
            autoSkipIntro?.let { prefs[Keys.autoSkipIntro] = it }
            autoResumeCrossDevice?.let { prefs[Keys.autoResumeCrossDevice] = it }
            autoPlayNext?.let { prefs[Keys.autoPlayNext] = it }
        }
    }

    /**
     * One-time migration from the legacy opt-out (`excludedShows`) model to opt-in
     * (`enabledShows`). Any media already known to this device keeps its prior setting
     * (`knownShows - excludedShows`); media discovered afterwards defaults to Auto-sync off.
     */
    suspend fun ensureAutoSyncOptInMigrated(knownShows: Set<String>) {
        context.dataStore.edit { prefs ->
            if (prefs[Keys.autoSyncOptInMigrated] == true) return@edit
            val excluded = prefs[Keys.excludedShows] ?: emptySet()
            val existingEnabled = prefs[Keys.enabledShows] ?: emptySet()
            prefs[Keys.enabledShows] = existingEnabled + (knownShows - excluded)
            prefs[Keys.autoSyncOptInMigrated] = true
        }
    }

    /** Enable or disable automatic syncing/downloading for a single show. */
    suspend fun setShowAutoDownload(show: String, enabled: Boolean) {
        context.dataStore.edit { prefs ->
            val excluded = prefs[Keys.excludedShows] ?: emptySet()
            prefs[Keys.excludedShows] = if (enabled) excluded - show else excluded + show
            val enabledSet = prefs[Keys.enabledShows] ?: emptySet()
            prefs[Keys.enabledShows] = if (enabled) enabledSet + show else enabledSet - show
        }
    }

    /** Pin or unpin an individual episode or movie for download on this device. */
    suspend fun setEpisodePinned(episodeId: String, pinned: Boolean) {
        context.dataStore.edit { prefs ->
            val current = prefs[Keys.pinnedEpisodes] ?: emptySet()
            prefs[Keys.pinnedEpisodes] = if (pinned) current + episodeId else current - episodeId
        }
    }

    /**
     * Record a local playback preference change for [show] (speed, audio, or subtitles)
     * and stamp [updatedAt] so it wins over older state when synced to other devices.
     */
    suspend fun updateShowPlaybackPrefs(
        show: String,
        speed: Double? = null,
        audioLang: String? = null,
        updateAudioLang: Boolean = false,
        subtitleLang: String? = null,
        updateSubtitleLang: Boolean = false,
        subtitlesEnabled: Boolean? = null,
        updateSubtitlesEnabled: Boolean = false,
        updatedAt: Long = System.currentTimeMillis(),
    ) {
        if (show.isBlank()) return
        context.dataStore.edit { prefs ->
            val map = decodeShowPrefs(prefs[Keys.showPlaybackPrefs]).toMutableMap()
            val cur = map[show] ?: PlaybackPrefs()
            map[show] = cur.copy(
                speed = (speed ?: cur.speed).coerceIn(0.25, 4.0),
                audioLang = if (updateAudioLang) audioLang?.trim()?.takeIf { it.isNotEmpty() } else cur.audioLang,
                subtitleLang = if (updateSubtitleLang) subtitleLang?.trim()?.takeIf { it.isNotEmpty() } else cur.subtitleLang,
                subtitlesEnabled = if (updateSubtitlesEnabled) subtitlesEnabled else cur.subtitlesEnabled,
                updatedAt = updatedAt,
            )
            prefs[Keys.showPlaybackPrefs] = FerryJson.encodeToString(map)
        }
    }

    /** Apply remote per-series playback preferences where newer than local state. */
    suspend fun mergeShowPlaybackPrefs(remote: Map<String, PlaybackPrefs>) {
        if (remote.isEmpty()) return
        context.dataStore.edit { prefs ->
            val map = decodeShowPrefs(prefs[Keys.showPlaybackPrefs]).toMutableMap()
            var changed = false
            for ((show, incoming) in remote) {
                val localAt = map[show]?.updatedAt ?: 0L
                if (incoming.updatedAt > localAt) {
                    map[show] = incoming.copy(
                        speed = incoming.speed.coerceIn(0.25, 4.0),
                        audioLang = incoming.audioLang?.trim()?.takeIf { it.isNotEmpty() },
                        subtitleLang = incoming.subtitleLang?.trim()?.takeIf { it.isNotEmpty() },
                    )
                    changed = true
                }
            }
            if (changed) {
                prefs[Keys.showPlaybackPrefs] = FerryJson.encodeToString(map)
            }
        }
    }

    private fun decodeShowPrefs(raw: String?): Map<String, PlaybackPrefs> {
        if (raw.isNullOrBlank()) return emptyMap()
        return runCatching {
            FerryJson.decodeFromString<Map<String, PlaybackPrefs>>(raw)
        }.getOrDefault(emptyMap())
    }

    companion object {
        const val MIN_WINDOW_SIZE = 1
        const val MAX_WINDOW_SIZE = 100
    }
}
