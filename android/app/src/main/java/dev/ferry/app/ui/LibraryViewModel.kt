package dev.ferry.app.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.ferry.app.data.DownloadEntity
import dev.ferry.app.data.DownloadState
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

private val SEASON_DIR_REGEX = Regex("""^Season\s+(\d+)(?:\s+-\s+(.+))?$""", RegexOption.IGNORE_CASE)

/**
 * Extracts the human-readable season/arc name from `relPath` (e.g.
 * `"One Pace/Season 19 - Enies Lobby/..."` -> `"Enies Lobby"`), or null if the folder
 * uses the bare `"Season NN"` convention.
 */
internal fun seasonNameFromRelPath(relPath: String): String? {
    val parts = relPath.replace('\\', '/').split('/')
    if (parts.size < 3) return null
    val match = SEASON_DIR_REGEX.matchEntire(parts[1].trim()) ?: return null
    return match.groupValues.getOrNull(2)?.trim()?.takeIf { it.isNotEmpty() }
}

data class ShowGroup(
    val show: String,
    val seasons: List<SeasonGroup>,
    /** Whether this show participates in the automatic download window. */
    val downloadEnabled: Boolean = true,
) {
    val episodeCount: Int get() = seasons.sumOf { it.episodes.size }
    val watchedCount: Int get() = seasons.sumOf { it.watchedCount }

    /** Whether the user has started watching this series (watched any episode or has progress). */
    val hasStarted: Boolean
        get() = watchedCount > 0 || seasons.any { s -> s.episodes.any { it.episode.positionMs > 0L } }

    /** The first unwatched episode in show order: what Resume / Play launches. */
    val nextUp: EpisodeRow?
        get() = seasons.asSequence().flatMap { it.episodes }.firstOrNull { !it.episode.watched }

    /** The season containing [nextUp], used to display its season name on the main card. */
    val nextUpSeason: SeasonGroup?
        get() {
            val next = nextUp ?: return null
            return seasons.firstOrNull { it.season == next.episode.season }
        }

    val posterId: String?
        get() = seasons.firstNotNullOfOrNull { season ->
            season.episodes.firstNotNullOfOrNull { it.episode.posterId }
        }
}

data class SeasonGroup(
    val season: Int,
    /** Named arc/season title when available from the library folder name, else null. */
    val title: String?,
    val episodes: List<EpisodeRow>,
) {
    val displayName: String get() = title ?: "Season $season"
    val watchedCount: Int get() = episodes.count { it.episode.watched }
    val allWatched: Boolean get() = episodes.isNotEmpty() && watchedCount == episodes.size
}

data class EpisodeRow(
    val episode: EpisodeEntity,
    val download: DownloadEntity?,
    /** In this device's download window: it should be, or become, local. */
    val inWindow: Boolean,
    /** Whether this episode's show has automatic syncing/downloading enabled. */
    val showDownloadEnabled: Boolean = true,
)

/** What the download window currently wants, for the status line. */
data class WindowUiState(
    val targetSize: Int = 0,
    val missing: Int = 0,
    val shortfallGb: Long = 0,
    val fitsEverything: Boolean = true,
)

/** Currently active download progress, shown on the home page only while downloading. */
data class ActiveDownloadUi(
    val episodeLabel: String,
    val bytesDownloaded: Long,
    val totalBytes: Long,
    val activeCount: Int,
)

data class LibraryUiState(
    val shows: List<ShowGroup> = emptyList(),
    val queueDepth: Int = 0,
    /** Downloads are possible when the PC answered /health on the local network. */
    val pcOnline: Boolean = false,
    val activeDownload: ActiveDownloadUi? = null,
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
        val episodeById = episodes.associateBy { it.episodeId }
        val activeDownloads = downloads.filter {
            it.state == DownloadState.RUNNING || it.state == DownloadState.QUEUED
        }
        val currentDl = activeDownloads.firstOrNull { it.state == DownloadState.RUNNING }
            ?: activeDownloads.firstOrNull()
        val activeUi = currentDl?.let { dl ->
            val ep = episodeById[dl.episodeId]
            val label = if (ep != null) {
                val seasonCode = ep.season.toString().padStart(2, '0')
                val epCode = ep.episode.toString().padStart(2, '0')
                "${ep.show} · S${seasonCode}E${epCode}"
            } else {
                "Episode"
            }
            ActiveDownloadUi(
                episodeLabel = label,
                bytesDownloaded = dl.bytesDownloaded,
                totalBytes = dl.totalBytes,
                activeCount = activeDownloads.size,
            )
        }
        LibraryUiState(
            shows = group(episodes, byId, status.inWindow, settings.excludedShows),
            queueDepth = depth,
            pcOnline = status.pcOnline,
            activeDownload = activeUi,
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
        excludedShows: Set<String>,
    ): List<ShowGroup> =
        episodes
            .groupBy { it.show }
            .toSortedMap()
            .map { (show, forShow) ->
                val enabled = show !in excludedShows
                ShowGroup(
                    show = show,
                    downloadEnabled = enabled,
                    seasons = forShow
                        .groupBy { it.season }
                        .toSortedMap()
                        .map { (season, inSeason) ->
                            val seasonTitle = inSeason.firstNotNullOfOrNull {
                                seasonNameFromRelPath(it.relPath)
                            }
                            SeasonGroup(
                                season = season,
                                title = seasonTitle,
                                episodes = inSeason
                                    .sortedBy { it.episode }
                                    .map {
                                        EpisodeRow(
                                            episode = it,
                                            download = downloads[it.episodeId],
                                            inWindow = it.episodeId in targets,
                                            showDownloadEnabled = enabled,
                                        )
                                    },
                            )
                        },
                )
            }

    /**
     * Sync, recompute the download window, probe the media host on the local network,
     * and kick off background downloads automatically if the PC is reachable.
     *
     * When [retryFailed] is true (explicit pull-to-refresh), any failed downloads are
     * also re-queued and retried.
     */
    fun refresh(retryFailed: Boolean = false) {
        viewModelScope.launch {
            busy.value = true
            val flushed = container.sync.flush()
            val settings = container.settings.current()

            val retried = if (retryFailed) container.downloads.retryFailed() else 0
            val status = container.downloads.refreshWindow()
            window.value = WindowUiState(
                targetSize = status.target.size,
                missing = status.missing,
                shortfallGb = status.shortfallBytes / (1024 * 1024 * 1024),
                fitsEverything = status.fitsEverything,
            )
            inWindow.value = status.target.mapTo(HashSet()) { it.episodeId }

            val reachable = if (settings.agentUrl.isNotBlank()) {
                container.agentApi.reachable()
            } else {
                false
            }
            pcOnline.value = reachable

            if (reachable && status.plan.fetch.isNotEmpty() && (settings.autoDownload || retried > 0)) {
                DownloadService.start(getApplication())
            }

            message.value = when {
                flushed == null && settings.configured ->
                    "Server unreachable — queue kept"
                flushed != null && flushed.pushed > 0 -> "Synced ${flushed.pushed} event(s)"
                status.pruned > 0 -> "Freed ${status.pruned} watched episode(s)"
                else -> null
            }
            busy.value = false
        }
    }

    fun syncNow() = refresh(retryFailed = true)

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

    /** Opt a single series in or out of the automatic download window. */
    fun toggleShowDownload(show: String, enabled: Boolean) {
        viewModelScope.launch {
            container.settings.setShowAutoDownload(show, enabled)
            val currentSettings = container.settings.current()
            val status = container.downloads.refreshWindow()
            window.value = WindowUiState(
                targetSize = status.target.size,
                missing = status.missing,
                shortfallGb = status.shortfallBytes / (1024 * 1024 * 1024),
                fitsEverything = status.fitsEverything,
            )
            inWindow.value = status.target.mapTo(HashSet()) { it.episodeId }
            if (enabled && pcOnline.value && currentSettings.autoDownload && status.plan.fetch.isNotEmpty()) {
                DownloadService.start(getApplication())
            }
            message.value = when {
                !enabled && status.pruned > 0 ->
                    "Sync off for $show · freed ${status.pruned} episode(s)"
                !enabled -> "Sync off for $show"
                else -> "Sync on for $show (up to ${currentSettings.downloadWindowSize} unwatched)"
            }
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
                "Enrollment failed: ${e.message}"
            } catch (e: Exception) {
                "Enrollment failed: ${e.message ?: "could not reach the server"}"
            }
            busy.value = false
        }
    }

    fun updateAgentUrl(agentUrl: String) {
        viewModelScope.launch {
            container.settings.update(agentUrl = agentUrl)
            message.value = "Media host updated"
            refresh()
        }
    }

    fun updateAutoDownload(enabled: Boolean) {
        viewModelScope.launch {
            container.settings.update(autoDownload = enabled)
            if (enabled && pcOnline.value) {
                val status = container.downloads.refreshWindow()
                if (status.plan.fetch.isNotEmpty()) {
                    DownloadService.start(getApplication())
                }
            }
        }
    }

    fun updateDownloadWindowSize(size: Int) {
        viewModelScope.launch {
            container.settings.update(downloadWindowSize = size)
            val status = container.downloads.refreshWindow()
            window.value = WindowUiState(
                targetSize = status.target.size,
                missing = status.missing,
                shortfallGb = status.shortfallBytes / (1024 * 1024 * 1024),
                fitsEverything = status.fitsEverything,
            )
            inWindow.value = status.target.mapTo(HashSet()) { it.episodeId }
            val currentSettings = container.settings.current()
            if (pcOnline.value && currentSettings.autoDownload && status.plan.fetch.isNotEmpty()) {
                DownloadService.start(getApplication())
            }
        }
    }

    fun updateAutoSkipIntro(enabled: Boolean) {
        viewModelScope.launch {
            container.settings.update(autoSkipIntro = enabled)
        }
    }

    fun updateAutoResumeCrossDevice(enabled: Boolean) {
        viewModelScope.launch {
            container.settings.update(autoResumeCrossDevice = enabled)
        }
    }

    fun updateAutoPlayNext(enabled: Boolean) {
        viewModelScope.launch {
            container.settings.update(autoPlayNext = enabled)
        }
    }

    fun suggestedDeviceId(isTablet: Boolean): String = container.settings.suggestedDeviceId(isTablet)

    suspend fun artwork(artworkId: String) = container.artwork.load(artworkId)
}
