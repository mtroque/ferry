package dev.ferry.app.player

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import dev.ferry.app.data.EpisodeEntity
import dev.ferry.app.ferry
import dev.ferry.app.sync.SyncScheduler
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Playback.
 *
 * Position is saved every ~10 s while playing, and on pause, background and exit. It
 * resumes 3 s before the saved position, and marks the episode watched at 90%. Each of
 * those lands in the Room queue first, so none of it depends on the network.
 */
class PlayerActivity : ComponentActivity(), MpvPlayer.Listener {

    private lateinit var player: MpvPlayer
    private lateinit var surfaceView: SurfaceView

    private var episodeId: String = ""
    private var episode: EpisodeEntity? = null
    private var durationMs: Long = 0
    private var positionMs: Long = 0
    private var lastSavedMs: Long = -1
    private var lastSaveAt: Long = 0
    private var markedWatched = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        episodeId = intent.getStringExtra(EXTRA_EPISODE_ID).orEmpty()
        if (episodeId.isBlank()) {
            finish()
            return
        }

        surfaceView = SurfaceView(this)
        setContentView(surfaceView)

        player = MpvPlayer(this)
        player.create(this)

        surfaceView.holder.addCallback(object : SurfaceHolder.Callback {
            override fun surfaceCreated(holder: SurfaceHolder) {
                player.attachSurface(holder.surface)
                startPlayback(holder.surface)
            }

            override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {}

            override fun surfaceDestroyed(holder: SurfaceHolder) {
                player.detachSurface()
            }
        })

        startPositionSaver()
    }

    private fun startPlayback(surface: Surface) {
        lifecycleScope.launch {
            val container = ferry
            val row = withContext(Dispatchers.IO) { container.database.episodes().byId(episodeId) }
            if (row == null) {
                finish()
                return@launch
            }
            episode = row
            durationMs = row.durationMs ?: 0

            val local: File? = withContext(Dispatchers.IO) { container.downloads.localFile(episodeId) }
            if (local == null) {
                // Offline-first: ferry plays local files only. Streaming would make
                // playback depend on the PC being on, which is the thing this design
                // is built to avoid.
                finish()
                return@launch
            }

            val start = PlaybackPolicy.resumePositionMs(row.positionMs, durationMs)
            player.play(local, start)
        }
    }

    /** Ticks while the activity is alive; the policy decides when a save is due. */
    private fun startPositionSaver() {
        lifecycleScope.launch {
            while (isActive) {
                delay(1_000)
                if (player.isPaused()) continue
                val now = System.currentTimeMillis()
                if (PlaybackPolicy.shouldSave(lastSavedMs, positionMs, now, lastSaveAt)) {
                    savePosition()
                }
            }
        }
    }

    private fun savePosition() {
        val current = positionMs
        if (current <= 0) return
        lastSavedMs = current
        lastSaveAt = System.currentTimeMillis()

        val duration = if (durationMs > 0) durationMs else player.durationMs()
        lifecycleScope.launch {
            ferry.sync.recordProgress(episodeId, current, duration)
            if (!markedWatched && PlaybackPolicy.shouldMarkWatched(current, duration)) {
                markedWatched = true
                ferry.sync.recordWatched(episodeId)
            }
        }
    }

    // --- MpvPlayer.Listener -------------------------------------------------

    override fun onPositionChanged(positionMs: Long) {
        this.positionMs = positionMs
    }

    override fun onDurationChanged(durationMs: Long) {
        if (durationMs > 0) this.durationMs = durationMs
    }

    override fun onPausedChanged(paused: Boolean) {
        if (paused) savePosition()
    }

    override fun onEndFile() {
        savePosition()
        finish()
    }

    // --- lifecycle ---------------------------------------------------------

    override fun onPause() {
        // Backgrounding is the most common way playback ends, so it must save.
        savePosition()
        player.setPaused(true)
        super.onPause()
    }

    override fun onDestroy() {
        savePosition()
        player.destroy()
        // Playback just ended: push whatever the queue is holding.
        SyncScheduler.enqueueNow(applicationContext)
        super.onDestroy()
    }

    companion object {
        private const val EXTRA_EPISODE_ID = "episodeId"

        fun intent(context: Context, episodeId: String): Intent =
            Intent(context, PlayerActivity::class.java).putExtra(EXTRA_EPISODE_ID, episodeId)
    }
}
