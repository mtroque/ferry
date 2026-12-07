package dev.ferry.app.ui

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.runtime.getValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import dev.ferry.app.sync.SyncScheduler

class MainActivity : ComponentActivity() {
    private val viewModel: LibraryViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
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
