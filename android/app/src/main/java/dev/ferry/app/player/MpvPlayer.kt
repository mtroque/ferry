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

    data class Track(
        val id: Int,
        val type: String,
        val lang: String?,
        val title: String?,
        val codec: String?,
        val selected: Boolean,
    ) {
        fun label(): String {
            val parts = buildList {
                if (!title.isNullOrBlank()) add(title)
                if (!lang.isNullOrBlank() && title?.contains(lang, ignoreCase = true) != true) {
                    add(lang.uppercase())
                }
                if (isEmpty()) add("Track $id")
                if (!codec.isNullOrBlank()) add("[${codec.uppercase()}]")
            }
            return parts.joinToString(" · ")
        }
    }

    interface Listener {
        fun onPositionChanged(positionMs: Long) {}
        fun onDurationChanged(durationMs: Long) {}
        fun onPausedChanged(paused: Boolean) {}
        fun onSpeedChanged(speed: Double) {}
        fun onTracksChanged(
            audioTracks: List<Track>,
            subtitleTracks: List<Track>,
            selectedAudioId: Int?,
            selectedSubtitleId: Int?,
        ) {}
        fun onChaptersChanged(chapters: List<MediaChapter>) {}
        fun onFileLoaded() {}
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
                "track-list/count" -> notifyTracksChanged()
                "chapter-list/count" -> notifyChaptersChanged()
            }
        }

        override fun eventProperty(property: String, value: Double) {
            when (property) {
                "time-pos" -> listener?.onPositionChanged((value * 1000).toLong())
                "duration" -> listener?.onDurationChanged((value * 1000).toLong())
                "speed" -> listener?.onSpeedChanged(value)
            }
        }

        override fun eventProperty(property: String, value: Boolean) {
            when (property) {
                "pause" -> listener?.onPausedChanged(value)
                "sub-visibility" -> notifyTracksChanged()
                "eof-reached" -> if (value) listener?.onEndFile()
            }
        }

        override fun eventProperty(property: String, value: String) {
            when (property) {
                "aid", "sid" -> notifyTracksChanged()
            }
        }

        override fun event(eventId: Int) {
            when (eventId) {
                MPVLib.MpvEvent.MPV_EVENT_FILE_LOADED -> {
                    listener?.onFileLoaded()
                    notifyTracksChanged()
                    notifyChaptersChanged()
                }
            }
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

        // Network cache for direct LAN streaming from the PC media host (used when playing
        // an item before its local download completes). Harmless for local files.
        instance.setOptionString("cache", "yes")
        instance.setOptionString("demuxer-max-bytes", "64MiB")
        instance.setOptionString("demuxer-readahead-secs", "30")

        instance.init()
        instance.addObserver(observer)
        instance.observeProperty("time-pos", MPVLib.MpvFormat.MPV_FORMAT_DOUBLE)
        instance.observeProperty("duration", MPVLib.MpvFormat.MPV_FORMAT_DOUBLE)
        instance.observeProperty("pause", MPVLib.MpvFormat.MPV_FORMAT_FLAG)
        instance.observeProperty("eof-reached", MPVLib.MpvFormat.MPV_FORMAT_FLAG)
        instance.observeProperty("speed", MPVLib.MpvFormat.MPV_FORMAT_DOUBLE)
        instance.observeProperty("track-list/count", MPVLib.MpvFormat.MPV_FORMAT_INT64)
        instance.observeProperty("chapter-list/count", MPVLib.MpvFormat.MPV_FORMAT_INT64)
        instance.observeProperty("aid", MPVLib.MpvFormat.MPV_FORMAT_STRING)
        instance.observeProperty("sid", MPVLib.MpvFormat.MPV_FORMAT_STRING)
        instance.observeProperty("sub-visibility", MPVLib.MpvFormat.MPV_FORMAT_FLAG)

        mpv = instance
    }

    fun attachSurface(surface: Surface) {
        val instance = mpv ?: return
        instance.attachSurface(surface)
        instance.setOptionString("force-window", "yes")
        instance.setOptionString("vid", "auto")
    }

    fun setSurfaceSize(width: Int, height: Int) {
        if (width <= 0 || height <= 0) return
        mpv?.setPropertyString("android-surface-size", "${width}x${height}")
    }

    fun detachSurface() {
        val instance = mpv ?: return
        instance.setOptionString("vid", "no")
        instance.setOptionString("force-window", "no")
        instance.detachSurface()
    }

    fun play(file: File, startAtMs: Long) = play(file.absolutePath, startAtMs)

    fun play(source: String, startAtMs: Long) {
        val instance = mpv ?: return
        instance.setOptionString(
            "start",
            if (startAtMs > 0) "+${startAtMs / 1000.0}" else "none",
        )
        instance.command(arrayOf("loadfile", source))
        instance.setPropertyBoolean("pause", false)
    }

    fun setPaused(paused: Boolean) {
        mpv?.setPropertyBoolean("pause", paused)
    }

    fun isPaused(): Boolean = mpv?.getPropertyBoolean("pause") ?: true

    fun positionMs(): Long = ((mpv?.getPropertyDouble("time-pos") ?: 0.0) * 1000).toLong()

    fun durationMs(): Long = ((mpv?.getPropertyDouble("duration") ?: 0.0) * 1000).toLong()

    fun seekTo(positionMs: Long) {
        mpv?.command(arrayOf("seek", (positionMs.coerceAtLeast(0) / 1000.0).toString(), "absolute"))
    }

    fun seekBy(deltaMs: Long) {
        mpv?.command(arrayOf("seek", (deltaMs / 1000.0).toString(), "relative"))
    }

    fun setSpeed(speed: Double) {
        mpv?.setPropertyDouble("speed", speed)
    }

    fun speed(): Double = mpv?.getPropertyDouble("speed") ?: 1.0

    fun setAudioTrack(trackId: Int) {
        mpv?.setPropertyString("aid", trackId.toString())
        notifyTracksChanged()
    }

    fun setSubtitleTrack(trackId: Int?) {
        val instance = mpv ?: return
        if (trackId == null) {
            instance.setPropertyString("sid", "no")
        } else {
            instance.setPropertyBoolean("sub-visibility", true)
            instance.setPropertyString("sid", trackId.toString())
        }
        notifyTracksChanged()
    }

    fun cycleSubtitles() {
        mpv?.command(arrayOf("cycle", "sub"))
    }

    fun cycleAudio() {
        mpv?.command(arrayOf("cycle", "audio"))
    }

    private fun notifyTracksChanged() {
        val instance = mpv ?: return
        val cb = listener ?: return
        val count = instance.getPropertyInt("track-list/count") ?: 0
        val audio = mutableListOf<Track>()
        val subs = mutableListOf<Track>()
        for (i in 0 until count) {
            val type = instance.getPropertyString("track-list/$i/type") ?: continue
            if (type != "audio" && type != "sub") continue
            val id = instance.getPropertyInt("track-list/$i/id") ?: continue
            val track = Track(
                id = id,
                type = type,
                lang = instance.getPropertyString("track-list/$i/lang"),
                title = instance.getPropertyString("track-list/$i/title"),
                codec = instance.getPropertyString("track-list/$i/codec"),
                selected = instance.getPropertyBoolean("track-list/$i/selected") ?: false,
            )
            if (type == "audio") audio += track else subs += track
        }
        val selectedAudio = instance.getPropertyString("aid")?.toIntOrNull()
            ?: audio.firstOrNull { it.selected }?.id
        val subVisible = instance.getPropertyBoolean("sub-visibility") ?: true
        val selectedSub = if (!subVisible) {
            null
        } else {
            instance.getPropertyString("sid")?.toIntOrNull()
                ?: subs.firstOrNull { it.selected }?.id
        }
        cb.onTracksChanged(audio, subs, selectedAudio, selectedSub)
    }

    private fun notifyChaptersChanged() {
        val instance = mpv ?: return
        val cb = listener ?: return
        val count = instance.getPropertyInt("chapter-list/count") ?: 0
        if (count <= 0) {
            cb.onChaptersChanged(emptyList())
            return
        }
        val totalDurationMs = ((instance.getPropertyDouble("duration") ?: 0.0) * 1000).toLong()
        val raw = (0 until count).map { i ->
            val title = instance.getPropertyString("chapter-list/$i/title").orEmpty().trim()
            val startMs = ((instance.getPropertyDouble("chapter-list/$i/time") ?: 0.0) * 1000)
                .toLong()
                .coerceAtLeast(0L)
            title to startMs
        }
        val chapters = raw.mapIndexed { i, (title, startMs) ->
            val endMs = if (i + 1 < raw.size) {
                raw[i + 1].second
            } else if (totalDurationMs > startMs) {
                totalDurationMs
            } else {
                Long.MAX_VALUE
            }
            MediaChapter(index = i, title = title, startMs = startMs, endMs = endMs)
        }
        cb.onChaptersChanged(chapters)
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
