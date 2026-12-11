package dev.ferry.app.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.ferry.app.data.SettingsStore

@Composable
internal fun SettingsScreen(state: LibraryUiState, viewModel: LibraryViewModel) {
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
                        textAlign = TextAlign.Center,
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
    content: @Composable ColumnScope.() -> Unit,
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
