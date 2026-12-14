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
    /** "series" or "movie" — distinguishes episodic shows from movies and movie franchises. */
    val mediaType: String = "series",
    /** Whether this show participates in the automatic download window. */
    val downloadEnabled: Boolean = true,
) {
    val isMovie: Boolean get() = mediaType == "movie"

    /** Flat list of movies in franchise order (used when [isMovie] is true). */
    val movies: List<EpisodeRow> get() = seasons.flatMap { it.episodes }

    /**
     * True for a movie franchise/collection (e.g. "MCU" with 6 movies, or even 1 movie
     * whose title differs from the franchise folder name). False for a standalone movie
     * where the group holds just that one movie.
     */
    val isMovieCollection: Boolean
        get() = isMovie && (movies.size > 1 || (movies.size == 1 && movies.first().episode.title != show))

    /** Stable UI key distinguishing a series from a movie group even if they share a name. */
    val groupKey: String get() = "$mediaType:$show"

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

    /**
     * Group-level poster for list items and headers.
     *
     * For movie collections, prefer the franchise-level poster carried in `thumbId` when
     * movies also have their own per-movie `posterId`; otherwise fall back to the first
     * available `posterId`.
     */
    val posterId: String?
        get() {
            if (isMovieCollection) {
                val franchisePoster = seasons.firstNotNullOfOrNull { season ->
                    season.episodes.firstNotNullOfOrNull { it.episode.thumbId }
                }
                if (franchisePoster != null) return franchisePoster
            }
            return seasons.firstNotNullOfOrNull { season ->
                season.episodes.firstNotNullOfOrNull { it.episode.posterId }
            }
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
    /** Explicitly chosen for download on this device (e.g. a single movie in a franchise). */
    val isPinned: Boolean = false,
    /** True when the PC media host is reachable on LAN and still holds this file. */
    val canStream: Boolean = false,
) {
    val haveLocal: Boolean get() = download?.state == DownloadState.COMPLETE
    val canPlay: Boolean get() = haveLocal || canStream

    /** True when this item is waiting in the download queue (not yet running or complete). */
    val isPendingDownload: Boolean
        get() = !haveLocal &&
            episode.availableOnPc &&
            download?.state != DownloadState.RUNNING &&
            (download?.state == DownloadState.QUEUED || inWindow)
}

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
    val seriesShows: List<ShowGroup> get() = shows.filterNot { it.isMovie }
    val movieShows: List<ShowGroup> get() = shows.filter { it.isMovie }
    val hasBothMediaTypes: Boolean get() = seriesShows.isNotEmpty() && movieShows.isNotEmpty()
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
            val label = when {
                ep == null -> "Episode"
                ep.isMovie && ep.show != ep.title -> "${ep.show} · ${ep.title}"
                ep.isMovie -> ep.title
                else -> {
                    val seasonCode = ep.season.toString().padStart(2, '0')
                    val epCode = ep.episode.toString().padStart(2, '0')
                    "${ep.show} · S${seasonCode}E${epCode}"
                }
            }
            val effectiveTotal = if (dl.state == DownloadState.COMPLETE) {
                dl.totalBytes
            } else {
                maxOf(dl.totalBytes, ep?.sizeBytes ?: 0L)
            }
            ActiveDownloadUi(
                episodeLabel = label,
                bytesDownloaded = dl.bytesDownloaded,
                totalBytes = effectiveTotal,
                activeCount = activeDownloads.size,
            )
        }
        LibraryUiState(
            shows = group(
                episodes = episodes,
                downloads = byId,
                targets = status.inWindow,
                settings = settings,
                pinnedEpisodes = settings.pinnedEpisodes,
                pcOnline = status.pcOnline,
            ),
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
        settings: FerrySettings,
        pinnedEpisodes: Set<String>,
        pcOnline: Boolean,
    ): List<ShowGroup> =
        episodes
            .groupBy { it.mediaType to it.show }
            .entries
            .sortedWith(compareBy({ it.key.second }, { it.key.first }))
            .map { (key, forShow) ->
                val (mediaType, show) = key
                val enabled = settings.isShowDownloadEnabled(show)
                ShowGroup(
                    show = show,
                    mediaType = mediaType,
                    downloadEnabled = enabled,
                    seasons = forShow
                        .groupBy { it.season }
                        .toSortedMap()
                        .map { (season, inSeason) ->
                            val seasonTitle = if (mediaType == "movie") {
                                null
                            } else {
                                inSeason.firstNotNullOfOrNull {
                                    seasonNameFromRelPath(it.relPath)
                                }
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
                                            isPinned = it.episodeId in pinnedEpisodes,
                                            canStream = pcOnline && it.availableOnPc,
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
    private var refreshJob: kotlinx.coroutines.Job? = null

    private fun applyWindowStatus(status: dev.ferry.app.download.DownloadRepository.WindowStatus) {
        window.value = WindowUiState(
            targetSize = status.target.size,
            missing = status.missing,
            shortfallGb = status.shortfallBytes / (1024 * 1024 * 1024),
            fitsEverything = status.fitsEverything,
        )
        inWindow.value = status.target.mapTo(HashSet()) { it.episodeId }
    }

    fun refresh(retryFailed: Boolean = false) {
        if (!retryFailed && refreshJob?.isActive == true) return
        refreshJob = viewModelScope.launch {
            busy.value = true
            try {
                val flushed = container.sync.flush()
                val settings = container.settings.current()

                val retried = if (retryFailed) container.downloads.retryFailed() else 0
                val status = container.downloads.refreshWindow()
                applyWindowStatus(status)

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
            } finally {
                busy.value = false
            }
        }
    }

    fun syncNow() = refresh(retryFailed = true)

    fun toggleWatched(row: EpisodeRow) {
        viewModelScope.launch {
            if (row.episode.watched) {
                container.sync.recordUnwatched(row.episode.episodeId)
            } else {
                container.sync.recordWatched(row.episode.episodeId)
                container.settings.setEpisodePinned(row.episode.episodeId, false)
            }
            // Watched state is what the window is computed from, so it moves now.
            refresh()
        }
    }

    fun resetProgress(row: EpisodeRow) {
        viewModelScope.launch {
            container.sync.recordResetProgress(row.episode.episodeId)
            refresh()
        }
    }

    /** A per-episode override, kept because it is two lines and occasionally useful. */
    fun deleteDownload(episodeId: String) {
        viewModelScope.launch {
            container.settings.setEpisodePinned(episodeId, false)
            container.downloads.deleteLocal(episodeId)
            val status = container.downloads.refreshWindow()
            applyWindowStatus(status)
            DownloadService.reevaluate(getApplication())
            message.value = "Local copy deleted"
        }
    }

    /**
     * Select or deselect an individual movie/episode for download without enabling
     * Auto-sync for its entire franchise or series.
     */
    fun setEpisodeSelectedForDownload(row: EpisodeRow, selected: Boolean) {
        viewModelScope.launch {
            val id = row.episode.episodeId
            container.settings.setEpisodePinned(id, selected)
            if (!selected) {
                container.downloads.clearPriority(id)
                if (row.episode.isMovie && row.showDownloadEnabled) {
                    container.settings.setShowAutoDownload(row.episode.show, false)
                }
                if (!row.showDownloadEnabled || row.episode.isMovie) {
                    container.downloads.deleteLocal(id)
                }
            }
            val status = container.downloads.refreshWindow()
            applyWindowStatus(status)
            if (selected) {
                val settings = container.settings.current()
                val reachable = if (pcOnline.value) {
                    true
                } else if (settings.agentUrl.isNotBlank()) {
                    container.agentApi.reachable().also { pcOnline.value = it }
                } else {
                    false
                }
                if (reachable && status.plan.fetch.any { it.episodeId == id }) {
                    DownloadService.start(getApplication())
                    message.value = "Queued ${row.episode.title}"
                } else if (!reachable) {
                    message.value = "Queued ${row.episode.title} — will download when PC is online"
                }
            } else {
                DownloadService.reevaluate(getApplication())
                message.value = "Removed ${row.episode.title} from downloads"
            }
        }
    }

    /** Queue every unwatched, non-downloaded movie in a franchise (or standalone movie). */
    fun downloadAllMovies(group: ShowGroup) {
        viewModelScope.launch {
            val targets = group.movies.filter {
                it.download?.state != DownloadState.COMPLETE &&
                    it.episode.availableOnPc &&
                    !it.episode.watched
            }
            if (targets.isEmpty()) return@launch
            for (row in targets) {
                container.settings.setEpisodePinned(row.episode.episodeId, true)
            }
            val status = container.downloads.refreshWindow()
            applyWindowStatus(status)
            val settings = container.settings.current()
            val reachable = if (pcOnline.value) {
                true
            } else if (settings.agentUrl.isNotBlank()) {
                container.agentApi.reachable().also { pcOnline.value = it }
            } else {
                false
            }
            val count = targets.size
            val word = if (count == 1) "movie" else "movies"
            if (reachable && status.plan.fetch.isNotEmpty()) {
                DownloadService.start(getApplication())
                message.value = "Queued $count $word in ${group.show}"
            } else if (!reachable) {
                message.value = "Queued $count $word — will download when PC is online"
            }
        }
    }

    /** Cancel all pending/active downloads for a movie or movie franchise. */
    fun cancelAllMovieDownloads(group: ShowGroup) {
        viewModelScope.launch {
            if (group.downloadEnabled) {
                container.settings.setShowAutoDownload(group.show, false)
            }
            for (row in group.movies) {
                if (row.download?.state != DownloadState.COMPLETE) {
                    val id = row.episode.episodeId
                    container.settings.setEpisodePinned(id, false)
                    container.downloads.clearPriority(id)
                    container.downloads.deleteLocal(id)
                }
            }
            val status = container.downloads.refreshWindow()
            applyWindowStatus(status)
            DownloadService.reevaluate(getApplication())
            message.value = "Cancelled downloads for ${group.show}"
        }
    }

    /**
     * Move an episode or movie to the very front of the download queue and yield any
     * currently running transfer so this item starts downloading immediately.
     */
    fun prioritizeDownload(row: EpisodeRow) {
        viewModelScope.launch {
            val id = row.episode.episodeId
            if (!row.inWindow) {
                container.settings.setEpisodePinned(id, true)
            }
            container.downloads.prioritize(id)
            val status = container.downloads.refreshWindow()
            applyWindowStatus(status)

            val settings = container.settings.current()
            val reachable = if (pcOnline.value) {
                true
            } else if (settings.agentUrl.isNotBlank()) {
                container.agentApi.reachable().also { pcOnline.value = it }
            } else {
                false
            }
            if (reachable && status.plan.fetch.isNotEmpty()) {
                DownloadService.prioritize(getApplication())
                message.value = "Prioritized ${row.episode.title}"
            } else if (!reachable) {
                message.value = "Prioritized ${row.episode.title} — will download first when PC is online"
            }
        }
    }

    /** Opt a single series in or out of the automatic download window. */
    fun toggleShowDownload(show: String, enabled: Boolean) {
        viewModelScope.launch {
            container.settings.setShowAutoDownload(show, enabled)
            val currentSettings = container.settings.current()
            val status = container.downloads.refreshWindow()
            applyWindowStatus(status)
            if (enabled && pcOnline.value && currentSettings.autoDownload && status.plan.fetch.isNotEmpty()) {
                DownloadService.start(getApplication())
            } else if (!enabled) {
                DownloadService.reevaluate(getApplication())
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
            val status = container.downloads.refreshWindow()
            applyWindowStatus(status)
            if (enabled && pcOnline.value && status.plan.fetch.isNotEmpty()) {
                DownloadService.start(getApplication())
            }
        }
    }

    fun updateDownloadWindowSize(size: Int) {
        viewModelScope.launch {
            container.settings.update(downloadWindowSize = size)
            val status = container.downloads.refreshWindow()
            applyWindowStatus(status)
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
