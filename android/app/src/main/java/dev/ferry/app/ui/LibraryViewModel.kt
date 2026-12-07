package dev.ferry.app.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.ferry.app.data.DownloadEntity
import dev.ferry.app.data.EpisodeEntity
import dev.ferry.app.data.FerrySettings
import dev.ferry.app.ferry
import dev.ferry.app.sync.SyncScheduler
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

data class ShowGroup(
    val show: String,
    val seasons: List<SeasonGroup>,
)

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
)

data class LibraryUiState(
    val shows: List<ShowGroup> = emptyList(),
    val queueDepth: Int = 0,
    /** Downloads are only offered when the PC answered /health. */
    val pcOnline: Boolean = false,
    val transport: String = "",
    val settings: FerrySettings? = null,
    val busy: Boolean = false,
    val message: String? = null,
)

class LibraryViewModel(app: Application) : AndroidViewModel(app) {
    private val container = app.ferry

    private val pcOnline = MutableStateFlow(false)
    private val message = MutableStateFlow<String?>(null)
    private val busy = MutableStateFlow(false)

    val state: StateFlow<LibraryUiState> = combine(
        container.database.episodes().observeAll(),
        container.database.downloads().observeAll(),
        container.sync.queueDepth,
        container.settings.flow,
        combine(pcOnline, message, busy) { online, msg, working -> Triple(online, msg, working) },
    ) { episodes, downloads, depth, settings, (online, msg, working) ->
        val byId = downloads.associateBy { it.episodeId }
        LibraryUiState(
            shows = group(episodes, byId),
            queueDepth = depth,
            pcOnline = online,
            transport = container.http.status(),
            settings = settings,
            busy = working,
            message = msg,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), LibraryUiState())

    init {
        refresh()
    }

    private fun group(
        episodes: List<EpisodeEntity>,
        downloads: Map<String, DownloadEntity>,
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
                                    .map { EpisodeRow(it, downloads[it.episodeId]) },
                            )
                        },
                )
            }

    fun refresh() {
        viewModelScope.launch {
            busy.value = true
            pcOnline.value = container.agentApi.reachable()
            val flushed = container.sync.flush()
            message.value = when {
                flushed == null -> "Server unreachable — queue kept"
                flushed.pushed > 0 -> "Synced ${flushed.pushed} event(s)"
                else -> null
            }
            busy.value = false
        }
    }

    fun bootstrap() {
        viewModelScope.launch {
            busy.value = true
            message.value = runCatching { "Loaded ${container.sync.bootstrapCatalog()} episode(s)" }
                .getOrElse { "Catalog fetch failed: ${it.message}" }
            busy.value = false
        }
    }

    fun syncNow() {
        SyncScheduler.enqueueNow(getApplication())
        refresh()
    }

    fun download(episodeId: String) {
        viewModelScope.launch { container.downloads.enqueue(episodeId) }
    }

    fun deleteDownload(episodeId: String) {
        viewModelScope.launch { container.downloads.deleteLocal(episodeId) }
    }

    fun toggleWatched(row: EpisodeRow) {
        viewModelScope.launch {
            if (row.episode.watched) container.sync.recordUnwatched(row.episode.episodeId)
            else container.sync.recordWatched(row.episode.episodeId)
        }
    }

    fun pruneWatched() {
        viewModelScope.launch {
            val removed = container.downloads.pruneWatched()
            message.value = "Deleted $removed watched download(s)"
        }
    }

    fun saveSettings(
        serverUrl: String,
        serverToken: String,
        agentUrl: String,
        useTsnet: Boolean,
        authKey: String,
        autoDeleteWatched: Boolean,
    ) {
        viewModelScope.launch {
            container.settings.update(
                serverUrl = serverUrl,
                serverToken = serverToken,
                agentUrl = agentUrl,
                useTsnet = useTsnet,
                tsnetAuthKey = authKey,
                autoDeleteWatched = autoDeleteWatched,
            )
            message.value = "Settings saved"
            refresh()
        }
    }

    fun loginUrl(): String? = container.http.loginUrl()
}
