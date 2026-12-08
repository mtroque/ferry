package dev.ferry.app.ui

import android.content.Intent
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import dev.ferry.app.data.DownloadState
import dev.ferry.app.player.PlayerActivity

/**
 * One APK, two very different screens.
 *
 * Layout is chosen from the available width using the Material 3 breakpoints: under
 * 600dp is a phone and gets a single scrolling list; 600dp and over is a tablet (or a
 * phone in landscape) and gets a list-detail pane, shows on the left and the selected
 * show's episodes on the right.
 *
 * The breakpoints are measured with [BoxWithConstraints] rather than pulled from the
 * window-size-class library. The decision here is a single threshold on width, the
 * official values are two numbers, and measuring the pane ferry actually draws into is
 * more correct than measuring the window when the layout is already nested.
 */
private val MEDIUM_WIDTH: Dp = 600.dp

@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
@Composable
fun FerryApp(state: LibraryUiState, viewModel: LibraryViewModel) {
    var showSettings by remember { mutableStateOf(false) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(if (showSettings) "ferry · settings" else "ferry") },
                actions = {
                    if (state.busy) {
                        CircularProgressIndicator(
                            modifier = Modifier.padding(end = 12.dp).width(20.dp).height(20.dp),
                        )
                    }
                    TextButton(onClick = { viewModel.syncNow() }) { Text("Sync") }
                    TextButton(onClick = { viewModel.checkForDownloads() }) { Text("Downloads") }
                    TextButton(onClick = { showSettings = !showSettings }) {
                        Text(if (showSettings) "Library" else "Settings")
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            StatusBar(state)
            state.message?.let {
                Text(
                    it,
                    Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                    style = MaterialTheme.typography.bodySmall,
                )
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
private fun StatusBar(state: LibraryUiState) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        // The PC being off is the normal case, so it is stated plainly rather than as
        // an error. The library is fully browsable either way.
        Text(
            when {
                state.pcOnline -> "PC is on"
                else -> "PC is off — playing local copies"
            },
            style = MaterialTheme.typography.bodySmall,
        )
        Text(
            buildString {
                if (!state.window.fitsEverything) {
                    append("storage short by ~${state.window.shortfallGb} GB · ")
                } else if (state.window.missing > 0) {
                    append("${state.window.missing} to download · ")
                }
                append(if (state.queueDepth > 0) "${state.queueDepth} queued" else "synced")
            },
            style = MaterialTheme.typography.bodySmall,
        )
    }
    HorizontalDivider()
}

@Composable
private fun AdaptiveLibrary(state: LibraryUiState, viewModel: LibraryViewModel) {
    if (state.shows.isEmpty()) {
        Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center) {
            Text("No episodes yet.", style = MaterialTheme.typography.titleMedium)
            Spacer(Modifier.height(8.dp))
            Text(
                "The catalog comes from the server, so it fills in as soon as the PC has " +
                    "run a scan — the PC does not have to be on for you to browse it.",
                style = MaterialTheme.typography.bodySmall,
            )
            Button(onClick = { viewModel.syncNow() }, modifier = Modifier.padding(top = 16.dp)) {
                Text("Sync now")
            }
        }
        return
    }

    var selectedShow by remember(state.shows.size) {
        mutableStateOf(state.shows.firstOrNull()?.show)
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        if (maxWidth < MEDIUM_WIDTH) {
            // Phone: one list, shows and seasons inline.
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
                VerticalDivider()
                val show = state.shows.firstOrNull { it.show == selectedShow } ?: state.shows.first()
                ShowDetail(
                    show = show,
                    state = state,
                    viewModel = viewModel,
                    modifier = Modifier.weight(1f).fillMaxHeight(),
                )
            }
        }
    }
}

@Composable
private fun SinglePaneLibrary(state: LibraryUiState, viewModel: LibraryViewModel) {
    val context = LocalContext.current
    LazyColumn(Modifier.fillMaxSize()) {
        for (show in state.shows) {
            item(key = "show-${show.show}") {
                Row(
                    Modifier.fillMaxWidth().padding(start = 16.dp, top = 16.dp, bottom = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Poster(show.posterId, viewModel, Modifier.width(56.dp))
                    Column(Modifier.padding(start = 12.dp)) {
                        Text(show.show, style = MaterialTheme.typography.titleLarge)
                        Text(
                            "${show.watchedCount}/${show.episodeCount} watched",
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }
            for (season in show.seasons) {
                item(key = "season-${show.show}-${season.season}") {
                    SeasonHeader(season)
                }
                items(season.episodes, key = { it.episode.episodeId }) { row ->
                    EpisodeCard(
                        row = row,
                        viewModel = viewModel,
                        onPlay = {
                            context.startActivity(
                                PlayerActivity.intent(context, row.episode.episodeId),
                            )
                        },
                    )
                }
            }
        }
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
    LazyColumn(modifier) {
        items(shows, key = { it.show }) { show ->
            val isSelected = show.show == selected
            ListItem(
                modifier = Modifier
                    .clickable { onSelect(show.show) }
                    .then(
                        if (isSelected) {
                            Modifier.background(MaterialTheme.colorScheme.surfaceVariant)
                        } else Modifier,
                    ),
                leadingContent = { Poster(show.posterId, viewModel, Modifier.width(48.dp)) },
                headlineContent = { Text(show.show) },
                supportingContent = {
                    Text("${show.watchedCount}/${show.episodeCount} watched")
                },
            )
        }
    }
}

@Composable
private fun ShowDetail(
    show: ShowGroup,
    state: LibraryUiState,
    viewModel: LibraryViewModel,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    LazyColumn(modifier) {
        item(key = "detail-header-${show.show}") {
            Row(Modifier.fillMaxWidth().padding(16.dp)) {
                Poster(show.posterId, viewModel, Modifier.width(140.dp))
                Column(Modifier.padding(start = 16.dp).weight(1f)) {
                    Text(show.show, style = MaterialTheme.typography.headlineSmall)
                    Text(
                        "${show.watchedCount} of ${show.episodeCount} watched",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    show.nextUp?.let { next ->
                        val haveLocal = next.download?.state == DownloadState.COMPLETE
                        Button(
                            onClick = {
                                context.startActivity(
                                    PlayerActivity.intent(context, next.episode.episodeId),
                                )
                            },
                            enabled = haveLocal,
                            modifier = Modifier.padding(top = 12.dp),
                        ) {
                            Text(
                                if (haveLocal) {
                                    "Continue S${next.episode.season}E${next.episode.episode}"
                                } else {
                                    "Next up not downloaded yet"
                                },
                            )
                        }
                    }
                }
            }
            HorizontalDivider()
        }

        for (season in show.seasons) {
            item(key = "detail-season-${show.show}-${season.season}") { SeasonHeader(season) }
            items(season.episodes, key = { it.episode.episodeId }) { row ->
                EpisodeCard(
                    row = row,
                    viewModel = viewModel,
                    onPlay = {
                        context.startActivity(PlayerActivity.intent(context, row.episode.episodeId))
                    },
                )
            }
        }
    }
}

@Composable
private fun SeasonHeader(season: SeasonGroup) {
    Text(
        "Season ${season.season} · ${season.watchedCount}/${season.episodes.size} watched" +
            if (season.allWatched) " · ready to delete on the PC" else "",
        Modifier.padding(start = 16.dp, top = 12.dp, bottom = 4.dp),
        style = MaterialTheme.typography.titleSmall,
    )
}

/**
 * Artwork from the server's cache, or an empty box.
 *
 * Loaded per id rather than per row, so the twenty episodes of a season that share one
 * poster all resolve from one fetch.
 */
@Composable
private fun Poster(artworkId: String?, viewModel: LibraryViewModel, modifier: Modifier = Modifier) {
    val bitmap by produceState<android.graphics.Bitmap?>(initialValue = null, artworkId) {
        value = artworkId?.let { viewModel.artwork(it) }
    }
    Box(modifier.aspectRatio(2f / 3f).clip(RoundedCornerShape(4.dp))) {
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

@Composable
private fun EpisodeCard(row: EpisodeRow, viewModel: LibraryViewModel, onPlay: () -> Unit) {
    val episode = row.episode
    val download = row.download
    val haveLocal = download?.state == DownloadState.COMPLETE

    Card(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp)) {
        Column(Modifier.padding(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "E${episode.episode.toString().padStart(2, '0')}",
                    Modifier.width(44.dp),
                    style = MaterialTheme.typography.labelLarge,
                    fontFamily = FontFamily.Monospace,
                )
                Column(Modifier.weight(1f).clickable(enabled = haveLocal, onClick = onPlay)) {
                    Text(episode.title, style = MaterialTheme.typography.bodyLarge)
                    Text(statusLine(row), style = MaterialTheme.typography.bodySmall)
                }
                if (episode.watched) Text("✓", Modifier.padding(start = 8.dp))
            }

            val duration = episode.durationMs ?: 0
            if (duration > 0 && episode.positionMs > 0) {
                LinearProgressIndicator(
                    progress = { (episode.positionMs.toFloat() / duration).coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                )
            }
            if (download != null && download.state == DownloadState.RUNNING && download.totalBytes > 0) {
                LinearProgressIndicator(
                    progress = {
                        (download.bytesDownloaded.toFloat() / download.totalBytes).coerceIn(0f, 1f)
                    },
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                )
            }

            Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (haveLocal) {
                    Button(onClick = onPlay) {
                        Text(if (episode.positionMs > 0 && !episode.watched) "Resume" else "Play")
                    }
                    // A per-episode override, kept only because it is trivial: the
                    // window will fetch it again if it is still wanted.
                    OutlinedButton(onClick = { viewModel.deleteDownload(episode.episodeId) }) {
                        Text("Remove")
                    }
                }
                OutlinedButton(onClick = { viewModel.toggleWatched(row) }) {
                    Text(if (episode.watched) "Unwatch" else "Mark watched")
                }
            }
        }
    }
}

private fun statusLine(row: EpisodeRow): String {
    val download = row.download
    val sizeMb = row.episode.sizeBytes / (1024 * 1024)
    return when {
        download?.state == DownloadState.COMPLETE -> "on this device · $sizeMb MB"
        download?.state == DownloadState.RUNNING ->
            "downloading ${download.bytesDownloaded / (1024 * 1024)} / " +
                "${download.totalBytes / (1024 * 1024)} MB"
        download?.state == DownloadState.FAILED -> "download failed: ${download.error ?: "unknown"}"
        download?.state == DownloadState.QUEUED -> "queued"
        row.inWindow && !row.episode.availableOnPc -> "deleted from the PC · $sizeMb MB"
        row.inWindow -> "will download when the PC is on · $sizeMb MB"
        !row.episode.availableOnPc -> "deleted from the PC · $sizeMb MB"
        else -> "on the PC · $sizeMb MB"
    }
}

/**
 * Enrollment: the only screen that exists before the device has a credential.
 *
 * There is no token field. The agent prints a one-time code, this screen redeems it,
 * and the credential the server hands back belongs to this install alone.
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
            Modifier.fillMaxSize().padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Enroll this device", style = MaterialTheme.typography.titleLarge)
            Text(
                "On the PC, run “ferry-agent enroll” and type the code it prints. " +
                    "This device gets its own credential, so it can be revoked without " +
                    "touching the other one.",
                style = MaterialTheme.typography.bodySmall,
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
    val context = LocalContext.current

    var agentUrl by remember(settings.agentUrl) { mutableStateOf(settings.agentUrl) }
    var bypass by remember(settings.protectionBypass) { mutableStateOf(settings.protectionBypass) }
    var authKey by remember(settings.tsnetAuthKey) { mutableStateOf(settings.tsnetAuthKey) }
    var autoDownload by remember(settings.autoDownload) { mutableStateOf(settings.autoDownload) }

    Column(
        Modifier.fillMaxSize().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("Transport: ${state.transport}", style = MaterialTheme.typography.bodySmall)
        Text(
            "Device: ${settings.deviceId.ifBlank { "not enrolled" }}  ·  " +
                "tailnet node: ${settings.tsnetHostname}",
            style = MaterialTheme.typography.bodySmall,
        )
        Text(
            "Window: keeping the next ${dev.ferry.app.download.DownloadWindow.WINDOW_SIZE} " +
                "unwatched episodes of each show (${state.window.targetSize} episode(s) " +
                "targeted, ${state.window.missing} missing)",
            style = MaterialTheme.typography.bodySmall,
        )

        viewModel.loginUrl()?.let { url ->
            Button(onClick = { context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri())) }) {
                Text("Log in to Tailscale")
            }
        }

        TextField(
            agentUrl,
            { agentUrl = it },
            label = { Text("Agent URL (the PC, e.g. https://ferry-pc.…ts.net:8443)") },
            modifier = Modifier.fillMaxWidth(),
        )
        TextField(
            bypass,
            { bypass = it },
            label = { Text("Vercel protection bypass (optional)") },
            modifier = Modifier.fillMaxWidth(),
        )
        TextField(
            authKey,
            { authKey = it },
            label = { Text("Tailscale auth key (optional)") },
            modifier = Modifier.fillMaxWidth(),
        )

        Row(verticalAlignment = Alignment.CenterVertically) {
            Switch(autoDownload, { autoDownload = it })
            Text("Keep the download window filled automatically", Modifier.padding(start = 8.dp))
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = { viewModel.saveSettings(agentUrl, bypass, authKey, autoDownload) }) {
                Text("Save")
            }
            OutlinedButton(onClick = { viewModel.checkForDownloads() }) { Text("Check now") }
            OutlinedButton(onClick = { viewModel.stopDownloads() }) { Text("Stop") }
        }
    }
}
