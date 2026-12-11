package dev.ferry.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

/**
 * Enrollment: the only screen that exists before the device has a credential.
 */
@Composable
internal fun EnrollScreen(state: LibraryUiState, viewModel: LibraryViewModel) {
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
