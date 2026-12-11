package dev.ferry.app.player

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
internal fun RemoteResumeDialog(
    target: RemoteSyncTarget,
    onAccept: () -> Unit,
    onDismiss: () -> Unit,
) {
    val epCode = "S${target.season.toString().padStart(2, '0')}E${target.episode.toString().padStart(2, '0')}"
    val message = when {
        target.isSameEpisode ->
            "This episode was watched further on another device (${formatTimestamp(target.positionMs)}). Resume from there?"
        target.positionMs > 0L && target.isDownloaded ->
            "You watched further in ${target.show} on another device ($epCode · ${formatTimestamp(target.positionMs)}). Switch to that episode?"
        target.isDownloaded ->
            "You finished this episode on another device. Switch to $epCode?"
        target.positionMs > 0L ->
            "You watched further in ${target.show} on another device ($epCode · ${formatTimestamp(target.positionMs)}), which is not downloaded on this device yet."
        else ->
            "You watched further in ${target.show} on another device ($epCode), which is not downloaded on this device yet."
    }
    val confirmLabel = when {
        target.isSameEpisode -> "Resume"
        target.isDownloaded -> "Switch episode"
        else -> "Back to library"
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Synced progress found") },
        text = { Text(message, style = MaterialTheme.typography.bodyMedium) },
        confirmButton = {
            TextButton(onClick = onAccept) { Text(confirmLabel) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Keep watching here") }
        },
    )
}

@Composable
private fun <T> RadioPickerDialog(
    title: String,
    options: List<Pair<T, String>>,
    isSelected: (T) -> Boolean,
    emptyMessage: String? = null,
    onSelect: (T) -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            if (options.isEmpty() && emptyMessage != null) {
                Text(emptyMessage, style = MaterialTheme.typography.bodyMedium)
            } else {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    for ((value, label) in options) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { onSelect(value) }
                                .padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(
                                selected = isSelected(value),
                                onClick = { onSelect(value) },
                            )
                            Text(
                                text = label,
                                modifier = Modifier.padding(start = 8.dp),
                                style = MaterialTheme.typography.bodyMedium,
                            )
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("Close") }
        },
    )
}

@Composable
internal fun TrackPickerDialog(
    title: String,
    options: List<Pair<Int?, String>>,
    selectedId: Int?,
    emptyMessage: String,
    onSelect: (Int?) -> Unit,
    onDismiss: () -> Unit,
) {
    RadioPickerDialog(
        title = title,
        options = options,
        isSelected = { it == selectedId },
        emptyMessage = emptyMessage,
        onSelect = onSelect,
        onDismiss = onDismiss,
    )
}

@Composable
internal fun SpeedPickerDialog(
    currentSpeed: Double,
    onSelect: (Double) -> Unit,
    onDismiss: () -> Unit,
) {
    RadioPickerDialog(
        title = "Playback speed",
        options = SPEED_OPTIONS.map { it to formatSpeed(it) },
        isSelected = { kotlin.math.abs(currentSpeed - it) < 0.01 },
        onSelect = onSelect,
        onDismiss = onDismiss,
    )
}
