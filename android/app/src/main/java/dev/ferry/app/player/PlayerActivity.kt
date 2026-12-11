package dev.ferry.app.player

import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.media.AudioManager
import android.os.Bundle
import android.provider.Settings
import android.view.KeyEvent
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import dev.ferry.app.data.DownloadState
import dev.ferry.app.data.EpisodeEntity
import dev.ferry.app.data.PlaybackPrefs
import dev.ferry.app.download.DownloadWindow
import dev.ferry.app.ferry
import dev.ferry.app.sync.SyncScheduler
import dev.ferry.app.ui.FerryTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt

/**
 * Playback with on-screen media controls.
 *
 * Position is saved every ~10 s while playing, and on pause, background and exit. It
 * resumes 3 s before the saved position, and marks the episode watched at 90%. Each of
 * those lands in the Room queue first, so none of it depends on the network.
 *
 * Launches in horizontal (landscape) fullscreen by default, with a button to toggle
 * between horizontal fullscreen and vertical small-screen orientation.
 */
class PlayerActivity : ComponentActivity(), MpvPlayer.Listener {

    private lateinit var player: MpvPlayer
    private lateinit var audioManager: AudioManager

    @Volatile private var episodeId: String = ""
    private var episode: EpisodeEntity? = null
    @Volatile private var durationMs: Long = 0
    @Volatile private var positionMs: Long = 0
    private val saveLock = Any()
    private var lastSavedMs: Long = -1
    private var lastSavedEpisodeId: String = ""
    private var lastSaveAt: Long = 0
    private var markedWatched = false
    private var playbackStarted = false
    private var hasPausedOnce = false
    private var dismissedRemoteSyncKey: String? = null
    private var pendingNextEpisode: Pair<EpisodeEntity, File>? = null
    private val advancingEpisode = AtomicBoolean(false)
    @Volatile private var autoSkipIntro = false
    @Volatile private var autoResumeCrossDevice = false
    @Volatile private var autoPlayNext = true
    @Volatile private var latestPlaybackPrefs = PlaybackPrefs()
    @Volatile private var prefsAppliedForEpisodeId: String? = null
    @Volatile private var chapters: List<MediaChapter> = emptyList()
    private val introAutoSkip = IntroAutoSkipController()

    private val uiState = MutableStateFlow(PlayerUiState())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        volumeControlStream = AudioManager.STREAM_MUSIC
        audioManager = getSystemService(AudioManager::class.java)

        // Horizontal (landscape) by default; the fullscreen/small-screen button swaps
        // between sensor landscape and portrait.
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        applySystemBars(fullscreen = true)
        uiState.update {
            it.copy(
                brightness = readCurrentBrightness(),
                volume = readCurrentVolume(),
            )
        }

        episodeId = intent.getStringExtra(EXTRA_EPISODE_ID).orEmpty()
        if (episodeId.isBlank()) {
            finish()
            return
        }

        player = MpvPlayer(this)
        player.create(this)

        lifecycleScope.launch {
            ferry.settings.flow.collect { settings ->
                autoSkipIntro = settings.autoSkipIntro
                autoResumeCrossDevice = settings.autoResumeCrossDevice
                autoPlayNext = settings.autoPlayNext
                val show = episode?.show
                if (!show.isNullOrBlank()) {
                    latestPlaybackPrefs = settings.playbackPrefsFor(show)
                }
            }
        }

        setContent {
            FerryTheme {
                val state by uiState.collectAsStateWithLifecycle()
                PlayerScreen(
                    state = state,
                    onSurfaceCreated = { holder ->
                        player.attachSurface(holder.surface)
                        if (holder.surfaceFrame.width() > 0 && holder.surfaceFrame.height() > 0) {
                            player.setSurfaceSize(
                                holder.surfaceFrame.width(),
                                holder.surfaceFrame.height(),
                            )
                        }
                        if (!playbackStarted) {
                            playbackStarted = true
                            startPlayback()
                        }
                    },
                    onSurfaceChanged = { width, height ->
                        player.setSurfaceSize(width, height)
                    },
                    onSurfaceDestroyed = {
                        player.detachSurface()
                    },
                    onBack = { finish() },
                    onTogglePlayPause = { player.setPaused(!player.isPaused()) },
                    onRewind10 = { seekRelative(-10_000L) },
                    onForward10 = { seekRelative(10_000L) },
                    onSeekTo = { targetMs ->
                        positionMs = targetMs
                        pendingNextEpisode = null
                        uiState.update { it.copy(positionMs = targetMs, nextEpisodeReady = null) }
                        player.seekTo(targetMs)
                    },
                    onSelectAudio = { trackId ->
                        player.setAudioTrack(trackId)
                        val show = episode?.show
                        val track = uiState.value.audioTracks.firstOrNull { it.id == trackId }
                        val key = track?.let { TrackPreferenceMatcher.keyFor(it.lang, it.title) }
                        if (!show.isNullOrBlank() && key != null) {
                            lifecycleScope.launch {
                                ferry.settings.updateShowPlaybackPrefs(
                                    show = show,
                                    audioLang = key,
                                    updateAudioLang = true,
                                )
                                SyncScheduler.enqueueNow(applicationContext)
                            }
                        }
                    },
                    onSelectSubtitle = { trackId ->
                        player.setSubtitleTrack(trackId)
                        val show = episode?.show
                        if (!show.isNullOrBlank()) {
                            if (trackId == null) {
                                lifecycleScope.launch {
                                    ferry.settings.updateShowPlaybackPrefs(
                                        show = show,
                                        subtitlesEnabled = false,
                                        updateSubtitlesEnabled = true,
                                    )
                                    SyncScheduler.enqueueNow(applicationContext)
                                }
                            } else {
                                val track = uiState.value.subtitleTracks.firstOrNull { it.id == trackId }
                                val key = track?.let { TrackPreferenceMatcher.keyFor(it.lang, it.title) }
                                lifecycleScope.launch {
                                    ferry.settings.updateShowPlaybackPrefs(
                                        show = show,
                                        subtitleLang = key,
                                        updateSubtitleLang = key != null,
                                        subtitlesEnabled = true,
                                        updateSubtitlesEnabled = true,
                                    )
                                    SyncScheduler.enqueueNow(applicationContext)
                                }
                            }
                        }
                    },
                    onSelectSpeed = { speed ->
                        player.setSpeed(speed)
                        val show = episode?.show
                        if (!show.isNullOrBlank()) {
                            lifecycleScope.launch {
                                ferry.settings.updateShowPlaybackPrefs(show = show, speed = speed)
                                SyncScheduler.enqueueNow(applicationContext)
                            }
                        }
                    },
                    onToggleOrientation = { toggleOrientation() },
                    onBrightnessChange = { value -> setBrightness(value) },
                    onVolumeChange = { value -> setVolume(value) },
                    onSkipAction = { action -> performSkip(action) },
                    onPlayNextEpisode = { playPendingNextEpisode() },
                    onAcceptRemoteResume = { target -> acceptRemoteResume(target) },
                    onDismissRemoteResume = { target ->
                        dismissedRemoteSyncKey = target.key
                        uiState.update { it.copy(remoteResumePrompt = null) }
                    },
                )
            }
        }

        startPositionSaver()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val handled = super.dispatchKeyEvent(event)
        if (event.keyCode == KeyEvent.KEYCODE_VOLUME_UP ||
            event.keyCode == KeyEvent.KEYCODE_VOLUME_DOWN ||
            event.keyCode == KeyEvent.KEYCODE_VOLUME_MUTE
        ) {
            uiState.update { it.copy(volume = readCurrentVolume()) }
        }
        return handled
    }

    private fun readCurrentBrightness(): Float {
        val winBrightness = window.attributes.screenBrightness
        if (winBrightness in 0f..1f) return winBrightness.coerceIn(0.01f, 1f)
        val sys = runCatching {
            Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, 128)
        }.getOrDefault(128)
        return (sys / 255f).coerceIn(0.01f, 1f)
    }

    private fun setBrightness(fraction: Float) {
        val clamped = fraction.coerceIn(0.01f, 1f)
        window.attributes = window.attributes.apply {
            screenBrightness = clamped
        }
        if (Settings.System.canWrite(this)) {
            runCatching {
                Settings.System.putInt(
                    contentResolver,
                    Settings.System.SCREEN_BRIGHTNESS,
                    (clamped * 255f).roundToInt().coerceIn(1, 255),
                )
            }
        }
        uiState.update { it.copy(brightness = clamped) }
    }

    private fun readCurrentVolume(): Float {
        val max = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
        val current = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC)
        return (current.toFloat() / max.toFloat()).coerceIn(0f, 1f)
    }

    private fun setVolume(fraction: Float) {
        val clamped = fraction.coerceIn(0f, 1f)
        val max = audioManager.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
        val index = (clamped * max).roundToInt().coerceIn(0, max)
        audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, index, 0)
        uiState.update { it.copy(volume = clamped) }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val landscape = newConfig.orientation == Configuration.ORIENTATION_LANDSCAPE
        uiState.update { it.copy(isLandscape = landscape) }
        applySystemBars(fullscreen = landscape)
    }

    private fun toggleOrientation() {
        val nextLandscape = !uiState.value.isLandscape
        requestedOrientation = if (nextLandscape) {
            ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else {
            ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
        uiState.update { it.copy(isLandscape = nextLandscape) }
        applySystemBars(fullscreen = nextLandscape)
    }

    private fun applySystemBars(fullscreen: Boolean) {
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        if (fullscreen) {
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun seekRelative(deltaMs: Long) {
        val maxPos = if (durationMs > 0) durationMs else Long.MAX_VALUE
        val target = (positionMs + deltaMs).coerceIn(0L, maxPos)
        positionMs = target
        pendingNextEpisode = null
        uiState.update { it.copy(positionMs = target, nextEpisodeReady = null) }
        player.seekBy(deltaMs)
    }

    private fun startPlayback() {
        lifecycleScope.launch {
            val container = ferry

            // Sync first, so the resume position is the newest one either device has
            // recorded. A failure here is not fatal - the local row is still the best
            // answer available, and the merge rules mean a later flush cannot rewind a
            // further position with an earlier one.
            withContext(Dispatchers.IO) { runCatching { container.sync.flush() } }

            val row = withContext(Dispatchers.IO) { container.database.episodes().byId(episodeId) }
            if (row == null) {
                finish()
                return@launch
            }
            val local: File? = withContext(Dispatchers.IO) { container.downloads.localFile(episodeId) }
            if (local == null) {
                // Offline-first: ferry plays local files only. Streaming would make
                // playback depend on the PC being on, which is the thing this design
                // is built to avoid.
                finish()
                return@launch
            }

            loadEpisode(row, local)
        }
    }

    private suspend fun loadEpisode(
        target: EpisodeEntity,
        localFile: File,
        startOverrideMs: Long? = null,
    ) {
        val currentPrefs = withContext(Dispatchers.IO) {
            ferry.settings.current().playbackPrefsFor(target.show)
        }
        latestPlaybackPrefs = currentPrefs
        prefsAppliedForEpisodeId = null

        episodeId = target.episodeId
        episode = target
        durationMs = target.durationMs ?: 0
        lastSavedMs = -1
        lastSavedEpisodeId = ""
        lastSaveAt = 0
        markedWatched = false
        chapters = emptyList()
        pendingNextEpisode = null

        val start = startOverrideMs ?: PlaybackPolicy.resumePositionMs(target.positionMs, durationMs)
        positionMs = start
        introAutoSkip.onEpisodeLoading(target.episodeId)
        uiState.update {
            it.copy(
                title = "${target.show} · S${target.season.toString().padStart(2, '0')}E${target.episode.toString().padStart(2, '0')}",
                subtitle = target.title,
                durationMs = durationMs,
                positionMs = start,
                paused = false,
                speed = currentPrefs.speed,
                activeSkip = null,
                nextEpisodeReady = null,
                remoteResumePrompt = null,
            )
        }
        player.play(localFile, start)
        if (currentPrefs.speed != 1.0) {
            player.setSpeed(currentPrefs.speed)
        }
    }

    private fun checkForLaterRemoteSync() {
        lifecycleScope.launch {
            val container = ferry
            withContext(Dispatchers.IO) { runCatching { container.sync.flush() } }

            val currentEp = episode ?: return@launch
            val target = withContext(Dispatchers.IO) {
                val ordered = container.database.episodes().all()
                    .filter { it.show == currentEp.show && it.removedAt == null }
                    .sortedWith(DownloadWindow.showOrder)
                val downloadedIds = container.database.downloads()
                    .byState(DownloadState.COMPLETE)
                    .filter { File(it.localPath).exists() }
                    .map { it.episodeId }
                    .toSet()
                RemoteResumePolicy.findLaterSync(
                    currentEpisodeId = episodeId,
                    currentPositionMs = positionMs,
                    currentMarkedWatched = markedWatched,
                    orderedShowEpisodes = ordered,
                    downloadedEpisodeIds = downloadedIds,
                )
            } ?: return@launch

            if (target.key == dismissedRemoteSyncKey) return@launch
            if (autoResumeCrossDevice && target.isDownloaded) {
                acceptRemoteResume(target)
                return@launch
            }
            player.setPaused(true)
            uiState.update { it.copy(remoteResumePrompt = target) }
        }
    }

    private fun acceptRemoteResume(target: RemoteSyncTarget) {
        dismissedRemoteSyncKey = null
        uiState.update { it.copy(remoteResumePrompt = null) }
        if (target.isSameEpisode) {
            positionMs = target.positionMs
            lastSavedMs = target.positionMs
            lastSavedEpisodeId = episodeId
            uiState.update { it.copy(positionMs = target.positionMs, paused = false) }
            player.seekTo(target.positionMs)
            player.setPaused(false)
            return
        }
        if (!target.isDownloaded) {
            finish()
            return
        }
        lifecycleScope.launch {
            val container = ferry
            val ep = withContext(Dispatchers.IO) { container.database.episodes().byId(target.episodeId) }
            val local = withContext(Dispatchers.IO) { container.downloads.localFile(target.episodeId) }
            if (ep == null || local == null) {
                finish()
                return@launch
            }
            loadEpisode(ep, local, startOverrideMs = target.positionMs)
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

    private fun savePosition(enqueueSync: Boolean = false) {
        val currentId = episodeId
        val current = positionMs
        if (currentId.isBlank() || current <= 0) {
            if (enqueueSync) SyncScheduler.enqueueNow(applicationContext)
            return
        }
        val duration = if (durationMs > 0) durationMs else player.durationMs()
        val shouldMarkWatched: Boolean
        synchronized(saveLock) {
            // Never re-save an unchanged position (e.g., locking the tablet and later closing
            // the paused player must not stamp a fresh timestamp on a stale position).
            if (current == lastSavedMs && currentId == lastSavedEpisodeId) {
                if (enqueueSync) SyncScheduler.enqueueNow(applicationContext)
                return
            }
            lastSavedMs = current
            lastSavedEpisodeId = currentId
            lastSaveAt = System.currentTimeMillis()
            shouldMarkWatched = !markedWatched && PlaybackPolicy.shouldMarkWatched(current, duration)
            if (shouldMarkWatched) markedWatched = true
        }

        // Launch on appScope rather than lifecycleScope so onPause/onDestroy saves are
        // not cancelled mid-flight when the Activity tears down, and enqueue sync only
        // after the Room write has committed.
        val appCtx = applicationContext
        val syncRepo = ferry.sync
        ferry.appScope.launch {
            syncRepo.recordProgress(currentId, current, duration)
            if (shouldMarkWatched) {
                syncRepo.recordWatched(currentId)
            }
            if (enqueueSync) {
                SyncScheduler.enqueueNow(appCtx)
            }
        }
    }

    private fun performSkip(action: SkipAction) {
        introAutoSkip.markManualSkip(episodeId, action.chapterIndex)
        val target = action.targetMs
        if (target != null) {
            positionMs = target
            uiState.update { it.copy(positionMs = target, activeSkip = null) }
            player.seekTo(target)
        } else {
            uiState.update { it.copy(activeSkip = null) }
            handleEndFile(forceAdvance = true)
        }
    }

    private fun evaluateSkipAction(currentPosMs: Long) {
        val eval = introAutoSkip.evaluate(
            episodeId = episodeId,
            chapters = chapters,
            positionMs = currentPosMs,
            autoSkipIntro = autoSkipIntro,
            nowMs = System.currentTimeMillis(),
        )
        if (eval.autoSeekToMs != null) {
            positionMs = eval.autoSeekToMs
            uiState.update { it.copy(positionMs = eval.autoSeekToMs, activeSkip = null) }
            player.seekTo(eval.autoSeekToMs)
            return
        }
        if (uiState.value.activeSkip != eval.visibleSkip) {
            uiState.update { it.copy(activeSkip = eval.visibleSkip) }
        }
    }

    // --- MpvPlayer.Listener -------------------------------------------------

    override fun onFileLoaded() {
        introAutoSkip.onFileLoaded()
    }

    override fun onPositionChanged(positionMs: Long) {
        if (!introAutoSkip.isFileLoaded) return
        this.positionMs = positionMs
        uiState.update { it.copy(positionMs = positionMs) }
        evaluateSkipAction(positionMs)
    }

    override fun onDurationChanged(durationMs: Long) {
        if (durationMs > 0) {
            this.durationMs = durationMs
            uiState.update { it.copy(durationMs = durationMs) }
        }
    }

    override fun onPausedChanged(paused: Boolean) {
        uiState.update { it.copy(paused = paused) }
        if (paused) savePosition()
    }

    override fun onSpeedChanged(speed: Double) {
        uiState.update { it.copy(speed = speed) }
    }

    override fun onTracksChanged(
        audioTracks: List<MpvPlayer.Track>,
        subtitleTracks: List<MpvPlayer.Track>,
        selectedAudioId: Int?,
        selectedSubtitleId: Int?,
    ) {
        uiState.update {
            it.copy(
                audioTracks = audioTracks,
                subtitleTracks = subtitleTracks,
                selectedAudioId = selectedAudioId,
                selectedSubtitleId = selectedSubtitleId,
            )
        }

        // Apply remembered preferences once per loaded episode, once its tracks are known.
        val currentId = episodeId
        if (currentId.isNotBlank() &&
            prefsAppliedForEpisodeId != currentId &&
            (audioTracks.isNotEmpty() || subtitleTracks.isNotEmpty())
        ) {
            prefsAppliedForEpisodeId = currentId
            val prefs = latestPlaybackPrefs
            if (prefs.speed != player.speed()) {
                player.setSpeed(prefs.speed)
            }
            val desiredAudio = TrackPreferenceMatcher.findMatchingTrackId(audioTracks, prefs.audioLang)
            if (desiredAudio != null && desiredAudio != selectedAudioId) {
                player.setAudioTrack(desiredAudio)
            }
            when (prefs.subtitlesEnabled) {
                false -> {
                    if (selectedSubtitleId != null) {
                        player.setSubtitleTrack(null)
                    }
                }
                true -> {
                    val desiredSub =
                        TrackPreferenceMatcher.findMatchingTrackId(subtitleTracks, prefs.subtitleLang)
                    if (desiredSub != null && desiredSub != selectedSubtitleId) {
                        player.setSubtitleTrack(desiredSub)
                    }
                }
                null -> Unit
            }
        }
    }

    override fun onChaptersChanged(chapters: List<MediaChapter>) {
        this.chapters = chapters
        evaluateSkipAction(positionMs)
    }

    override fun onEndFile() {
        handleEndFile(forceAdvance = false)
    }

    private fun playPendingNextEpisode() {
        val pair = pendingNextEpisode ?: return
        pendingNextEpisode = null
        val (nextEp, nextFile) = pair
        lifecycleScope.launch {
            loadEpisode(nextEp, nextFile)
        }
    }

    private fun handleEndFile(forceAdvance: Boolean) {
        if (!advancingEpisode.compareAndSet(false, true)) return
        val finishedId = episodeId
        val current = episode
        val finalDuration = if (durationMs > 0) durationMs else player.durationMs()

        lifecycleScope.launch {
            val container = ferry
            if (finishedId.isNotBlank()) {
                if (finalDuration > 0) {
                    container.sync.recordProgress(finishedId, finalDuration, finalDuration)
                }
                if (!markedWatched) {
                    markedWatched = true
                    container.sync.recordWatched(finishedId)
                }
                SyncScheduler.enqueueNow(applicationContext)
            }

            val nextPair = withContext(Dispatchers.IO) {
                if (current == null) return@withContext null
                val ordered = container.database.episodes().all()
                    .filter { it.show == current.show && it.removedAt == null }
                    .sortedWith(DownloadWindow.showOrder)
                val idx = ordered.indexOfFirst { it.episodeId == current.episodeId }
                if (idx < 0 || idx + 1 >= ordered.size) return@withContext null
                val nextEp = ordered[idx + 1]
                val local = container.downloads.localFile(nextEp.episodeId)
                    ?: return@withContext null
                nextEp to local
            }

            if (nextPair == null) {
                finish()
                return@launch
            }

            val (nextEp, nextFile) = nextPair
            if (forceAdvance || autoPlayNext) {
                loadEpisode(nextEp, nextFile)
            } else {
                player.setPaused(true)
                pendingNextEpisode = nextPair
                val epCode = "S${nextEp.season.toString().padStart(2, '0')}E${nextEp.episode.toString().padStart(2, '0')}"
                uiState.update {
                    it.copy(
                        paused = true,
                        activeSkip = null,
                        nextEpisodeReady = NextEpisodePrompt(
                            episodeId = nextEp.episodeId,
                            code = epCode,
                            title = nextEp.title,
                        ),
                    )
                }
            }
            advancingEpisode.set(false)
        }
    }

    // --- lifecycle ---------------------------------------------------------

    override fun onResume() {
        super.onResume()
        if (hasPausedOnce && playbackStarted) {
            checkForLaterRemoteSync()
        }
    }

    override fun onPause() {
        // Backgrounding is the most common way playback ends, so it must save and push.
        hasPausedOnce = true
        savePosition(enqueueSync = true)
        player.setPaused(true)
        super.onPause()
    }

    override fun onDestroy() {
        // Playback just ended: save and push whatever the queue is holding so the other
        // device sees this position and recomputes its own download window from it.
        savePosition(enqueueSync = true)
        player.destroy()
        super.onDestroy()
    }

    companion object {
        private const val EXTRA_EPISODE_ID = "episodeId"

        fun intent(context: Context, episodeId: String): Intent =
            Intent(context, PlayerActivity::class.java).putExtra(EXTRA_EPISODE_ID, episodeId)
    }
}

private data class NextEpisodePrompt(
    val episodeId: String,
    val code: String,
    val title: String,
)

private data class PlayerUiState(
    val title: String = "",
    val subtitle: String = "",
    val positionMs: Long = 0,
    val durationMs: Long = 0,
    val paused: Boolean = false,
    val speed: Double = 1.0,
    val audioTracks: List<MpvPlayer.Track> = emptyList(),
    val subtitleTracks: List<MpvPlayer.Track> = emptyList(),
    val selectedAudioId: Int? = null,
    val selectedSubtitleId: Int? = null,
    val isLandscape: Boolean = true,
    val brightness: Float = 0.5f,
    val volume: Float = 0.5f,
    val activeSkip: SkipAction? = null,
    val nextEpisodeReady: NextEpisodePrompt? = null,
    val remoteResumePrompt: RemoteSyncTarget? = null,
)

private enum class PlayerDialog {
    AUDIO,
    SUBTITLES,
    SPEED,
}

private enum class DragHudKind {
    BRIGHTNESS,
    VOLUME,
}

private val SPEED_OPTIONS = listOf(0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0)

@Composable
private fun PlayerScreen(
    state: PlayerUiState,
    onSurfaceCreated: (SurfaceHolder) -> Unit,
    onSurfaceChanged: (Int, Int) -> Unit,
    onSurfaceDestroyed: () -> Unit,
    onBack: () -> Unit,
    onTogglePlayPause: () -> Unit,
    onRewind10: () -> Unit,
    onForward10: () -> Unit,
    onSeekTo: (Long) -> Unit,
    onSelectAudio: (Int) -> Unit,
    onSelectSubtitle: (Int?) -> Unit,
    onSelectSpeed: (Double) -> Unit,
    onToggleOrientation: () -> Unit,
    onBrightnessChange: (Float) -> Unit,
    onVolumeChange: (Float) -> Unit,
    onSkipAction: (SkipAction) -> Unit,
    onPlayNextEpisode: () -> Unit,
    onAcceptRemoteResume: (RemoteSyncTarget) -> Unit,
    onDismissRemoteResume: (RemoteSyncTarget) -> Unit,
) {
    var controlsVisible by remember { mutableStateOf(true) }
    var activeDialog by remember { mutableStateOf<PlayerDialog?>(null) }
    var interactionNonce by remember { mutableIntStateOf(0) }
    var isScrubbing by remember { mutableStateOf(false) }
    var scrubPositionMs by remember { mutableLongStateOf(0L) }
    var activeDragHud by remember { mutableStateOf<DragHudKind?>(null) }
    var dragLevel by remember { mutableFloatStateOf(0f) }

    val latestBrightness by rememberUpdatedState(state.brightness)
    val latestVolume by rememberUpdatedState(state.volume)

    fun bumpControlsTimer() {
        interactionNonce += 1
    }

    // Auto-hide controls after 4 s of inactivity while playing.
    LaunchedEffect(
        controlsVisible,
        state.paused,
        activeDialog,
        state.remoteResumePrompt,
        isScrubbing,
        activeDragHud,
        interactionNonce,
    ) {
        if (controlsVisible && !state.paused && activeDialog == null && state.remoteResumePrompt == null && !isScrubbing && activeDragHud == null) {
            delay(4_000)
            controlsVisible = false
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black),
    ) {
        AndroidView(
            factory = { context ->
                SurfaceView(context).apply {
                    isClickable = false
                    isFocusable = false
                    holder.addCallback(object : SurfaceHolder.Callback {
                        override fun surfaceCreated(holder: SurfaceHolder) {
                            onSurfaceCreated(holder)
                        }

                        override fun surfaceChanged(
                            holder: SurfaceHolder,
                            format: Int,
                            width: Int,
                            height: Int,
                        ) {
                            onSurfaceChanged(width, height)
                        }

                        override fun surfaceDestroyed(holder: SurfaceHolder) {
                            onSurfaceDestroyed()
                        }
                    })
                }
            },
            modifier = Modifier.fillMaxSize(),
        )

        // Separate Compose touch layer above AndroidView so taps anywhere on the
        // video reliably toggle the controls overlay, and vertical drags on the left
        // or right half adjust phone brightness or volume directly.
        Box(
            modifier = Modifier
                .fillMaxSize()
                .pointerInput(Unit) {
                    detectTapGestures(
                        onTap = {
                            controlsVisible = !controlsVisible
                            if (controlsVisible) bumpControlsTimer()
                        },
                    )
                }
                .pointerInput(Unit) {
                    detectVerticalDragGestures(
                        onDragStart = { offset ->
                            val isLeftHalf = offset.x < size.width / 2f
                            activeDragHud = if (isLeftHalf) DragHudKind.BRIGHTNESS else DragHudKind.VOLUME
                            dragLevel = if (isLeftHalf) latestBrightness else latestVolume
                        },
                        onDragEnd = { activeDragHud = null },
                        onDragCancel = { activeDragHud = null },
                        onVerticalDrag = { _, dragAmount ->
                            val height = (size.height * 0.6f).coerceAtLeast(1f)
                            val delta = -dragAmount / height
                            when (activeDragHud) {
                                DragHudKind.BRIGHTNESS -> {
                                    dragLevel = (dragLevel + delta).coerceIn(0.01f, 1f)
                                    onBrightnessChange(dragLevel)
                                }
                                DragHudKind.VOLUME -> {
                                    dragLevel = (dragLevel + delta).coerceIn(0f, 1f)
                                    onVolumeChange(dragLevel)
                                }
                                null -> Unit
                            }
                        },
                    )
                },
        )

        // Live gesture HUD when swiping brightness or volume with controls hidden
        activeDragHud?.let { hud ->
            Surface(
                modifier = Modifier.align(Alignment.Center),
                shape = RoundedCornerShape(16.dp),
                color = Color.Black.copy(alpha = 0.72f),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = when (hud) {
                            DragHudKind.BRIGHTNESS -> PlayerIcons.Brightness
                            DragHudKind.VOLUME -> if (dragLevel <= 0.005f) {
                                PlayerIcons.VolumeOff
                            } else {
                                PlayerIcons.VolumeUp
                            }
                        },
                        contentDescription = null,
                        tint = Color.White,
                        modifier = Modifier.size(26.dp),
                    )
                    Text(
                        text = "${(dragLevel * 100f).roundToInt()}%",
                        color = Color.White,
                        style = MaterialTheme.typography.titleMedium,
                        fontFamily = FontFamily.Monospace,
                    )
                }
            }
        }

        AnimatedVisibility(
            visible = controlsVisible,
            enter = fadeIn(),
            exit = fadeOut(),
            modifier = Modifier.fillMaxSize(),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(
                        Brush.verticalGradient(
                            colors = listOf(
                                Color.Black.copy(alpha = 0.7f),
                                Color.Black.copy(alpha = 0.25f),
                                Color.Black.copy(alpha = 0.78f),
                            ),
                        ),
                    )
                    .systemBarsPadding(),
            ) {
                // Top bar: Back to main menu + episode title
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .align(Alignment.TopCenter)
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(onClick = onBack) {
                        Icon(
                            imageVector = PlayerIcons.ArrowBack,
                            contentDescription = "Back to main menu",
                            tint = Color.White,
                        )
                    }
                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .padding(horizontal = 8.dp),
                    ) {
                        if (state.title.isNotBlank()) {
                            Text(
                                text = state.title,
                                color = Color.White,
                                style = MaterialTheme.typography.titleMedium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (state.subtitle.isNotBlank()) {
                            Text(
                                text = state.subtitle,
                                color = Color.White.copy(alpha = 0.8f),
                                style = MaterialTheme.typography.bodySmall,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }

                // Left side: Brightness slider
                VerticalControlPill(
                    icon = PlayerIcons.Brightness,
                    value = state.brightness,
                    contentDescription = "Screen brightness",
                    onValueChange = { value ->
                        bumpControlsTimer()
                        onBrightnessChange(value)
                    },
                    modifier = Modifier
                        .align(Alignment.CenterStart)
                        .padding(start = 12.dp),
                )

                // Right side: Volume slider
                VerticalControlPill(
                    icon = if (state.volume <= 0.005f) {
                        PlayerIcons.VolumeOff
                    } else {
                        PlayerIcons.VolumeUp
                    },
                    value = state.volume,
                    contentDescription = "Media volume",
                    onValueChange = { value ->
                        bumpControlsTimer()
                        onVolumeChange(value)
                    },
                    modifier = Modifier
                        .align(Alignment.CenterEnd)
                        .padding(end = 12.dp),
                )

                // Center transport controls: -10s, Play/Pause, +10s
                Row(
                    modifier = Modifier.align(Alignment.Center),
                    horizontalArrangement = Arrangement.spacedBy(28.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TransportButton(
                        icon = PlayerIcons.Rewind,
                        label = "-10",
                        contentDescription = "Rewind 10 seconds",
                        onClick = {
                            bumpControlsTimer()
                            onRewind10()
                        },
                    )
                    Box(
                        modifier = Modifier
                            .size(68.dp)
                            .clip(CircleShape)
                            .background(Color.Black.copy(alpha = 0.55f))
                            .clickable {
                                bumpControlsTimer()
                                onTogglePlayPause()
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = if (state.paused) PlayerIcons.Play else PlayerIcons.Pause,
                            contentDescription = if (state.paused) "Play" else "Pause",
                            tint = Color.White,
                            modifier = Modifier.size(40.dp),
                        )
                    }
                    TransportButton(
                        icon = PlayerIcons.Forward,
                        label = "+10",
                        contentDescription = "Forward 10 seconds",
                        onClick = {
                            bumpControlsTimer()
                            onForward10()
                        },
                    )
                }

                // Bottom bar: timeline slider + speed, audio, subtitles, orientation
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .align(Alignment.BottomCenter)
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                ) {
                    val displayedPos = if (isScrubbing) scrubPositionMs else state.positionMs
                    val duration = state.durationMs.coerceAtLeast(1L)

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = formatTimestamp(displayedPos),
                            color = Color.White,
                            style = MaterialTheme.typography.labelMedium,
                            fontFamily = FontFamily.Monospace,
                        )
                        Slider(
                            value = (displayedPos.toFloat() / duration.toFloat()).coerceIn(0f, 1f),
                            onValueChange = { fraction ->
                                isScrubbing = true
                                scrubPositionMs = (fraction * duration).toLong()
                                bumpControlsTimer()
                            },
                            onValueChangeFinished = {
                                val target = scrubPositionMs
                                isScrubbing = false
                                onSeekTo(target)
                                bumpControlsTimer()
                            },
                            colors = SliderDefaults.colors(
                                thumbColor = Color.White,
                                activeTrackColor = Color.White,
                                inactiveTrackColor = Color.White.copy(alpha = 0.35f),
                            ),
                            modifier = Modifier
                                .weight(1f)
                                .padding(horizontal = 10.dp),
                        )
                        Text(
                            text = formatTimestamp(state.durationMs),
                            color = Color.White,
                            style = MaterialTheme.typography.labelMedium,
                            fontFamily = FontFamily.Monospace,
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        val audioLabel = state.audioTracks
                            .firstOrNull { it.id == state.selectedAudioId }
                            ?.lang
                            ?.takeIf { it.isNotBlank() }
                            ?.uppercase(Locale.US)
                            ?.let { "Audio · $it" }
                            ?: "Audio"

                        val subLabel = when (val sid = state.selectedSubtitleId) {
                            null -> "Subs · Off"
                            else -> state.subtitleTracks
                                .firstOrNull { it.id == sid }
                                ?.lang
                                ?.takeIf { it.isNotBlank() }
                                ?.uppercase(Locale.US)
                                ?.let { "Subs · $it" }
                                ?: "Subs · On"
                        }

                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ControlChip(
                                icon = PlayerIcons.Speed,
                                label = formatSpeed(state.speed),
                                contentDescription = "Playback speed",
                                onClick = {
                                    bumpControlsTimer()
                                    activeDialog = PlayerDialog.SPEED
                                },
                            )
                            ControlChip(
                                icon = PlayerIcons.AudioTrack,
                                label = audioLabel,
                                contentDescription = "Audio language",
                                onClick = {
                                    bumpControlsTimer()
                                    activeDialog = PlayerDialog.AUDIO
                                },
                            )
                            ControlChip(
                                icon = PlayerIcons.Subtitles,
                                label = subLabel,
                                contentDescription = "Subtitles",
                                onClick = {
                                    bumpControlsTimer()
                                    activeDialog = PlayerDialog.SUBTITLES
                                },
                            )
                        }

                        Spacer(Modifier.width(8.dp))

                        ControlChip(
                            icon = if (state.isLandscape) {
                                PlayerIcons.FullscreenExit
                            } else {
                                PlayerIcons.Fullscreen
                            },
                            label = if (state.isLandscape) "Small" else "Fullscreen",
                            contentDescription = if (state.isLandscape) {
                                "Switch to vertical small screen"
                            } else {
                                "Switch to horizontal fullscreen"
                            },
                            onClick = {
                                bumpControlsTimer()
                                onToggleOrientation()
                            },
                        )
                    }
                }
            }
        }
        // End-of-episode Next Episode button (shown when auto-play next is disabled).
        val nextReady = state.nextEpisodeReady
        if (nextReady != null) {
            Surface(
                onClick = onPlayNextEpisode,
                shape = RoundedCornerShape(14.dp),
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .systemBarsPadding()
                    .padding(
                        end = 20.dp,
                        bottom = if (controlsVisible) 116.dp else 28.dp,
                    ),
            ) {
                Column(
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
                ) {
                    Text(
                        text = "Next Episode · ${nextReady.code} ▸",
                        color = MaterialTheme.colorScheme.onPrimary,
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                    )
                    if (nextReady.title.isNotBlank()) {
                        Text(
                            text = nextReady.title,
                            color = MaterialTheme.colorScheme.onPrimary.copy(alpha = 0.85f),
                            style = MaterialTheme.typography.bodySmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        } else {
            // Floating Skip Intro / Skip Outro / Next Episode button (visible even when
            // media controls are hidden so you can skip with a single tap).
            state.activeSkip?.let { skip ->
                Surface(
                    onClick = { onSkipAction(skip) },
                    shape = RoundedCornerShape(12.dp),
                    color = MaterialTheme.colorScheme.surface.copy(alpha = 0.92f),
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.primary),
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .systemBarsPadding()
                        .padding(
                            end = 20.dp,
                            bottom = if (controlsVisible) 116.dp else 28.dp,
                        ),
                ) {
                    Text(
                        text = "${skip.label} ▸",
                        color = MaterialTheme.colorScheme.onSurface,
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 18.dp, vertical = 11.dp),
                    )
                }
            }
        }
    }

    when (activeDialog) {
        PlayerDialog.AUDIO -> {
            TrackPickerDialog(
                title = "Audio language",
                options = state.audioTracks.map { it.id to it.label() },
                selectedId = state.selectedAudioId,
                emptyMessage = "No audio tracks found.",
                onSelect = { id ->
                    if (id != null) onSelectAudio(id)
                    activeDialog = null
                    bumpControlsTimer()
                },
                onDismiss = {
                    activeDialog = null
                    bumpControlsTimer()
                },
            )
        }
        PlayerDialog.SUBTITLES -> {
            val options = buildList {
                add(null to "Off (disable subtitles)")
                for (track in state.subtitleTracks) {
                    add(track.id to track.label())
                }
            }
            TrackPickerDialog(
                title = "Subtitles",
                options = options,
                selectedId = state.selectedSubtitleId,
                emptyMessage = "No subtitle tracks found.",
                onSelect = { id ->
                    onSelectSubtitle(id)
                    activeDialog = null
                    bumpControlsTimer()
                },
                onDismiss = {
                    activeDialog = null
                    bumpControlsTimer()
                },
            )
        }
        PlayerDialog.SPEED -> {
            SpeedPickerDialog(
                currentSpeed = state.speed,
                onSelect = { speed ->
                    onSelectSpeed(speed)
                    activeDialog = null
                    bumpControlsTimer()
                },
                onDismiss = {
                    activeDialog = null
                    bumpControlsTimer()
                },
            )
        }
        null -> Unit
    }

    state.remoteResumePrompt?.let { target ->
        RemoteResumeDialog(
            target = target,
            onAccept = { onAcceptRemoteResume(target) },
            onDismiss = { onDismissRemoteResume(target) },
        )
    }
}

@Composable
private fun RemoteResumeDialog(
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
private fun VerticalControlPill(
    icon: ImageVector,
    value: Float,
    contentDescription: String,
    onValueChange: (Float) -> Unit,
    modifier: Modifier = Modifier,
) {
    val latestOnChange by rememberUpdatedState(onValueChange)
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(20.dp))
            .background(Color.Black.copy(alpha = 0.55f))
            .padding(horizontal = 8.dp, vertical = 10.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = Color.White,
            modifier = Modifier.size(20.dp),
        )
        Box(
            modifier = Modifier
                .width(28.dp)
                .height(110.dp)
                .pointerInput(Unit) {
                    detectTapGestures { offset ->
                        val fraction = (1f - (offset.y / size.height.toFloat())).coerceIn(0f, 1f)
                        latestOnChange(fraction)
                    }
                }
                .pointerInput(Unit) {
                    detectVerticalDragGestures { change, _ ->
                        change.consume()
                        val fraction =
                            (1f - (change.position.y / size.height.toFloat())).coerceIn(0f, 1f)
                        latestOnChange(fraction)
                    }
                },
            contentAlignment = Alignment.BottomCenter,
        ) {
            Box(
                modifier = Modifier
                    .width(6.dp)
                    .fillMaxHeight()
                    .clip(RoundedCornerShape(3.dp))
                    .background(Color.White.copy(alpha = 0.3f)),
            )
            Box(
                modifier = Modifier
                    .width(6.dp)
                    .fillMaxHeight(value.coerceIn(0f, 1f))
                    .clip(RoundedCornerShape(3.dp))
                    .background(Color.White),
            )
        }
        Text(
            text = "${(value.coerceIn(0f, 1f) * 100f).roundToInt()}%",
            color = Color.White,
            style = MaterialTheme.typography.labelSmall,
            fontFamily = FontFamily.Monospace,
        )
    }
}

@Composable
private fun TransportButton(
    icon: ImageVector,
    label: String,
    contentDescription: String,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(60.dp)
            .clip(CircleShape)
            .background(Color.Black.copy(alpha = 0.45f))
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = Color.White,
            modifier = Modifier.size(44.dp),
        )
        Text(
            text = label,
            color = Color.White,
            style = MaterialTheme.typography.labelSmall.copy(
                fontWeight = FontWeight.Bold,
                letterSpacing = (-0.3).sp,
            ),
            modifier = Modifier.padding(top = 3.dp),
        )
    }
}

@Composable
private fun ControlChip(
    icon: ImageVector,
    label: String,
    contentDescription: String,
    onClick: () -> Unit,
) {
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(18.dp),
        color = Color.Black.copy(alpha = 0.55f),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                imageVector = icon,
                contentDescription = contentDescription,
                tint = Color.White,
                modifier = Modifier.size(18.dp),
            )
            Spacer(Modifier.width(6.dp))
            Text(
                text = label,
                color = Color.White,
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun TrackPickerDialog(
    title: String,
    options: List<Pair<Int?, String>>,
    selectedId: Int?,
    emptyMessage: String,
    onSelect: (Int?) -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            if (options.isEmpty()) {
                Text(emptyMessage, style = MaterialTheme.typography.bodyMedium)
            } else {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    for ((id, label) in options) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { onSelect(id) }
                                .padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(
                                selected = id == selectedId,
                                onClick = { onSelect(id) },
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
private fun SpeedPickerDialog(
    currentSpeed: Double,
    onSelect: (Double) -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Playback speed") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                for (speed in SPEED_OPTIONS) {
                    val selected = kotlin.math.abs(currentSpeed - speed) < 0.01
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onSelect(speed) }
                            .padding(vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(
                            selected = selected,
                            onClick = { onSelect(speed) },
                        )
                        Text(
                            text = formatSpeed(speed),
                            modifier = Modifier.padding(start = 8.dp),
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("Close") }
        },
    )
}

internal fun formatTimestamp(ms: Long): String {
    val totalSeconds = (ms.coerceAtLeast(0L) / 1000L)
    val hours = totalSeconds / 3600L
    val minutes = (totalSeconds % 3600L) / 60L
    val seconds = totalSeconds % 60L
    return if (hours > 0) {
        String.format(Locale.US, "%d:%02d:%02d", hours, minutes, seconds)
    } else {
        String.format(Locale.US, "%02d:%02d", minutes, seconds)
    }
}

internal fun formatSpeed(speed: Double): String {
    val rounded = kotlin.math.round(speed * 100.0) / 100.0
    return if (rounded % 1.0 == 0.0) {
        String.format(Locale.US, "%.1fx", rounded)
    } else if ((rounded * 10.0) % 1.0 == 0.0) {
        String.format(Locale.US, "%.1fx", rounded)
    } else {
        String.format(Locale.US, "%.2fx", rounded)
    }
}
