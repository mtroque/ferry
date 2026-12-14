package dev.ferry.app.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.runtime.getValue
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.ferry.app.sync.SyncScheduler

class MainActivity : ComponentActivity() {
    private val viewModel: LibraryViewModel by viewModels()

    private val requestNotificationsPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { /* granted or declined */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Android 13+ suppresses foreground download progress notifications unless
        // POST_NOTIFICATIONS has been requested and granted at runtime.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestNotificationsPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        setContent {
            FerryTheme {
                val state by viewModel.state.collectAsStateWithLifecycle()
                FerryApp(state = state, viewModel = viewModel)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        // Sync on app open, and again whenever it comes back to the foreground.
        SyncScheduler.enqueueNow(applicationContext)
        viewModel.refresh()
    }
}
