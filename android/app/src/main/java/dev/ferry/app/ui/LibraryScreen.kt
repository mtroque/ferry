package dev.ferry.app.ui

import android.content.Intent
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import dev.ferry.app.data.DownloadState
import dev.ferry.app.player.PlayerActivity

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
                        CircularProgressIndicator(modifier = Modifier.padding(end = 12.dp).width(20.dp))
                    }
                    TextButton(onClick = { viewModel.syncNow() }) { Text("Sync") }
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
                Text(it, Modifier.padding(horizontal = 16.dp, vertical = 4.dp), style = MaterialTheme.typography.bodySmall)
            }
            if (showSettings) SettingsScreen(state, viewModel) else LibraryScreen(state, viewModel)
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
        // an error.
        Text(
            if (state.pcOnline) "PC is on — downloads available" else "PC is off — playing local copies",
            style = MaterialTheme.typography.bodySmall,
        )
        Text(
            if (state.queueDepth > 0) "${state.queueDepth} queued" else "synced",
            style = MaterialTheme.typography.bodySmall,
        )
    }
    HorizontalDivider()
}

@Composable
private fun LibraryScreen(state: LibraryUiState, viewModel: LibraryViewModel) {
    val context = LocalContext.current

    if (state.shows.isEmpty()) {
        Column(Modifier.fillMaxSize().padding(24.dp), verticalArrangement = Arrangement.Center) {
            Text("No episodes yet.", style = MaterialTheme.typography.titleMedium)
            Spacer(Modifier.width(8.dp))
            Text(
                "Set the server URL and token in Settings, then load the catalog. " +
                    "The catalog comes from the server, so it works with the PC off.",
                style = MaterialTheme.typography.bodySmall,
            )
            Button(onClick = { viewModel.bootstrap() }, modifier = Modifier.padding(top = 16.dp)) {
                Text("Load catalog")
            }
        }
        return
    }

    LazyColumn(Modifier.fillMaxSize()) {
        for (show in state.shows) {
            item(key = "show-${show.show}") {
                Text(
                    show.show,
                    Modifier.padding(start = 16.dp, top = 16.dp, bottom = 4.dp),
                    style = MaterialTheme.typography.titleLarge,
                )
            }
            for (season in show.seasons) {
                item(key = "season-${show.show}-${season.season}") {
                    Text(
                        "Season ${season.season} · ${season.watchedCount}/${season.episodes.size} watched" +
                            if (season.allWatched) " · ready to delete on the PC" else "",
                        Modifier.padding(start = 16.dp, top = 8.dp, bottom = 4.dp),
                        style = MaterialTheme.typography.titleSmall,
                    )
                }
                items(season.episodes, key = { it.episode.episodeId }) { row ->
                    EpisodeCard(
                        row = row,
                        pcOnline = state.pcOnline,
                        onPlay = { context.startActivity(PlayerActivity.intent(context, row.episode.episodeId)) },
                        onDownload = { viewModel.download(row.episode.episodeId) },
                        onDeleteDownload = { viewModel.deleteDownload(row.episode.episodeId) },
                        onToggleWatched = { viewModel.toggleWatched(row) },
                    )
                }
            }
        }
    }
}

@Composable
private fun EpisodeCard(
    row: EpisodeRow,
    pcOnline: Boolean,
    onPlay: () -> Unit,
    onDownload: () -> Unit,
    onDeleteDownload: () -> Unit,
    onToggleWatched: () -> Unit,
) {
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

            // Progress bar only once there is progress worth showing.
            val duration = episode.durationMs ?: 0
            if (duration > 0 && episode.positionMs > 0) {
                LinearProgressIndicator(
                    progress = { (episode.positionMs.toFloat() / duration).coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                )
            }
            if (download != null && download.state == DownloadState.RUNNING && download.totalBytes > 0) {
                LinearProgressIndicator(
                    progress = { (download.bytesDownloaded.toFloat() / download.totalBytes).coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                )
            }

            Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (haveLocal) {
                    Button(onClick = onPlay) {
                        Text(if (episode.positionMs > 0 && !episode.watched) "Resume" else "Play")
                    }
                    OutlinedButton(onClick = onDeleteDownload) { Text("Delete copy") }
                } else {
                    // Enabled only when the agent answered /health: the bytes only
                    // exist while the PC is on.
                    Button(
                        onClick = onDownload,
                        enabled = pcOnline && episode.availableOnPc && download?.state != DownloadState.RUNNING,
                    ) {
                        Text(if (download?.state == DownloadState.FAILED) "Retry download" else "Download")
                    }
                }
                OutlinedButton(onClick = onToggleWatched) {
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
        download?.state == DownloadState.COMPLETE -> "on this phone · $sizeMb MB"
        download?.state == DownloadState.RUNNING ->
            "downloading ${download.bytesDownloaded / (1024 * 1024)} / ${download.totalBytes / (1024 * 1024)} MB"
        download?.state == DownloadState.FAILED -> "download failed: ${download.error ?: "unknown"}"
        download?.state == DownloadState.QUEUED -> "queued"
        !row.episode.availableOnPc -> "deleted from the PC · $sizeMb MB"
        else -> "on the PC · $sizeMb MB"
    }
}

@Composable
private fun SettingsScreen(state: LibraryUiState, viewModel: LibraryViewModel) {
    val settings = state.settings ?: return
    val context = LocalContext.current

    var serverUrl by remember(settings.serverUrl) { mutableStateOf(settings.serverUrl) }
    var serverToken by remember(settings.serverToken) { mutableStateOf(settings.serverToken) }
    var agentUrl by remember(settings.agentUrl) { mutableStateOf(settings.agentUrl) }
    var useTsnet by remember(settings.useTsnet) { mutableStateOf(settings.useTsnet) }
    var authKey by remember(settings.tsnetAuthKey) { mutableStateOf(settings.tsnetAuthKey) }
    var autoDelete by remember(settings.autoDeleteWatched) { mutableStateOf(settings.autoDeleteWatched) }

    Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Transport: ${state.transport}", style = MaterialTheme.typography.bodySmall)
        Text("Device id: ${settings.deviceId}", style = MaterialTheme.typography.bodySmall)

        viewModel.loginUrl()?.let { url ->
            Button(onClick = { context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri())) }) {
                Text("Log in to Tailscale")
            }
        }

        TextField(serverUrl, { serverUrl = it }, label = { Text("Server URL (e.g. http://ferry-vps:8787)") }, modifier = Modifier.fillMaxWidth())
        TextField(serverToken, { serverToken = it }, label = { Text("Server token") }, modifier = Modifier.fillMaxWidth())
        TextField(agentUrl, { agentUrl = it }, label = { Text("Agent URL (the PC, e.g. http://ferry-pc:8788)") }, modifier = Modifier.fillMaxWidth())

        Row(verticalAlignment = Alignment.CenterVertically) {
            Switch(useTsnet, { useTsnet = it })
            Text("Route through the embedded tailnet node", Modifier.padding(start = 8.dp))
        }
        if (useTsnet) {
            TextField(authKey, { authKey = it }, label = { Text("Tailscale auth key (optional)") }, modifier = Modifier.fillMaxWidth())
        }

        Row(verticalAlignment = Alignment.CenterVertically) {
            Switch(autoDelete, { autoDelete = it })
            Text("Delete local copies of watched episodes", Modifier.padding(start = 8.dp))
        }

        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = {
                viewModel.saveSettings(serverUrl, serverToken, agentUrl, useTsnet, authKey, autoDelete)
            }) { Text("Save") }
            OutlinedButton(onClick = { viewModel.bootstrap() }) { Text("Load catalog") }
            OutlinedButton(onClick = { viewModel.pruneWatched() }) { Text("Prune watched") }
        }
    }
}
