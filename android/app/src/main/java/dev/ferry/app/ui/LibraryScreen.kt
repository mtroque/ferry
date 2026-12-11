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

private val MEDIUM_WIDTH: Dp = 600.dp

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
                Text("No episodes yet.", style = MaterialTheme.typography.titleMedium)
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

        var selectedShow by remember(state.shows.size) {
            mutableStateOf(state.shows.firstOrNull()?.show)
        }

        BoxWithConstraints(Modifier.fillMaxSize()) {
            if (maxWidth < MEDIUM_WIDTH) {
                SinglePaneLibrary(state, viewModel)
            } else {
                Row(Modifier.fillMaxSize()) {
                    ShowList(
                        shows = state.shows,
                        selected = selectedShow,
                        onSelect = { selectedShow = it },
                        viewModel = viewModel,
                        modifier = Modifier.width(320.dp).fillMaxHeight(),
                    )
                    VerticalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    val show =
                        state.shows.firstOrNull { it.show == selectedShow } ?: state.shows.first()
                    ShowDetail(
                        show = show,
                        viewModel = viewModel,
                        modifier = Modifier.weight(1f).fillMaxHeight(),
                    )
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
private fun SinglePaneLibrary(state: LibraryUiState, viewModel: LibraryViewModel) {
    val context = LocalContext.current
    var expandedShows by remember { mutableStateOf(emptySet<String>()) }
    var expandedWatched by remember { mutableStateOf(emptySet<String>()) }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        items(state.shows, key = { it.show }) { show ->
            val isShowExpanded = show.show in expandedShows
            val next = show.nextUp
            val nextHaveLocal = next?.download?.state == DownloadState.COMPLETE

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
                            .clickable {
                                expandedShows = if (isShowExpanded) {
                                    expandedShows - show.show
                                } else {
                                    expandedShows + show.show
                                }
                            }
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
                                        imageVector = if (isShowExpanded) {
                                            UiIcons.ExpandLess
                                        } else {
                                            UiIcons.ExpandMore
                                        },
                                        contentDescription = if (isShowExpanded) {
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
                                    haveLocal = nextHaveLocal,
                                    onClick = {
                                        context.startActivity(
                                            PlayerActivity.intent(
                                                context,
                                                next.episode.episodeId,
                                            ),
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

                    // Unified expanded content inside the same card
                    if (isShowExpanded) {
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(MaterialTheme.colorScheme.surfaceContainerLow),
                        ) {
                            show.seasons.forEachIndexed { seasonIdx, season ->
                                val seasonKey = "${show.show}-${season.season}"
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
                                    onToggleWatched = {
                                        expandedWatched = if (isWatchedExpanded) {
                                            expandedWatched - seasonKey
                                        } else {
                                            expandedWatched + seasonKey
                                        }
                                    },
                                    viewModel = viewModel,
                                    onPlayEpisode = { episodeId ->
                                        context.startActivity(
                                            PlayerActivity.intent(context, episodeId),
                                        )
                                    },
                                )
                            }
                        }
                    }
                }
            }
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
    selected: String?,
    onSelect: (String) -> Unit,
    viewModel: LibraryViewModel,
    modifier: Modifier = Modifier,
) {
    LazyColumn(
        modifier = modifier.background(MaterialTheme.colorScheme.background),
        contentPadding = PaddingValues(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        items(shows, key = { it.show }) { show ->
            val isSelected = show.show == selected
            Surface(
                onClick = { onSelect(show.show) },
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
                            Text(
                                text = "${show.watchedCount}/${show.episodeCount} watched",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            if (!show.downloadEnabled) {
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
    }
}

@Composable
private fun ShowDetail(
    show: ShowGroup,
    viewModel: LibraryViewModel,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    var expandedWatched by remember(show.show) { mutableStateOf(emptySet<Int>()) }

    LazyColumn(
        modifier = modifier.background(MaterialTheme.colorScheme.background),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Unified hero card matching the phone series card philosophy
        item(key = "detail-header-${show.show}") {
            val next = show.nextUp
            val nextHaveLocal = next?.download?.state == DownloadState.COMPLETE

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
                                haveLocal = nextHaveLocal,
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
        download?.state == DownloadState.RUNNING -> EpisodeStatusVisual(
            icon = UiIcons.Downloading,
            contentDescription = "Downloading",
            tint = MaterialTheme.colorScheme.primary,
            detailText = "${download.bytesDownloaded / (1024 * 1024)} / " +
                "${(download.totalBytes / (1024 * 1024)).coerceAtLeast(1)} MB",
        )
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
        !row.showDownloadEnabled -> EpisodeStatusVisual(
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
    val haveLocal = download?.state == DownloadState.COMPLETE
    var menuExpanded by remember { mutableStateOf(false) }
    val status = episodeStatusVisual(row)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = haveLocal, onClick = onPlay)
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
                    if (haveLocal) {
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
                    DropdownMenuItem(
                        text = { Text(if (episode.watched) "Mark unwatched" else "Mark watched") },
                        onClick = {
                            menuExpanded = false
                            viewModel.toggleWatched(row)
                        },
                    )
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

/**
 * Enrollment: the only screen that exists before the device has a credential.
 */
@Composable
private fun EnrollScreen(state: LibraryUiState, viewModel: LibraryViewModel) {
    val settings = state.settings ?: return
    BoxWithConstraints {
        val isTablet = maxWidth >= MEDIUM_WIDTH
        var serverUrl by remember(settings.serverUrl) { mutableStateOf(settings.serverUrl) }
        var code by remember { mutableStateOf("") }
        var deviceId by remember {
            mutableStateOf(settings.deviceId.ifBlank { viewModel.suggestedDeviceId(isTablet) })
        }
        var bypass by remember(settings.protectionBypass) {
            mutableStateOf(settings.protectionBypass)
        }

        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Enroll this device", style = MaterialTheme.typography.titleLarge)
            Text(
                "On the PC, run “ferry-agent enroll” and type the code it prints. " +
                    "This device gets its own credential, so it can be revoked without " +
                    "touching the other one.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            TextField(
                serverUrl,
                { serverUrl = it },
                label = { Text("Server URL (https://….vercel.app)") },
                modifier = Modifier.fillMaxWidth(),
            )
            TextField(
                code,
                { code = it },
                label = { Text("Enrollment code") },
                modifier = Modifier.fillMaxWidth(),
            )
            TextField(
                deviceId,
                { deviceId = it },
                label = { Text("Device id (ferry-phone, ferry-tablet)") },
                modifier = Modifier.fillMaxWidth(),
            )
            TextField(
                bypass,
                { bypass = it },
                label = { Text("Vercel protection bypass (optional)") },
                modifier = Modifier.fillMaxWidth(),
            )
            Button(
                onClick = { viewModel.enroll(serverUrl, code, deviceId.trim(), bypass) },
                enabled = serverUrl.isNotBlank() && code.isNotBlank() && deviceId.isNotBlank(),
            ) {
                Text("Enroll")
            }
        }
    }
}

@Composable
private fun SettingsScreen(state: LibraryUiState, viewModel: LibraryViewModel) {
    val settings = state.settings ?: return

    var editingHost by remember { mutableStateOf(false) }
    var draftAgentUrl by remember(settings.agentUrl) { mutableStateOf(settings.agentUrl) }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        // Section 1: Device
        SettingsSectionCard(title = "Device") {
            SettingsInfoRow("Device ID", settings.deviceId.ifBlank { "Not enrolled" })
            SettingsInfoRow(
                "Sync server",
                settings.serverUrl.removePrefix("https://").removePrefix("http://")
                    .ifBlank { "Not configured" },
            )
        }

        // Section 2: Media Host (locked behind an Edit button so it isn't bumped accidentally)
        SettingsSectionCard(title = "Media Host") {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "Status",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        Modifier
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(
                                if (state.pcOnline) MaterialTheme.colorScheme.primary
                                else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f),
                            ),
                    )
                    Text(
                        text = when {
                            settings.agentUrl.isBlank() -> "Not configured"
                            state.pcOnline -> "Online"
                            else -> "Offline"
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (state.pcOnline) {
                            MaterialTheme.colorScheme.primary
                        } else {
                            MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                }
            }
            Text(
                "Local network address of the PC running ferry-agent for episode transfers.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            if (!editingHost) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = settings.agentUrl.ifBlank { "Not configured" },
                            style = MaterialTheme.typography.bodyMedium,
                            fontFamily = FontFamily.Monospace,
                            color = if (settings.agentUrl.isBlank()) {
                                MaterialTheme.colorScheme.onSurfaceVariant
                            } else {
                                MaterialTheme.colorScheme.onSurface
                            },
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f).padding(end = 12.dp),
                        )
                        TextButton(
                            onClick = {
                                draftAgentUrl = settings.agentUrl
                                editingHost = true
                            },
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                        ) {
                            Icon(
                                imageVector = UiIcons.Edit,
                                contentDescription = null,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(Modifier.width(6.dp))
                            Text(if (settings.agentUrl.isBlank()) "Set" else "Edit")
                        }
                    }
                }
            } else {
                OutlinedTextField(
                    value = draftAgentUrl,
                    onValueChange = { draftAgentUrl = it },
                    label = { Text("Media Host URL") },
                    placeholder = { Text("http://192.168.1.100:8788") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(
                        onClick = {
                            draftAgentUrl = settings.agentUrl
                            editingHost = false
                        },
                    ) {
                        Text("Cancel")
                    }
                    Spacer(Modifier.width(8.dp))
                    Button(
                        onClick = {
                            viewModel.updateAgentUrl(draftAgentUrl)
                            editingHost = false
                        },
                    ) {
                        Text("Save")
                    }
                }
            }
        }

        // Section 3: Downloads
        SettingsSectionCard(title = "Downloads") {
            Text(
                "Keeping the next ${settings.downloadWindowSize} unwatched episodes per " +
                    "enabled series (${state.window.targetSize} targeted, " +
                    "${state.window.missing} missing).",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            SettingsToggleRow(
                title = "Automatic downloads",
                subtitle = "Keep the download window filled automatically on your home network.",
                checked = settings.autoDownload,
                onCheckedChange = { viewModel.updateAutoDownload(it) },
            )

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            // Configurable download window size
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
                    Text(
                        text = "Download window",
                        style = MaterialTheme.typography.bodyLarge,
                    )
                    Text(
                        text = "Unwatched episodes kept per series",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedButton(
                        onClick = {
                            viewModel.updateDownloadWindowSize(
                                (settings.downloadWindowSize - 1).coerceAtLeast(
                                    SettingsStore.MIN_WINDOW_SIZE,
                                ),
                            )
                        },
                        enabled = settings.downloadWindowSize > SettingsStore.MIN_WINDOW_SIZE,
                        contentPadding = PaddingValues(0.dp),
                        modifier = Modifier.size(36.dp),
                    ) {
                        Text("−", style = MaterialTheme.typography.titleMedium)
                    }
                    Text(
                        text = settings.downloadWindowSize.toString(),
                        style = MaterialTheme.typography.titleMedium,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.width(34.dp),
                        textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                    )
                    OutlinedButton(
                        onClick = {
                            viewModel.updateDownloadWindowSize(
                                (settings.downloadWindowSize + 1).coerceAtMost(
                                    SettingsStore.MAX_WINDOW_SIZE,
                                ),
                            )
                        },
                        enabled = settings.downloadWindowSize < SettingsStore.MAX_WINDOW_SIZE,
                        contentPadding = PaddingValues(0.dp),
                        modifier = Modifier.size(36.dp),
                    ) {
                        Text("+", style = MaterialTheme.typography.titleMedium)
                    }
                }
            }
        }

        // Section 4: Playback
        SettingsSectionCard(title = "Playback") {
            SettingsToggleRow(
                title = "Auto-skip intros",
                subtitle = "Automatically skip Opening and Intro chapters when present in the video.",
                checked = settings.autoSkipIntro,
                onCheckedChange = { viewModel.updateAutoSkipIntro(it) },
            )

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            SettingsToggleRow(
                title = "Auto-resume across devices",
                subtitle = "Automatically jump to a newer watch point from another device instead of asking.",
                checked = settings.autoResumeCrossDevice,
                onCheckedChange = { viewModel.updateAutoResumeCrossDevice(it) },
            )

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

            SettingsToggleRow(
                title = "Auto-play next episode",
                subtitle = "Start the next downloaded episode automatically when the current one ends.",
                checked = settings.autoPlayNext,
                onCheckedChange = { viewModel.updateAutoPlayNext(it) },
            )
        }
    }
}

@Composable
private fun SettingsSectionCard(
    title: String,
    content: @Composable androidx.compose.foundation.layout.ColumnScope.() -> Unit,
) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surface,
        ),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                color = MaterialTheme.colorScheme.primary,
                fontWeight = FontWeight.SemiBold,
            )
            content()
        }
    }
}

@Composable
private fun SettingsInfoRow(label: String, value: String) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.bodyMedium,
            fontFamily = FontFamily.Monospace,
        )
    }
}

@Composable
private fun SettingsToggleRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
            Text(text = title, style = MaterialTheme.typography.bodyLarge)
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}
