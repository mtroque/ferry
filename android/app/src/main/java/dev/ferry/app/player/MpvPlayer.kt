package dev.ferry.app.player

import android.content.Context
import android.util.Log
import android.view.Surface
import dev.jdtech.mpv.MPVLib
import java.io.File

/**
 * libmpv wrapper.
 *
 * libmpv rather than ExoPlayer because anime fan releases carry styled ASS subtitles,
 * which ExoPlayer renders badly — that is the whole reason this app exists rather than a
 * Jellyfin client.
 *
 * The binding is `dev.jdtech.mpv:libmpv` (Findroid's). Its API was read off the
 * published .aar with javap rather than recalled: 1.0.0 exposes an instance obtained
 * from `MPVLib.create(context)`, and an `EventObserver` whose end-of-file signal
 * arrives through `event(MPV_EVENT_END_FILE)` rather than a dedicated callback.
 */
class MpvPlayer(private val context: Context) {

    interface Listener {
        fun onPositionChanged(positionMs: Long) {}
        fun onDurationChanged(durationMs: Long) {}
        fun onPausedChanged(paused: Boolean) {}
        fun onEndFile() {}
    }

    private var mpv: MPVLib? = null
    private var listener: Listener? = null

    private val observer = object : MPVLib.EventObserver {
        override fun eventProperty(property: String) {}

        override fun eventProperty(property: String, value: Long) {
            when (property) {
                "time-pos" -> listener?.onPositionChanged(value * 1000)
                "duration" -> listener?.onDurationChanged(value * 1000)
            }
        }

        override fun eventProperty(property: String, value: Double) {
            when (property) {
                "time-pos" -> listener?.onPositionChanged((value * 1000).toLong())
                "duration" -> listener?.onDurationChanged((value * 1000).toLong())
            }
        }

        override fun eventProperty(property: String, value: Boolean) {
            if (property == "pause") listener?.onPausedChanged(value)
        }

        override fun eventProperty(property: String, value: String) {}

        override fun event(eventId: Int) {
            if (eventId == MPVLib.MpvEvent.MPV_EVENT_END_FILE) listener?.onEndFile()
        }
    }

    fun create(listener: Listener) {
        this.listener = listener
        val instance = MPVLib.create(context) ?: error("libmpv failed to initialise")

        val configDir = File(context.filesDir, "mpv").apply { mkdirs() }
        instance.setOptionString("config", "yes")
        instance.setOptionString("config-dir", configDir.absolutePath)

        // Playback is always from app-private storage, so let mpv pick hardware
        // decoding where it is safe and fall back on its own.
        instance.setOptionString("vo", "gpu")
        instance.setOptionString("gpu-context", "android")
        instance.setOptionString("hwdec", "auto-safe")
        instance.setOptionString("ao", "audiotrack,opensles")

        // Styled ASS subtitles, rendered as the release intended: no override, and use
        // the fonts embedded in the file.
        instance.setOptionString("sub-auto", "fuzzy")
        instance.setOptionString("sub-ass-override", "no")
        instance.setOptionString("embeddedfonts", "yes")

        instance.setOptionString("keep-open", "always")
        instance.setOptionString("save-position-on-quit", "no")

        instance.init()
        instance.addObserver(observer)
        instance.observeProperty("time-pos", MPVLib.MpvFormat.MPV_FORMAT_DOUBLE)
        instance.observeProperty("duration", MPVLib.MpvFormat.MPV_FORMAT_DOUBLE)
        instance.observeProperty("pause", MPVLib.MpvFormat.MPV_FORMAT_FLAG)

        mpv = instance
    }

    fun attachSurface(surface: Surface) {
        val instance = mpv ?: return
        instance.attachSurface(surface)
        instance.setOptionString("force-window", "yes")
        instance.setOptionString("vid", "auto")
    }

    fun detachSurface() {
        val instance = mpv ?: return
        instance.setOptionString("vid", "no")
        instance.setOptionString("force-window", "no")
        instance.detachSurface()
    }

    fun play(file: File, startAtMs: Long) {
        val instance = mpv ?: return
        if (startAtMs > 0) instance.setOptionString("start", "+${startAtMs / 1000.0}")
        instance.command(arrayOf("loadfile", file.absolutePath))
    }

    fun setPaused(paused: Boolean) {
        mpv?.setPropertyBoolean("pause", paused)
    }

    fun isPaused(): Boolean = mpv?.getPropertyBoolean("pause") ?: true

    fun positionMs(): Long = ((mpv?.getPropertyDouble("time-pos") ?: 0.0) * 1000).toLong()

    fun durationMs(): Long = ((mpv?.getPropertyDouble("duration") ?: 0.0) * 1000).toLong()

    fun seekTo(positionMs: Long) {
        mpv?.command(arrayOf("seek", (positionMs / 1000.0).toString(), "absolute"))
    }

    fun cycleSubtitles() {
        mpv?.command(arrayOf("cycle", "sub"))
    }

    fun cycleAudio() {
        mpv?.command(arrayOf("cycle", "audio"))
    }

    fun destroy() {
        val instance = mpv ?: return
        mpv = null
        try {
            instance.removeObserver(observer)
            instance.command(arrayOf("stop"))
            instance.destroy()
        } catch (e: Exception) {
            Log.w("MpvPlayer", "destroy: ${e.message}")
        }
        listener = null
    }
}
