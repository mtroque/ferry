package dev.ferry.app.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.ferry.app.data.DownloadEntity
import dev.ferry.app.data.EpisodeEntity
import dev.ferry.app.data.FerrySettings
import dev.ferry.app.download.DownloadService
import dev.ferry.app.ferry
import dev.ferry.app.net.ApiException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

data class ShowGroup(
    val show: String,
    val seasons: List<SeasonGroup>,
) {
    val episodeCount: Int get() = seasons.sumOf { it.episodes.size }
    val watchedCount: Int get() = seasons.sumOf { it.watchedCount }
    /** The first unwatched episode in show order: what "Continue" plays. */
    val nextUp: EpisodeRow?
        get() = seasons.asSequence().flatMap { it.episodes }.firstOrNull { !it.episode.watched }
    val posterId: String? get() = seasons.firstNotNullOfOrNull { season ->
        season.episodes.firstNotNullOfOrNull { it.episode.posterId }
    }
}

data class SeasonGroup(
    val season: Int,
    val episodes: List<EpisodeRow>,
) {
    val watchedCount: Int get() = episodes.count { it.episode.watched }
    val allWatched: Boolean get() = episodes.isNotEmpty() && watchedCount == episodes.size
}

data class EpisodeRow(
    val episode: EpisodeEntity,
    val download: DownloadEntity?,
    /** In this device's download window: it should be, or become, local. */
    val inWindow: Boolean,
)

/** What the download window currently wants, for the status line. */
data class WindowUiState(
    val targetSize: Int = 0,
    val missing: Int = 0,
    val shortfallGb: Long = 0,
    val fitsEverything: Boolean = true,
)

data class LibraryUiState(
    val shows: List<ShowGroup> = emptyList(),
    val queueDepth: Int = 0,
    /** Downloads are only possible when the PC answered /health over the tailnet. */
    val pcOnline: Boolean = false,
    val transport: String = "",
    val settings: FerrySettings? = null,
    val window: WindowUiState = WindowUiState(),
    val busy: Boolean = false,
    val message: String? = null,
) {
    val enrolled: Boolean get() = settings?.configured == true
}

class LibraryViewModel(app: Application) : AndroidViewModel(app) {
    private val container = app.ferry

    private val pcOnline = MutableStateFlow(false)
    private val message = MutableStateFlow<String?>(null)
    private val busy = MutableStateFlow(false)
    private val window = MutableStateFlow(WindowUiState())
    private val inWindow = MutableStateFlow<Set<String>>(emptySet())

    val state: StateFlow<LibraryUiState> = combine(
        container.database.episodes().observeAll(),
        container.database.downloads().observeAll(),
        container.sync.queueDepth,
        container.settings.flow,
        combine(pcOnline, message, busy, window, inWindow) { online, msg, working, win, targets ->
            Status(online, msg, working, win, targets)
        },
    ) { episodes, downloads, depth, settings, status ->
        val byId = downloads.associateBy { it.episodeId }
        LibraryUiState(
            shows = group(episodes, byId, status.inWindow),
            queueDepth = depth,
            pcOnline = status.pcOnline,
            transport = container.http.status(),
            settings = settings,
            window = status.window,
            busy = status.busy,
            message = status.message,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), LibraryUiState())

    private data class Status(
        val pcOnline: Boolean,
        val message: String?,
        val busy: Boolean,
        val window: WindowUiState,
        val inWindow: Set<String>,
    )

    init {
        refresh()
    }

    private fun group(
        episodes: List<EpisodeEntity>,
        downloads: Map<String, DownloadEntity>,
        targets: Set<String>,
    ): List<ShowGroup> =
        episodes
            .groupBy { it.show }
            .toSortedMap()
            .map { (show, forShow) ->
                ShowGroup(
                    show = show,
                    seasons = forShow
                        .groupBy { it.season }
                        .toSortedMap()
                        .map { (season, inSeason) ->
                            SeasonGroup(
                                season = season,
                                episodes = inSeason
                                    .sortedBy { it.episode }
                                    .map {
                                        EpisodeRow(
                                            episode = it,
                                            download = downloads[it.episodeId],
                                            inWindow = it.episodeId in targets,
                                        )
                                    },
                            )
                        },
                )
            }

    /**
     * Sync, then recompute the window.
     *
     * In that order and never the other way round: the window depends on what the other
     * device has watched, so recomputing before syncing would plan against a stale
     * target set.
     */
    fun refresh() {
        viewModelScope.launch {
            busy.value = true
            val flushed = container.sync.flush()

            val status = container.downloads.refreshWindow()
            window.value = WindowUiState(
                targetSize = status.target.size,
                missing = status.missing,
                shortfallGb = status.shortfallBytes / (1024 * 1024 * 1024),
                fitsEverything = status.fitsEverything,
            )
            inWindow.value = status.target.mapTo(HashSet()) { it.episodeId }

            message.value = when {
                flushed == null && container.settings.current().configured ->
                    "Server unreachable - queue kept"
                flushed != null && flushed.pushed > 0 -> "Synced ${flushed.pushed} event(s)"
                status.pruned > 0 -> "Freed ${status.pruned} watched episode(s)"
                else -> null
            }
            busy.value = false
        }
    }

    /**
     * Check whether the PC is reachable and start a download run if it is.
     *
     * This is the only place the app deliberately brings the tailnet up while in the
     * foreground; it is a button, not a poll, so it costs battery only when asked.
     */
    fun checkForDownloads() {
        viewModelScope.launch {
            busy.value = true
            val reachable = container.agentApi.reachable()
            pcOnline.value = reachable
            if (reachable) {
                DownloadService.start(getApplication())
                message.value = "Downloading what the window is missing"
            } else {
                container.http.stopTailnet()
                message.value = "PC is off - playing local copies"
            }
            busy.value = false
        }
    }

    fun stopDownloads() {
        DownloadService.stop(getApplication())
        message.value = "Downloads stopped"
    }

    fun syncNow() = refresh()

    fun toggleWatched(row: EpisodeRow) {
        viewModelScope.launch {
            if (row.episode.watched) container.sync.recordUnwatched(row.episode.episodeId)
            else container.sync.recordWatched(row.episode.episodeId)
            // Watched state is what the window is computed from, so it moves now.
            refresh()
        }
    }

    /** A per-episode override, kept because it is two lines and occasionally useful. */
    fun deleteDownload(episodeId: String) {
        viewModelScope.launch {
            container.downloads.deleteLocal(episodeId)
            message.value = "Local copy deleted"
        }
    }

    fun enroll(serverUrl: String, code: String, deviceId: String, protectionBypass: String) {
        viewModelScope.launch {
            busy.value = true
            message.value = try {
                val response = container.serverApi.enroll(
                    serverUrl = serverUrl,
                    code = code,
                    deviceId = deviceId,
                    name = deviceId,
                    protectionBypass = protectionBypass,
                )
                container.settings.update(protectionBypass = protectionBypass)
                container.settings.saveEnrollment(serverUrl, response.device.id, response.token)
                refresh()
                "Enrolled as ${response.device.id}"
            } catch (e: ApiException) {
                // The server deliberately refuses to say whether a code is unknown or
                // already used, so its message is passed through as-is.
                "Enrollment failed: ${e.message}"
            } catch (e: Exception) {
                "Enrollment failed: ${e.message ?: "could not reach the server"}"
            }
            busy.value = false
        }
    }

    fun saveSettings(
        agentUrl: String,
        protectionBypass: String,
        tsnetAuthKey: String,
        autoDownload: Boolean,
    ) {
        viewModelScope.launch {
            container.settings.update(
                agentUrl = agentUrl,
                protectionBypass = protectionBypass,
                tsnetAuthKey = tsnetAuthKey,
                autoDownload = autoDownload,
            )
            message.value = "Settings saved"
            refresh()
        }
    }

    fun suggestedDeviceId(isTablet: Boolean): String = container.settings.suggestedDeviceId(isTablet)

    fun loginUrl(): String? = container.http.loginUrl()

    suspend fun artwork(artworkId: String) = container.artwork.load(artworkId)
}
