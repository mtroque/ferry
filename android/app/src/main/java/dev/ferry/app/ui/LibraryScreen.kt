package dev.ferry.app.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.VerticalDivider
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.ferry.app.data.DownloadState
import dev.ferry.app.data.SettingsStore
import dev.ferry.app.download.DownloadWindow
import dev.ferry.app.player.PlayerActivity
import java.util.Locale

internal val MEDIUM_WIDTH: Dp = 600.dp

@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
fun FerryApp(state: LibraryUiState, viewModel: LibraryViewModel) {
    var showSettings by remember { mutableStateOf(false) }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            Column {
                TopAppBar(
                    title = {
                        Text(
                            text = if (showSettings) "Settings" else "Ferry",
                            fontWeight = FontWeight.SemiBold,
                        )
                    },
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.surface,
                        titleContentColor = MaterialTheme.colorScheme.onSurface,
                    ),
                    actions = {
                        IconButton(onClick = { showSettings = !showSettings }) {
                            Icon(
                                imageVector = if (showSettings) UiIcons.VideoLibrary else UiIcons.Settings,
                                contentDescription = if (showSettings) "Library" else "Settings",
                                tint = MaterialTheme.colorScheme.onSurface,
                            )
                        }
                    },
                )
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            }
        },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            if (!showSettings) {
                if (state.busy && state.enrolled) {
                    SyncingBanner()
                }
                state.activeDownload?.let { active ->
                    ActiveDownloadBanner(active)
                }
            }
            state.message?.let {
                Surface(
                    color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.55f),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = it,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onPrimaryContainer,
                    )
                }
            }
            when {
                showSettings -> SettingsScreen(state, viewModel)
                !state.enrolled -> EnrollScreen(state, viewModel)
                else -> AdaptiveLibrary(state, viewModel)
            }
        }
    }
}

@Composable
private fun SyncingBanner() {
    Surface(
        color = MaterialTheme.colorScheme.surface,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = UiIcons.Sync,
                    contentDescription = "Syncing",
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = "Syncing…",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
            LinearProgressIndicator(
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            )
        }
    }
    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
}

@Composable
private fun ActiveDownloadBanner(active: ActiveDownloadUi) {
    Surface(
        color = MaterialTheme.colorScheme.surface,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.weight(1f).padding(end = 12.dp),
                ) {
                    Icon(
                        imageVector = UiIcons.Downloading,
                        contentDescription = "Downloading",
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = "Downloading ${active.episodeLabel}",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                val doneMb = active.bytesDownloaded / (1024 * 1024)
                val totalMb = (active.totalBytes / (1024 * 1024)).coerceAtLeast(1)
                val suffix = if (active.activeCount > 1) " · ${active.activeCount} left" else ""
                Text(
                    text = if (active.totalBytes > 0) "$doneMb / $totalMb MB$suffix" else "Starting…",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.secondary,
                )
            }
            if (active.totalBytes > 0) {
                LinearProgressIndicator(
                    progress = { (active.bytesDownloaded.toFloat() / active.totalBytes).coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                )
            }
        }
    }
    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
}

private enum class LibraryFilter(val label: String) {
    ALL("All"),
    SERIES("Series"),
    MOVIES("Movies"),
}

@Composable
private fun LibraryFilterBar(
    selected: LibraryFilter,
    seriesCount: Int,
    moviesCount: Int,
    onSelect: (LibraryFilter) -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        LibraryFilter.entries.forEach { filter ->
            val label = when (filter) {
                LibraryFilter.ALL -> "All"
                LibraryFilter.SERIES -> "Series ($seriesCount)"
                LibraryFilter.MOVIES -> "Movies ($moviesCount)"
            }
            FilterChip(
                selected = selected == filter,
                onClick = { onSelect(filter) },
                label = {
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelMedium,
                    )
                },
            )
        }
    }
}

@Composable
private fun LibrarySectionHeader(
    title: String,
    icon: ImageVector,
    count: Int,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.primary,
            modifier = Modifier.size(18.dp),
        )
        Text(
            text = title,
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.SemiBold,
            color = MaterialTheme.colorScheme.onSurface,
        )
        Text(
            text = "$count",
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
private fun AdaptiveLibrary(state: LibraryUiState, viewModel: LibraryViewModel) {
    // Keep pull-down-to-refresh gesture support while suppressing the floating circular
    // spinner — sync status is shown in the top SyncingBanner bar instead.
    PullToRefreshBox(
        isRefreshing = state.busy,
        onRefresh = { viewModel.syncNow() },
        indicator = {},
        modifier = Modifier.fillMaxSize(),
    ) {
        if (state.shows.isEmpty()) {
            Column(
                Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(24.dp),
                verticalArrangement = Arrangement.Center,
            ) {
                Text("No media yet.", style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.height(8.dp))
                Text(
                    "The catalog comes from the server, so it fills in as soon as the PC has " +
                        "run a scan — pull down to refresh at any time.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            return@PullToRefreshBox
        }

        var filter by remember { mutableStateOf(LibraryFilter.ALL) }
        val activeFilter = if (state.hasBothMediaTypes) filter else LibraryFilter.ALL
        val visibleShows = when (activeFilter) {
            LibraryFilter.ALL -> state.shows
            LibraryFilter.SERIES -> state.seriesShows
            LibraryFilter.MOVIES -> state.movieShows
        }

        var selectedKey by remember(visibleShows.size, activeFilter) {
            mutableStateOf(visibleShows.firstOrNull()?.groupKey)
        }

        Column(Modifier.fillMaxSize()) {
            if (state.hasBothMediaTypes) {
                LibraryFilterBar(
                    selected = activeFilter,
                    seriesCount = state.seriesShows.size,
                    moviesCount = state.movieShows.size,
                    onSelect = { filter = it },
                )
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            }

            BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
                if (maxWidth < MEDIUM_WIDTH) {
                    SinglePaneLibrary(
                        state = state,
                        filter = activeFilter,
                        viewModel = viewModel,
                    )
                } else {
                    Row(Modifier.fillMaxSize()) {
                        ShowList(
                            shows = visibleShows,
                            showSectionHeaders = activeFilter == LibraryFilter.ALL && state.hasBothMediaTypes,
                            selected = selectedKey,
                            onSelect = { selectedKey = it },
                            viewModel = viewModel,
                            modifier = Modifier.width(320.dp).fillMaxHeight(),
                        )
                        VerticalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        val selectedShow =
                            visibleShows.firstOrNull { it.groupKey == selectedKey }
                                ?: visibleShows.firstOrNull()
                        if (selectedShow != null) {
                            ShowDetail(
                                show = selectedShow,
                                viewModel = viewModel,
                                modifier = Modifier.weight(1f).fillMaxHeight(),
                            )
                        }
                    }
                }
            }
        }
    }
}

/**
 * Formats the next-episode label on the main series card:
 * uses the season/arc name when available (e.g. `"Enies Lobby · E19"`),
 * falling back to `"S19E19"`.
 */
private fun nextEpisodeLabel(show: ShowGroup, next: EpisodeRow): String {
    val epCode = "E${next.episode.episode.toString().padStart(2, '0')}"
    val seasonName = show.nextUpSeason?.title
    return if (!seasonName.isNullOrBlank()) {
        "$seasonName · $epCode"
    } else {
        "S${next.episode.season.toString().padStart(2, '0')}$epCode"
    }
}

private fun formatDuration(durationMs: Long?): String? {
    if (durationMs == null || durationMs <= 0L) return null
    val totalMinutes = (durationMs / 60_000L).coerceAtLeast(1L)
    val hours = totalMinutes / 60L
    val minutes = totalMinutes % 60L
    return if (hours > 0L) {
        String.format(Locale.US, "%dh %02dm", hours, minutes)
    } else {
        "${minutes}m"
    }
}

private fun formatSize(sizeBytes: Long): String {
    if (sizeBytes <= 0L) return "0 MB"
    val mb = sizeBytes / (1024.0 * 1024.0)
    return if (mb >= 1024.0) {
        String.format(Locale.US, "%.1f GB", mb / 1024.0)
    } else {
        "${mb.toLong().coerceAtLeast(1L)} MB"
    }
}

@Composable
private fun SinglePaneLibrary(
    state: LibraryUiState,
    filter: LibraryFilter,
    viewModel: LibraryViewModel,
) {
    val context = LocalContext.current
    var expandedShows by remember { mutableStateOf(emptySet<String>()) }
    var collapsedFranchises by remember { mutableStateOf(emptySet<String>()) }
    var expandedWatched by remember { mutableStateOf(emptySet<String>()) }

    val seriesList = if (filter == LibraryFilter.MOVIES) emptyList() else state.seriesShows
    val movieList = if (filter == LibraryFilter.SERIES) emptyList() else state.movieShows
    val showHeaders = filter == LibraryFilter.ALL && state.hasBothMediaTypes

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (showHeaders && seriesList.isNotEmpty()) {
            item(key = "section-series") {
                LibrarySectionHeader(
                    title = "Series",
                    icon = UiIcons.Tv,
                    count = seriesList.size,
                )
            }
        }

        items(seriesList, key = { it.groupKey }) { show ->
            val isShowExpanded = show.groupKey in expandedShows
            SeriesCard(
                show = show,
                isExpanded = isShowExpanded,
                expandedWatched = expandedWatched,
                onToggleExpand = {
                    expandedShows = if (isShowExpanded) {
                        expandedShows - show.groupKey
                    } else {
                        expandedShows + show.groupKey
                    }
                },
                onToggleWatched = { seasonKey ->
                    expandedWatched = if (seasonKey in expandedWatched) {
                        expandedWatched - seasonKey
                    } else {
                        expandedWatched + seasonKey
                    }
                },
                viewModel = viewModel,
                onPlayEpisode = { episodeId ->
                    context.startActivity(PlayerActivity.intent(context, episodeId))
                },
            )
        }

        if (showHeaders && movieList.isNotEmpty()) {
            item(key = "section-movies") {
                LibrarySectionHeader(
                    title = "Movies",
                    icon = UiIcons.Movie,
                    count = movieList.size,
                    modifier = Modifier.padding(top = if (seriesList.isNotEmpty()) 4.dp else 0.dp),
                )
            }
        }

        items(movieList, key = { it.groupKey }) { group ->
            if (group.isMovieCollection) {
                val isExpanded = group.groupKey !in collapsedFranchises
                val watchedKey = "${group.groupKey}-watched"
                val isWatchedExpanded = watchedKey in expandedWatched
                MovieFranchiseCard(
                    group = group,
                    isExpanded = isExpanded,
                    isWatchedExpanded = isWatchedExpanded,
                    onToggleExpand = {
                        collapsedFranchises = if (isExpanded) {
                            collapsedFranchises + group.groupKey
                        } else {
                            collapsedFranchises - group.groupKey
                        }
                    },
                    onToggleWatched = {
                        expandedWatched = if (isWatchedExpanded) {
                            expandedWatched - watchedKey
                        } else {
                            expandedWatched + watchedKey
                        }
                    },
                    viewModel = viewModel,
                    onPlayMovie = { episodeId ->
                        context.startActivity(PlayerActivity.intent(context, episodeId))
                    },
                )
            } else {
                val movie = group.movies.firstOrNull()
                if (movie != null) {
                    StandaloneMovieCard(
                        group = group,
                        movie = movie,
                        viewModel = viewModel,
                        onPlay = {
                            context.startActivity(
                                PlayerActivity.intent(context, movie.episode.episodeId),
                            )
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun SeriesCard(
    show: ShowGroup,
    isExpanded: Boolean,
    expandedWatched: Set<String>,
    onToggleExpand: () -> Unit,
    onToggleWatched: (String) -> Unit,
    viewModel: LibraryViewModel,
    onPlayEpisode: (String) -> Unit,
) {
    val next = show.nextUp
    val nextCanPlay = next?.canPlay == true

    // One unified card containing the series header AND its expanded seasons/episodes.
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surface,
        ),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column {
            // Clickable series summary header
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onToggleExpand)
                    .padding(16.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.Top,
                ) {
                    Poster(show.posterId, viewModel, Modifier.width(84.dp))
                    Column(
                        Modifier
                            .weight(1f)
                            .padding(start = 16.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.Top,
                        ) {
                            Text(
                                text = show.show,
                                style = MaterialTheme.typography.titleLarge,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f).padding(end = 8.dp),
                            )
                            Icon(
                                imageVector = if (isExpanded) {
                                    UiIcons.ExpandLess
                                } else {
                                    UiIcons.ExpandMore
                                },
                                contentDescription = if (isExpanded) {
                                    "Collapse episodes"
                                } else {
                                    "Expand episodes"
                                },
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }

                        Text(
                            text = "${show.watchedCount} / ${show.episodeCount} watched",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(top = 2.dp),
                        )

                        Spacer(Modifier.height(10.dp))

                        if (next != null) {
                            Text(
                                text = nextEpisodeLabel(show, next),
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = MaterialTheme.colorScheme.primary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = next.episode.title,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.Medium,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.padding(top = 2.dp),
                            )
                            val duration = next.episode.durationMs ?: 0L
                            if (duration > 0L && next.episode.positionMs > 0L) {
                                LinearProgressIndicator(
                                    progress = {
                                        (next.episode.positionMs.toFloat() / duration)
                                            .coerceIn(0f, 1f)
                                    },
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(top = 8.dp),
                                )
                            }
                        } else {
                            Text(
                                text = "All episodes watched",
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }

                Spacer(Modifier.height(14.dp))
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                Spacer(Modifier.height(10.dp))

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (next != null) {
                        PrimaryPlayResumeButton(
                            hasStarted = show.hasStarted,
                            haveLocal = nextCanPlay,
                            onClick = { onPlayEpisode(next.episode.episodeId) },
                        )
                    } else {
                        Spacer(Modifier.width(1.dp))
                    }

                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = if (show.downloadEnabled) "Auto-sync" else "Sync off",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Switch(
                            checked = show.downloadEnabled,
                            onCheckedChange = {
                                viewModel.toggleShowDownload(show.show, it)
                            },
                        )
                    }
                }
            }

            // Unified expanded content inside the same card
            if (isExpanded) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(MaterialTheme.colorScheme.surfaceContainerLow),
                ) {
                    show.seasons.forEachIndexed { seasonIdx, season ->
                        val seasonKey = "${show.groupKey}-${season.season}"
                        val watchedEpisodes = season.episodes.filter { it.episode.watched }
                        val unwatchedEpisodes =
                            season.episodes.filterNot { it.episode.watched }
                        val isWatchedExpanded = seasonKey in expandedWatched

                        if (seasonIdx > 0) {
                            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        }

                        SeasonSectionContent(
                            season = season,
                            watchedEpisodes = watchedEpisodes,
                            unwatchedEpisodes = unwatchedEpisodes,
                            isWatchedExpanded = isWatchedExpanded,
                            onToggleWatched = { onToggleWatched(seasonKey) },
                            viewModel = viewModel,
                            onPlayEpisode = onPlayEpisode,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun StandaloneMovieCard(
    group: ShowGroup,
    movie: EpisodeRow,
    viewModel: LibraryViewModel,
    onPlay: () -> Unit,
) {
    val episode = movie.episode
    val download = movie.download
    val haveLocal = movie.haveLocal
    val canPlay = movie.canPlay
    val status = episodeStatusVisual(movie)
    var menuExpanded by remember { mutableStateOf(false) }

    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surface,
        ),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.Top,
            ) {
                Poster(episode.posterId, viewModel, Modifier.width(84.dp))
                Column(
                    Modifier
                        .weight(1f)
                        .padding(start = 16.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.Top,
                    ) {
                        Text(
                            text = episode.title,
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f).padding(end = 4.dp),
                        )
                        Box {
                            IconButton(
                                onClick = { menuExpanded = true },
                                modifier = Modifier.size(32.dp),
                            ) {
                                Icon(
                                    imageVector = UiIcons.MoreHoriz,
                                    contentDescription = "Movie options",
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            DropdownMenu(
                                expanded = menuExpanded,
                                onDismissRequest = { menuExpanded = false },
                            ) {
                                if (canPlay) {
                                    DropdownMenuItem(
                                        text = {
                                            Text(
                                                if (episode.positionMs > 0 && !episode.watched) "Resume"
                                                else "Play",
                                            )
                                        },
                                        onClick = {
                                            menuExpanded = false
                                            onPlay()
                                        },
                                    )
                                }
                                if (!haveLocal && episode.availableOnPc && !episode.watched && !movie.inWindow) {
                                    DropdownMenuItem(
                                        text = { Text("Download") },
                                        onClick = {
                                            menuExpanded = false
                                            viewModel.setEpisodeSelectedForDownload(movie, true)
                                        },
                                    )
                                }
                                if (movie.isPendingDownload) {
                                    DropdownMenuItem(
                                        text = { Text("Prioritize download") },
                                        onClick = {
                                            menuExpanded = false
                                            viewModel.prioritizeDownload(movie)
                                        },
                                    )
                                }
                                if (movie.isPinned && !haveLocal) {
                                    DropdownMenuItem(
                                        text = { Text("Cancel download") },
                                        onClick = {
                                            menuExpanded = false
                                            viewModel.setEpisodeSelectedForDownload(movie, false)
                                        },
                                    )
                                }
                                DropdownMenuItem(
                                    text = { Text(if (episode.watched) "Mark unwatched" else "Mark watched") },
                                    onClick = {
                                        menuExpanded = false
                                        viewModel.toggleWatched(movie)
                                    },
                                )
                                if (episode.positionMs > 0L && !episode.watched) {
                                    DropdownMenuItem(
                                        text = { Text("Reset progress") },
                                        onClick = {
                                            menuExpanded = false
                                            viewModel.resetProgress(movie)
                                        },
                                    )
                                }
                                if (haveLocal) {
                                    DropdownMenuItem(
                                        text = { Text("Remove local copy") },
                                        onClick = {
                                            menuExpanded = false
                                            viewModel.deleteDownload(episode.episodeId)
                                        },
                                    )
                                }
                            }
                        }
                    }

                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        modifier = Modifier.padding(top = 6.dp),
                    ) {
                        Icon(
                            imageVector = status.icon,
                            contentDescription = status.contentDescription,
                            tint = status.tint,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = status.detailText,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (episode.watched) {
                            Icon(
                                imageVector = UiIcons.Check,
                                contentDescription = "Watched",
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }

                    val duration = episode.durationMs ?: 0L
                    if (duration > 0L && episode.positionMs > 0L && !episode.watched) {
                        LinearProgressIndicator(
                            progress = { (episode.positionMs.toFloat() / duration).coerceIn(0f, 1f) },
                            modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                        )
                    }
                    if (download != null && download.state == DownloadState.RUNNING && download.totalBytes > 0) {
                        LinearProgressIndicator(
                            progress = {
                                (download.bytesDownloaded.toFloat() / download.totalBytes).coerceIn(0f, 1f)
                            },
                            modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                        )
                    }
                }
            }

            Spacer(Modifier.height(14.dp))
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Spacer(Modifier.height(10.dp))

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (canPlay) {
                    PrimaryPlayResumeButton(
                        hasStarted = episode.positionMs > 0L && !episode.watched,
                        haveLocal = true,
                        onClick = onPlay,
                    )
                }
                if (!haveLocal) {
                    when {
                        movie.inWindow -> OutlinedButton(
                            onClick = { viewModel.setEpisodeSelectedForDownload(movie, false) },
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                        ) {
                            Text("Cancel download", style = MaterialTheme.typography.labelLarge)
                        }
                        episode.availableOnPc && !episode.watched -> FilledTonalButton(
                            onClick = { viewModel.setEpisodeSelectedForDownload(movie, true) },
                            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                        ) {
                            Icon(
                                imageVector = UiIcons.Downloading,
                                contentDescription = null,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(Modifier.width(6.dp))
                            Text("Download", style = MaterialTheme.typography.labelLarge)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun MovieFranchiseCard(
    group: ShowGroup,
    isExpanded: Boolean,
    isWatchedExpanded: Boolean,
    onToggleExpand: () -> Unit,
    onToggleWatched: () -> Unit,
    viewModel: LibraryViewModel,
    onPlayMovie: (String) -> Unit,
) {
    val movies = group.movies
    val watchedMovies = movies.filter { it.episode.watched }
    val unwatchedMovies = movies.filterNot { it.episode.watched }
    val movieWord = if (movies.size == 1) "movie" else "movies"
    val subtitle = if (group.watchedCount > 0) {
        "${movies.size} $movieWord · ${group.watchedCount} watched"
    } else {
        "${movies.size} $movieWord"
    }

    // Unlike series, movie franchises do NOT collapse down to a single "Play next" button:
    // the card opens expanded by default and gives every movie its own direct play action.
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surface,
        ),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onToggleExpand)
                    .padding(16.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Poster(group.posterId, viewModel, Modifier.width(64.dp))
                    Column(
                        Modifier
                            .weight(1f)
                            .padding(start = 14.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = group.show,
                                style = MaterialTheme.typography.titleLarge,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f).padding(end = 8.dp),
                            )
                            Icon(
                                imageVector = if (isExpanded) {
                                    UiIcons.ExpandLess
                                } else {
                                    UiIcons.ExpandMore
                                },
                                contentDescription = if (isExpanded) {
                                    "Collapse movies"
                                } else {
                                    "Expand movies"
                                },
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.padding(top = 4.dp),
                        ) {
                            Icon(
                                imageVector = UiIcons.Movie,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(14.dp),
                            )
                            Text(
                                text = subtitle,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }

                val downloadableCount = movies.count {
                    it.download?.state != DownloadState.COMPLETE &&
                        it.episode.availableOnPc &&
                        !it.episode.watched &&
                        !it.inWindow
                }
                val activeCount = movies.count {
                    it.download?.state != DownloadState.COMPLETE && it.inWindow
                }
                if (downloadableCount > 0 || activeCount > 0) {
                    Spacer(Modifier.height(10.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (downloadableCount > 0) {
                            FilledTonalButton(
                                onClick = { viewModel.downloadAllMovies(group) },
                                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                                modifier = Modifier.height(34.dp),
                            ) {
                                Icon(
                                    imageVector = UiIcons.Downloading,
                                    contentDescription = null,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(Modifier.width(6.dp))
                                Text("Download all", style = MaterialTheme.typography.labelMedium)
                            }
                        } else {
                            OutlinedButton(
                                onClick = { viewModel.cancelAllMovieDownloads(group) },
                                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                                modifier = Modifier.height(34.dp),
                            ) {
                                Text("Cancel downloads", style = MaterialTheme.typography.labelMedium)
                            }
                        }
                    }
                }
            }

            if (isExpanded) {
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                MovieCollectionContent(
                    watchedMovies = watchedMovies,
                    unwatchedMovies = unwatchedMovies,
                    isWatchedExpanded = isWatchedExpanded,
                    onToggleWatched = onToggleWatched,
                    viewModel = viewModel,
                    onPlayMovie = onPlayMovie,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(MaterialTheme.colorScheme.surfaceContainerLow),
                )
            }
        }
    }
}

@Composable
private fun MovieCollectionContent(
    watchedMovies: List<EpisodeRow>,
    unwatchedMovies: List<EpisodeRow>,
    isWatchedExpanded: Boolean,
    onToggleWatched: () -> Unit,
    viewModel: LibraryViewModel,
    onPlayMovie: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier) {
        if (watchedMovies.isNotEmpty()) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                Column(Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(onClick = onToggleWatched)
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = if (isWatchedExpanded) {
                                    UiIcons.ExpandLess
                                } else {
                                    UiIcons.ExpandMore
                                },
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(18.dp),
                            )
                            Text(
                                text = "Watched movies (${watchedMovies.size})",
                                style = MaterialTheme.typography.labelLarge,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Text(
                            text = if (isWatchedExpanded) "Hide" else "Show",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }

                    if (isWatchedExpanded) {
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        watchedMovies.forEachIndexed { idx, row ->
                            if (idx > 0) {
                                HorizontalDivider(
                                    color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f),
                                    modifier = Modifier.padding(horizontal = 14.dp),
                                )
                            }
                            MovieRowItem(
                                row = row,
                                viewModel = viewModel,
                                onPlay = { onPlayMovie(row.episode.episodeId) },
                            )
                        }
                    }
                }
            }
        }

        unwatchedMovies.forEachIndexed { idx, row ->
            if (idx > 0 || watchedMovies.isNotEmpty()) {
                HorizontalDivider(
                    color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f),
                    modifier = Modifier.padding(horizontal = 16.dp),
                )
            }
            MovieRowItem(
                row = row,
                viewModel = viewModel,
                onPlay = { onPlayMovie(row.episode.episodeId) },
            )
        }
        Spacer(Modifier.height(4.dp))
    }
}

@Composable
private fun MovieRowItem(
    row: EpisodeRow,
    viewModel: LibraryViewModel,
    onPlay: () -> Unit,
) {
    val episode = row.episode
    val download = row.download
    val haveLocal = row.haveLocal
    val canPlay = row.canPlay
    var menuExpanded by remember { mutableStateOf(false) }
    val status = episodeStatusVisual(row)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = canPlay, onClick = onPlay)
            .padding(horizontal = 14.dp, vertical = 10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Poster(episode.posterId, viewModel, Modifier.width(42.dp))
            Column(
                Modifier
                    .weight(1f)
                    .padding(horizontal = 12.dp),
            ) {
                Text(
                    text = episode.title,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = if (episode.watched) {
                        MaterialTheme.colorScheme.onSurface.copy(alpha = 0.72f)
                    } else {
                        MaterialTheme.colorScheme.onSurface
                    },
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.padding(top = 4.dp),
                ) {
                    Icon(
                        imageVector = status.icon,
                        contentDescription = status.contentDescription,
                        tint = status.tint,
                        modifier = Modifier.size(15.dp),
                    )
                    Text(
                        text = status.detailText,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            if (haveLocal) {
                FilledTonalButton(
                    onClick = onPlay,
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    modifier = Modifier.height(34.dp),
                ) {
                    Icon(
                        imageVector = UiIcons.PlayArrow,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        text = if (episode.positionMs > 0 && !episode.watched) "Resume" else "Play",
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            } else {
                if (canPlay) {
                    FilledTonalIconButton(
                        onClick = onPlay,
                        modifier = Modifier.padding(end = 6.dp).size(34.dp),
                    ) {
                        Icon(
                            imageVector = UiIcons.PlayArrow,
                            contentDescription = if (episode.positionMs > 0 && !episode.watched) "Resume" else "Play",
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
                if (episode.watched) {
                    Icon(
                        imageVector = UiIcons.Check,
                        contentDescription = "Watched",
                        tint = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.padding(horizontal = 4.dp).size(18.dp),
                    )
                } else if (episode.availableOnPc && !row.inWindow) {
                    OutlinedButton(
                        onClick = { viewModel.setEpisodeSelectedForDownload(row, true) },
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier.height(34.dp),
                    ) {
                        Icon(
                            imageVector = UiIcons.Downloading,
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = "Download",
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                }
            }

            Box {
                IconButton(
                    onClick = { menuExpanded = true },
                    modifier = Modifier.size(34.dp),
                ) {
                    Icon(
                        imageVector = UiIcons.MoreHoriz,
                        contentDescription = "Movie options",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                DropdownMenu(
                    expanded = menuExpanded,
                    onDismissRequest = { menuExpanded = false },
                ) {
                    if (canPlay) {
                        DropdownMenuItem(
                            text = {
                                Text(
                                    if (episode.positionMs > 0 && !episode.watched) "Resume"
                                    else "Play",
                                )
                            },
                            onClick = {
                                menuExpanded = false
                                onPlay()
                            },
                        )
                    }
                    if (!haveLocal && episode.availableOnPc && !episode.watched && !row.inWindow) {
                        DropdownMenuItem(
                            text = { Text("Download") },
                            onClick = {
                                menuExpanded = false
                                viewModel.setEpisodeSelectedForDownload(row, true)
                            },
                        )
                    }
                    if (row.isPendingDownload) {
                        DropdownMenuItem(
                            text = { Text("Prioritize download") },
                            onClick = {
                                menuExpanded = false
                                viewModel.prioritizeDownload(row)
                            },
                        )
                    }
                    if (row.isPinned && !haveLocal) {
                        DropdownMenuItem(
                            text = { Text("Cancel download") },
                            onClick = {
                                menuExpanded = false
                                viewModel.setEpisodeSelectedForDownload(row, false)
                            },
                        )
                    }
                    DropdownMenuItem(
                        text = { Text(if (episode.watched) "Mark unwatched" else "Mark watched") },
                        onClick = {
                            menuExpanded = false
                            viewModel.toggleWatched(row)
                        },
                    )
                    if (episode.positionMs > 0L && !episode.watched) {
                        DropdownMenuItem(
                            text = { Text("Reset progress") },
                            onClick = {
                                menuExpanded = false
                                viewModel.resetProgress(row)
                            },
                        )
                    }
                    if (haveLocal) {
                        DropdownMenuItem(
                            text = { Text("Remove local copy") },
                            onClick = {
                                menuExpanded = false
                                viewModel.deleteDownload(episode.episodeId)
                            },
                        )
                    }
                }
            }
        }

        val duration = episode.durationMs ?: 0
        if (duration > 0 && episode.positionMs > 0 && !episode.watched) {
            LinearProgressIndicator(
                progress = { (episode.positionMs.toFloat() / duration).coerceIn(0f, 1f) },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 54.dp, top = 8.dp),
            )
        }
        if (download != null && download.state == DownloadState.RUNNING && download.totalBytes > 0) {
            LinearProgressIndicator(
                progress = {
                    (download.bytesDownloaded.toFloat() / download.totalBytes).coerceIn(0f, 1f)
                },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 54.dp, top = 8.dp),
            )
        }
    }
}

@Composable
private fun PrimaryPlayResumeButton(
    hasStarted: Boolean,
    haveLocal: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Button(
        onClick = onClick,
        enabled = haveLocal,
        modifier = modifier,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
    ) {
        if (haveLocal) {
            Icon(
                imageVector = UiIcons.PlayArrow,
                contentDescription = null,
                modifier = Modifier.size(18.dp),
            )
            Spacer(Modifier.width(6.dp))
            Text(
                text = if (hasStarted) "Resume" else "Play",
                style = MaterialTheme.typography.labelLarge,
            )
        } else {
            Text(
                text = "Not downloaded",
                style = MaterialTheme.typography.labelLarge,
            )
        }
    }
}

/**
 * Shared season block rendered inside a unified container (both inside an expanded
 * phone series card and inside a tablet season card).
 */
@Composable
private fun SeasonSectionContent(
    season: SeasonGroup,
    watchedEpisodes: List<EpisodeRow>,
    unwatchedEpisodes: List<EpisodeRow>,
    isWatchedExpanded: Boolean,
    onToggleWatched: () -> Unit,
    viewModel: LibraryViewModel,
    onPlayEpisode: (String) -> Unit,
) {
    Column(Modifier.fillMaxWidth()) {
        // Season header using the season name when available
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = season.displayName,
                style = MaterialTheme.typography.titleSmall,
                color = MaterialTheme.colorScheme.onSurface,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(end = 8.dp),
            )
            Text(
                text = "${season.watchedCount}/${season.episodes.size} watched" +
                    if (season.allWatched) " · Cleanable" else "",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        // Unified collapsible "Watched episodes" container
        if (watchedEpisodes.isNotEmpty()) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp),
            ) {
                Column(Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(onClick = onToggleWatched)
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = if (isWatchedExpanded) {
                                    UiIcons.ExpandLess
                                } else {
                                    UiIcons.ExpandMore
                                },
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(18.dp),
                            )
                            Text(
                                text = "Watched episodes (${watchedEpisodes.size})",
                                style = MaterialTheme.typography.labelLarge,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Text(
                            text = if (isWatchedExpanded) "Hide" else "Show",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }

                    if (isWatchedExpanded) {
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        watchedEpisodes.forEachIndexed { idx, row ->
                            if (idx > 0) {
                                HorizontalDivider(
                                    color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f),
                                    modifier = Modifier.padding(horizontal = 14.dp),
                                )
                            }
                            EpisodeRowItem(
                                row = row,
                                viewModel = viewModel,
                                onPlay = { onPlayEpisode(row.episode.episodeId) },
                            )
                        }
                    }
                }
            }
        }

        // Unwatched episodes directly inside the container
        unwatchedEpisodes.forEachIndexed { idx, row ->
            if (idx > 0 || watchedEpisodes.isNotEmpty()) {
                HorizontalDivider(
                    color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.55f),
                    modifier = Modifier.padding(horizontal = 16.dp),
                )
            }
            EpisodeRowItem(
                row = row,
                viewModel = viewModel,
                onPlay = { onPlayEpisode(row.episode.episodeId) },
            )
        }
        Spacer(Modifier.height(4.dp))
    }
}

@Composable
private fun ShowList(
    shows: List<ShowGroup>,
    showSectionHeaders: Boolean,
    selected: String?,
    onSelect: (String) -> Unit,
    viewModel: LibraryViewModel,
    modifier: Modifier = Modifier,
) {
    val seriesShows = shows.filterNot { it.isMovie }
    val movieShows = shows.filter { it.isMovie }

    LazyColumn(
        modifier = modifier.background(MaterialTheme.colorScheme.background),
        contentPadding = PaddingValues(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (showSectionHeaders && seriesShows.isNotEmpty()) {
            item(key = "tablet-section-series") {
                LibrarySectionHeader(
                    title = "Series",
                    icon = UiIcons.Tv,
                    count = seriesShows.size,
                )
            }
        }
        items(seriesShows, key = { it.groupKey }) { show ->
            ShowListItem(
                show = show,
                isSelected = show.groupKey == selected,
                onClick = { onSelect(show.groupKey) },
                viewModel = viewModel,
            )
        }

        if (showSectionHeaders && movieShows.isNotEmpty()) {
            item(key = "tablet-section-movies") {
                LibrarySectionHeader(
                    title = "Movies",
                    icon = UiIcons.Movie,
                    count = movieShows.size,
                    modifier = Modifier.padding(top = if (seriesShows.isNotEmpty()) 6.dp else 0.dp),
                )
            }
        }
        items(movieShows, key = { it.groupKey }) { show ->
            ShowListItem(
                show = show,
                isSelected = show.groupKey == selected,
                onClick = { onSelect(show.groupKey) },
                viewModel = viewModel,
            )
        }
    }
}

@Composable
private fun ShowListItem(
    show: ShowGroup,
    isSelected: Boolean,
    onClick: () -> Unit,
    viewModel: LibraryViewModel,
) {
    val subtitle = when {
        show.isMovieCollection -> {
            val count = show.movies.size
            val word = if (count == 1) "movie" else "movies"
            if (show.watchedCount > 0) "$count $word · ${show.watchedCount} watched" else "$count $word"
        }
        show.isMovie -> {
            val movie = show.movies.firstOrNull()
            val duration = formatDuration(movie?.episode?.durationMs)
            when {
                movie?.episode?.watched == true -> "Watched"
                duration != null -> duration
                else -> "Movie"
            }
        }
        else -> "${show.watchedCount}/${show.episodeCount} watched"
    }

    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(14.dp),
        color = if (isSelected) {
            MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.35f)
        } else {
            MaterialTheme.colorScheme.surface
        },
        border = BorderStroke(
            width = 1.dp,
            color = if (isSelected) {
                MaterialTheme.colorScheme.primary.copy(alpha = 0.7f)
            } else {
                MaterialTheme.colorScheme.outlineVariant
            },
        ),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Poster(show.posterId, viewModel, Modifier.width(52.dp))
            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(start = 12.dp),
            ) {
                Text(
                    text = show.show,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.padding(top = 4.dp),
                ) {
                    if (show.isMovie) {
                        Icon(
                            imageVector = UiIcons.Movie,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(13.dp),
                        )
                    }
                    Text(
                        text = subtitle,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (!show.isMovie && !show.downloadEnabled) {
                        Icon(
                            imageVector = UiIcons.SyncDisabled,
                            contentDescription = "Auto-sync off",
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(14.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ShowDetail(
    show: ShowGroup,
    viewModel: LibraryViewModel,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    if (show.isMovie) {
        MovieDetail(
            group = show,
            viewModel = viewModel,
            onPlayMovie = { episodeId ->
                context.startActivity(PlayerActivity.intent(context, episodeId))
            },
            modifier = modifier,
        )
        return
    }

    var expandedWatched by remember(show.groupKey) { mutableStateOf(emptySet<Int>()) }

    LazyColumn(
        modifier = modifier.background(MaterialTheme.colorScheme.background),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Unified hero card matching the phone series card philosophy
        item(key = "detail-header-${show.groupKey}") {
            val next = show.nextUp
            val nextCanPlay = next?.canPlay == true

            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            ) {
                Column(Modifier.padding(18.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Poster(show.posterId, viewModel, Modifier.width(104.dp))
                        Column(
                            Modifier
                                .weight(1f)
                                .padding(start = 18.dp),
                        ) {
                            Text(
                                text = show.show,
                                style = MaterialTheme.typography.headlineSmall,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = "${show.watchedCount} / ${show.episodeCount} watched",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(top = 2.dp),
                            )

                            Spacer(Modifier.height(12.dp))

                            if (next != null) {
                                Text(
                                    text = nextEpisodeLabel(show, next),
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                                Text(
                                    text = next.episode.title,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.padding(top = 2.dp),
                                )
                                val duration = next.episode.durationMs ?: 0L
                                if (duration > 0L && next.episode.positionMs > 0L) {
                                    LinearProgressIndicator(
                                        progress = {
                                            (next.episode.positionMs.toFloat() / duration)
                                                .coerceIn(0f, 1f)
                                        },
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(top = 8.dp),
                                    )
                                }
                            } else {
                                Text(
                                    text = "All episodes watched",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }

                    Spacer(Modifier.height(14.dp))
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    Spacer(Modifier.height(10.dp))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (next != null) {
                            PrimaryPlayResumeButton(
                                hasStarted = show.hasStarted,
                                haveLocal = nextCanPlay,
                                onClick = {
                                    context.startActivity(
                                        PlayerActivity.intent(context, next.episode.episodeId),
                                    )
                                },
                            )
                        } else {
                            Spacer(Modifier.width(1.dp))
                        }

                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = if (show.downloadEnabled) "Auto-sync" else "Sync off",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Switch(
                                checked = show.downloadEnabled,
                                onCheckedChange = {
                                    viewModel.toggleShowDownload(show.show, it)
                                },
                            )
                        }
                    }
                }
            }
        }

        // One unified card per season
        items(show.seasons, key = { "${show.show}-${it.season}" }) { season ->
            val watchedEpisodes = season.episodes.filter { it.episode.watched }
            val unwatchedEpisodes = season.episodes.filterNot { it.episode.watched }
            val isWatchedExpanded = season.season in expandedWatched

            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            ) {
                SeasonSectionContent(
                    season = season,
                    watchedEpisodes = watchedEpisodes,
                    unwatchedEpisodes = unwatchedEpisodes,
                    isWatchedExpanded = isWatchedExpanded,
                    onToggleWatched = {
                        expandedWatched = if (isWatchedExpanded) {
                            expandedWatched - season.season
                        } else {
                            expandedWatched + season.season
                        }
                    },
                    viewModel = viewModel,
                    onPlayEpisode = { episodeId ->
                        context.startActivity(PlayerActivity.intent(context, episodeId))
                    },
                )
            }
        }
    }
}

@Composable
private fun MovieDetail(
    group: ShowGroup,
    viewModel: LibraryViewModel,
    onPlayMovie: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val movies = group.movies
    var isWatchedExpanded by remember(group.groupKey) { mutableStateOf(false) }

    LazyColumn(
        modifier = modifier.background(MaterialTheme.colorScheme.background),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        if (!group.isMovieCollection) {
            val movie = movies.firstOrNull()
            if (movie != null) {
                item(key = "movie-detail-single-${group.groupKey}") {
                    StandaloneMovieCard(
                        group = group,
                        movie = movie,
                        viewModel = viewModel,
                        onPlay = { onPlayMovie(movie.episode.episodeId) },
                    )
                }
            }
            return@LazyColumn
        }

        // Franchise header card (no single "next episode" button — every movie below has
        // its own direct Play / Resume button).
        item(key = "movie-detail-header-${group.groupKey}") {
            val movieWord = if (movies.size == 1) "movie" else "movies"
            val subtitle = if (group.watchedCount > 0) {
                "${movies.size} $movieWord · ${group.watchedCount} watched"
            } else {
                "${movies.size} $movieWord"
            }

            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(18.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Poster(group.posterId, viewModel, Modifier.width(84.dp))
                    Column(
                        Modifier
                            .weight(1f)
                            .padding(horizontal = 18.dp),
                    ) {
                        Text(
                            text = group.show,
                            style = MaterialTheme.typography.headlineSmall,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.padding(top = 6.dp),
                        ) {
                            Icon(
                                imageVector = UiIcons.Movie,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = subtitle,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    val downloadableCount = movies.count {
                        it.download?.state != DownloadState.COMPLETE &&
                            it.episode.availableOnPc &&
                            !it.episode.watched &&
                            !it.inWindow
                    }
                    val activeCount = movies.count {
                        it.download?.state != DownloadState.COMPLETE && it.inWindow
                    }
                    if (downloadableCount > 0) {
                        FilledTonalButton(
                            onClick = { viewModel.downloadAllMovies(group) },
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                        ) {
                            Icon(
                                imageVector = UiIcons.Downloading,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(Modifier.width(6.dp))
                            Text(
                                text = if (movies.size == 1) "Download" else "Download all",
                                style = MaterialTheme.typography.labelLarge,
                            )
                        }
                    } else if (activeCount > 0) {
                        OutlinedButton(
                            onClick = { viewModel.cancelAllMovieDownloads(group) },
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                        ) {
                            Text(
                                text = if (movies.size == 1) "Cancel download" else "Cancel downloads",
                                style = MaterialTheme.typography.labelLarge,
                            )
                        }
                    }
                }
            }
        }

        // Movies card with direct Play / Resume on every movie
        item(key = "movie-detail-list-${group.groupKey}") {
            val watchedMovies = movies.filter { it.episode.watched }
            val unwatchedMovies = movies.filterNot { it.episode.watched }

            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(16.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surface,
                ),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            ) {
                MovieCollectionContent(
                    watchedMovies = watchedMovies,
                    unwatchedMovies = unwatchedMovies,
                    isWatchedExpanded = isWatchedExpanded,
                    onToggleWatched = { isWatchedExpanded = !isWatchedExpanded },
                    viewModel = viewModel,
                    onPlayMovie = onPlayMovie,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}

/**
 * Artwork from the server's cache, or an empty box.
 */
@Composable
private fun Poster(artworkId: String?, viewModel: LibraryViewModel, modifier: Modifier = Modifier) {
    val bitmap by produceState<android.graphics.Bitmap?>(initialValue = null, artworkId) {
        value = artworkId?.let { viewModel.artwork(it) }
    }
    Box(modifier.aspectRatio(2f / 3f).clip(RoundedCornerShape(8.dp))) {
        val image = bitmap
        if (image != null) {
            Image(
                bitmap = image.asImageBitmap(),
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceVariant))
        }
    }
}

private data class EpisodeStatusVisual(
    val icon: ImageVector,
    val contentDescription: String,
    val tint: Color,
    val detailText: String,
)

@Composable
private fun episodeStatusVisual(row: EpisodeRow): EpisodeStatusVisual {
    val download = row.download
    val durationText = formatDuration(row.episode.durationMs)
    val sizeText = formatSize(row.episode.sizeBytes)
    val metaText = listOfNotNull(durationText, sizeText).joinToString(" · ")

    return when {
        download?.state == DownloadState.COMPLETE -> EpisodeStatusVisual(
            icon = UiIcons.DownloadDone,
            contentDescription = "On this device",
            tint = MaterialTheme.colorScheme.primary,
            detailText = metaText,
        )
        download?.state == DownloadState.RUNNING -> {
            val effectiveTotal = maxOf(download.totalBytes, row.episode.sizeBytes)
            EpisodeStatusVisual(
                icon = UiIcons.Downloading,
                contentDescription = "Downloading",
                tint = MaterialTheme.colorScheme.primary,
                detailText = "${download.bytesDownloaded / (1024 * 1024)} / " +
                    "${(effectiveTotal / (1024 * 1024)).coerceAtLeast(1)} MB",
            )
        }
        download?.state == DownloadState.FAILED -> EpisodeStatusVisual(
            icon = UiIcons.ErrorOutline,
            contentDescription = "Download failed",
            tint = MaterialTheme.colorScheme.error,
            detailText = "Failed · $metaText",
        )
        download?.state == DownloadState.QUEUED || (row.inWindow && row.episode.availableOnPc) ->
            EpisodeStatusVisual(
                icon = UiIcons.Schedule,
                contentDescription = "Queued for download",
                tint = MaterialTheme.colorScheme.secondary,
                detailText = metaText,
            )
        !row.episode.availableOnPc -> EpisodeStatusVisual(
            icon = UiIcons.CloudOff,
            contentDescription = "Deleted from PC",
            tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f),
            detailText = metaText,
        )
        !row.showDownloadEnabled && !row.isPinned -> EpisodeStatusVisual(
            icon = UiIcons.SyncDisabled,
            contentDescription = "Sync off",
            tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f),
            detailText = metaText,
        )
        else -> EpisodeStatusVisual(
            icon = UiIcons.Computer,
            contentDescription = "On media host",
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            detailText = metaText,
        )
    }
}

@Composable
private fun EpisodeRowItem(row: EpisodeRow, viewModel: LibraryViewModel, onPlay: () -> Unit) {
    val episode = row.episode
    val download = row.download
    val haveLocal = row.haveLocal
    val canPlay = row.canPlay
    var menuExpanded by remember { mutableStateOf(false) }
    val status = episodeStatusVisual(row)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = canPlay, onClick = onPlay)
            .padding(horizontal = 16.dp, vertical = 12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "E${episode.episode.toString().padStart(2, '0')}",
                modifier = Modifier.width(42.dp),
                style = MaterialTheme.typography.labelLarge,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
                color = if (episode.watched) {
                    MaterialTheme.colorScheme.onSurfaceVariant
                } else {
                    MaterialTheme.colorScheme.primary
                },
            )
            Column(Modifier.weight(1f)) {
                Text(
                    text = episode.title,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = if (episode.watched) {
                        MaterialTheme.colorScheme.onSurface.copy(alpha = 0.72f)
                    } else {
                        MaterialTheme.colorScheme.onSurface
                    },
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.padding(top = 4.dp),
                ) {
                    Icon(
                        imageVector = status.icon,
                        contentDescription = status.contentDescription,
                        tint = status.tint,
                        modifier = Modifier.size(15.dp),
                    )
                    Text(
                        text = status.detailText,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (episode.watched) {
                Icon(
                    imageVector = UiIcons.Check,
                    contentDescription = "Watched",
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.padding(horizontal = 4.dp).size(18.dp),
                )
            }
            Box {
                IconButton(
                    onClick = { menuExpanded = true },
                    modifier = Modifier.size(36.dp),
                ) {
                    Icon(
                        imageVector = UiIcons.MoreHoriz,
                        contentDescription = "Episode options",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                DropdownMenu(
                    expanded = menuExpanded,
                    onDismissRequest = { menuExpanded = false },
                ) {
                    if (canPlay) {
                        DropdownMenuItem(
                            text = {
                                Text(
                                    if (episode.positionMs > 0 && !episode.watched) "Resume"
                                    else "Play",
                                )
                            },
                            onClick = {
                                menuExpanded = false
                                onPlay()
                            },
                        )
                    }
                    if (row.isPendingDownload) {
                        DropdownMenuItem(
                            text = { Text("Prioritize download") },
                            onClick = {
                                menuExpanded = false
                                viewModel.prioritizeDownload(row)
                            },
                        )
                    }
                    if (row.isPinned && !haveLocal) {
                        DropdownMenuItem(
                            text = { Text("Cancel download") },
                            onClick = {
                                menuExpanded = false
                                viewModel.setEpisodeSelectedForDownload(row, false)
                            },
                        )
                    }
                    DropdownMenuItem(
                        text = { Text(if (episode.watched) "Mark unwatched" else "Mark watched") },
                        onClick = {
                            menuExpanded = false
                            viewModel.toggleWatched(row)
                        },
                    )
                    if (episode.positionMs > 0L && !episode.watched) {
                        DropdownMenuItem(
                            text = { Text("Reset progress") },
                            onClick = {
                                menuExpanded = false
                                viewModel.resetProgress(row)
                            },
                        )
                    }
                    if (haveLocal) {
                        DropdownMenuItem(
                            text = { Text("Remove local copy") },
                            onClick = {
                                menuExpanded = false
                                viewModel.deleteDownload(episode.episodeId)
                            },
                        )
                    }
                }
            }
        }

        val duration = episode.durationMs ?: 0
        if (duration > 0 && episode.positionMs > 0 && !episode.watched) {
            LinearProgressIndicator(
                progress = { (episode.positionMs.toFloat() / duration).coerceIn(0f, 1f) },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 42.dp, top = 8.dp),
            )
        }
        if (download != null && download.state == DownloadState.RUNNING && download.totalBytes > 0) {
            LinearProgressIndicator(
                progress = {
                    (download.bytesDownloaded.toFloat() / download.totalBytes).coerceIn(0f, 1f)
                },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 42.dp, top = 8.dp),
            )
        }
    }
}
