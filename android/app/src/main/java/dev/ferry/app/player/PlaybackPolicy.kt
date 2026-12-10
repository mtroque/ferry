package dev.ferry.app.player

import dev.ferry.app.data.EpisodeEntity
import dev.ferry.app.net.WATCHED_THRESHOLD

/**
 * The three playback numbers, in one place so they can be unit-tested without a player.
 *
 * WATCHED_THRESHOLD is shared with the server and the agent through the same constant
 * value, so "watched" cannot mean different things on different sides.
 */
object PlaybackPolicy {
    /** Save position at least this often while playing. */
    const val SAVE_INTERVAL_MS = 10_000L

    /** Resume this far before the saved position, so you re-hear the last line. */
    const val RESUME_BACKOFF_MS = 3_000L

    /** Below this, treat playback as "not really started" and resume from zero. */
    const val MIN_RESUME_MS = 5_000L

    fun resumePositionMs(savedMs: Long, durationMs: Long): Long {
        if (savedMs < MIN_RESUME_MS) return 0
        // Finished last time: start over rather than resuming into the credits.
        if (durationMs > 0 && savedMs >= durationMs * WATCHED_THRESHOLD) return 0
        return (savedMs - RESUME_BACKOFF_MS).coerceAtLeast(0)
    }

    fun shouldMarkWatched(positionMs: Long, durationMs: Long): Boolean =
        durationMs > 0 && positionMs >= durationMs * WATCHED_THRESHOLD

    /** Should a position change be persisted yet? */
    fun shouldSave(lastSavedMs: Long, positionMs: Long, now: Long, lastSaveAt: Long): Boolean {
        if (positionMs == lastSavedMs) return false
        return now - lastSaveAt >= SAVE_INTERVAL_MS
    }
}

data class MediaChapter(
    val index: Int,
    val title: String,
    val startMs: Long,
    val endMs: Long,
)

enum class SkipKind {
    INTRO,
    OUTRO,
}

data class SkipAction(
    val kind: SkipKind,
    val chapterIndex: Int,
    val label: String,
    /** Target seek position in ms, or null to advance to the next episode. */
    val targetMs: Long?,
)

/**
 * Classifies embedded MKV chapters (e.g. "Opening", "OP", "Intro", "Ending", "ED")
 * into actionable skip prompts. Pure Kotlin so it is unit-tested without libmpv.
 */
object ChapterSkipPolicy {

    private val INTRO_REGEX = Regex(
        """^(op|opening|intro|prologue|title\s*sequence|recap)(\s*\d*|\s*[-:].*|\s+(theme|credits|song))?$""",
        RegexOption.IGNORE_CASE,
    )

    private val OUTRO_REGEX = Regex(
        """^(ed|ending|outro|credits|end\s*credits|preview|next\s*episode)(\s*\d*|\s*[-:].*|\s+(theme|credits|song))?$""",
        RegexOption.IGNORE_CASE,
    )

    fun activeSkip(chapters: List<MediaChapter>, positionMs: Long): SkipAction? {
        if (chapters.isEmpty()) return null
        val current = chapters.lastOrNull { positionMs >= it.startMs && positionMs < it.endMs }
            ?: return null
        val title = current.title.trim()
        if (title.isEmpty()) return null

        val nextChapter = chapters.getOrNull(current.index + 1)
        return when {
            INTRO_REGEX.matches(title) && nextChapter != null -> SkipAction(
                kind = SkipKind.INTRO,
                chapterIndex = current.index,
                label = "Skip Intro",
                targetMs = nextChapter.startMs,
            )
            OUTRO_REGEX.matches(title) -> SkipAction(
                kind = SkipKind.OUTRO,
                chapterIndex = current.index,
                label = if (nextChapter != null) "Skip Outro" else "Next Episode",
                targetMs = nextChapter?.startMs,
            )
            else -> null
        }
    }
}

/**
 * Matches remembered audio/subtitle language preferences against the tracks available
 * on the next episode. Handles ISO-639-1 ("en", "ja") and ISO-639-2 ("eng", "jpn")
 * variants, as well as falling back to track title when a track carries no language tag.
 */
object TrackPreferenceMatcher {
    private val ALIASES: Map<String, String> = mapOf(
        "en" to "eng", "eng" to "eng", "english" to "eng",
        "ja" to "jpn", "jp" to "jpn", "jpn" to "jpn", "japanese" to "jpn",
        "es" to "spa", "spa" to "spa", "spanish" to "spa",
        "fr" to "fra", "fre" to "fra", "fra" to "fra", "french" to "fra",
        "de" to "deu", "ger" to "deu", "deu" to "deu", "german" to "deu",
        "ko" to "kor", "kor" to "kor", "korean" to "kor",
        "zh" to "zho", "chi" to "zho", "zho" to "zho", "chinese" to "zho",
        "pt" to "por", "por" to "por", "portuguese" to "por",
        "it" to "ita", "ita" to "ita", "italian" to "ita",
        "ru" to "rus", "rus" to "rus", "russian" to "rus",
        "ar" to "ara", "ara" to "ara", "arabic" to "ara",
        "id" to "ind", "ind" to "ind", "indonesian" to "ind",
    )

    /** Extract a stable preference key from a track (preferring lang, falling back to title). */
    fun keyFor(lang: String?, title: String?): String? {
        val cleanedLang = lang?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanedLang != null) return normalize(cleanedLang)
        return title?.trim()?.takeIf { it.isNotEmpty() }?.lowercase()
    }

    fun normalize(raw: String): String {
        val base = raw.trim().lowercase().substringBefore('-').substringBefore('_')
        return ALIASES[base] ?: base
    }

    /**
     * Find the id of the first track whose language (or title) matches [preferredKey],
     * or null if no matching track is available on this episode.
     */
    fun findMatchingTrackId(tracks: List<MpvPlayer.Track>, preferredKey: String?): Int? {
        if (preferredKey.isNullOrBlank() || tracks.isEmpty()) return null
        val target = normalize(preferredKey)
        // First pass: exact normalized language match
        tracks.firstOrNull { track ->
            val lang = track.lang?.trim()?.takeIf { it.isNotEmpty() }
            lang != null && normalize(lang) == target
        }?.let { return it.id }
        // Second pass: title match (for releases that omit lang tags and put it in title)
        tracks.firstOrNull { track ->
            val title = track.title?.trim()?.lowercase()
            title != null && (title == preferredKey.lowercase() || normalize(title) == target)
        }?.let { return it.id }
        return null
    }
}

/**
 * Coordinates automatic intro skipping across episode loads and auto-play transitions.
 *
 * libmpv fires `chapter-list/count` and `MPV_EVENT_FILE_LOADED` asynchronously — and a
 * `seek` issued right as a new file loads can be dropped before playback becomes seekable.
 * This controller:
 *  1. Ignores chapter/position events until the new file has finished loading.
 *  2. Does not permanently mark a chapter as skipped until playback actually lands near
 *     the skip target, retrying after a short cooldown if mpv dropped the initial seek.
 *  3. Once confirmed (or manually skipped), will not re-skip if the user scrubs back.
 */
class IntroAutoSkipController {
    data class SkipEvaluation(
        val autoSeekToMs: Long?,
        val visibleSkip: SkipAction?,
    )

    private data class PendingSkip(
        val key: String,
        val targetMs: Long,
        val attempts: Int,
        val lastAttemptAtMs: Long,
    )

    private var currentEpisodeId: String = ""
    private var fileLoaded: Boolean = false
    private val confirmedKeys = mutableSetOf<String>()
    private var pending: PendingSkip? = null

    val isFileLoaded: Boolean
        @Synchronized get() = fileLoaded

    @Synchronized
    fun onEpisodeLoading(episodeId: String) {
        currentEpisodeId = episodeId
        fileLoaded = false
        pending = null
    }

    @Synchronized
    fun onFileLoaded() {
        fileLoaded = true
    }

    @Synchronized
    fun markManualSkip(episodeId: String, chapterIndex: Int) {
        confirmedKeys.add("$episodeId:$chapterIndex")
        pending = null
    }

    @Synchronized
    fun evaluate(
        episodeId: String,
        chapters: List<MediaChapter>,
        positionMs: Long,
        autoSkipIntro: Boolean,
        nowMs: Long,
    ): SkipEvaluation {
        if (!fileLoaded || episodeId != currentEpisodeId) {
            return SkipEvaluation(autoSeekToMs = null, visibleSkip = null)
        }

        val activePending = pending
        if (activePending != null && positionMs >= activePending.targetMs - CONFIRM_TOLERANCE_MS) {
            confirmedKeys.add(activePending.key)
            pending = null
        }

        val skip = ChapterSkipPolicy.activeSkip(chapters, positionMs)
        if (skip != null && skip.kind == SkipKind.INTRO && autoSkipIntro && skip.targetMs != null) {
            val key = "$episodeId:${skip.chapterIndex}"
            if (key !in confirmedKeys) {
                val p = pending
                return when {
                    p == null || p.key != key -> {
                        pending = PendingSkip(
                            key = key,
                            targetMs = skip.targetMs,
                            attempts = 1,
                            lastAttemptAtMs = nowMs,
                        )
                        SkipEvaluation(autoSeekToMs = skip.targetMs, visibleSkip = null)
                    }
                    p.attempts < MAX_ATTEMPTS && nowMs - p.lastAttemptAtMs >= RETRY_INTERVAL_MS -> {
                        pending = p.copy(attempts = p.attempts + 1, lastAttemptAtMs = nowMs)
                        SkipEvaluation(autoSeekToMs = skip.targetMs, visibleSkip = null)
                    }
                    p.attempts < MAX_ATTEMPTS -> {
                        SkipEvaluation(autoSeekToMs = null, visibleSkip = null)
                    }
                    else -> {
                        SkipEvaluation(autoSeekToMs = null, visibleSkip = skip)
                    }
                }
            }
        }

        return SkipEvaluation(autoSeekToMs = null, visibleSkip = skip)
    }

    companion object {
        const val CONFIRM_TOLERANCE_MS = 1_500L
        const val RETRY_INTERVAL_MS = 400L
        const val MAX_ATTEMPTS = 5
    }
}

data class RemoteSyncTarget(
    val episodeId: String,
    val show: String,
    val season: Int,
    val episode: Int,
    val title: String,
    val positionMs: Long,
    val isSameEpisode: Boolean,
    val isDownloaded: Boolean,
) {
    /** Stable key used to avoid re-prompting for the exact same dismissed sync point. */
    val key: String get() = "$episodeId:$positionMs"
}

/**
 * Detects when another device has progressed further in the same show than the
 * episode/position currently open in the player.
 */
object RemoteResumePolicy {
    /** Minimum lead (in ms) on the same episode before prompting to jump ahead. */
    const val SAME_EPISODE_THRESHOLD_MS = 15_000L

    fun findLaterSync(
        currentEpisodeId: String,
        currentPositionMs: Long,
        currentMarkedWatched: Boolean,
        orderedShowEpisodes: List<EpisodeEntity>,
        downloadedEpisodeIds: Set<String>,
    ): RemoteSyncTarget? {
        val currentIdx = orderedShowEpisodes.indexOfFirst { it.episodeId == currentEpisodeId }
        if (currentIdx < 0) return null
        val updatedCurrent = orderedShowEpisodes[currentIdx]

        // 1. Check if any later episode in the show has progress or has been watched.
        var furthestLaterIdx = -1
        for (i in (currentIdx + 1) until orderedShowEpisodes.size) {
            val ep = orderedShowEpisodes[i]
            if (ep.watched || ep.positionMs >= PlaybackPolicy.MIN_RESUME_MS) {
                furthestLaterIdx = i
            }
        }
        if (furthestLaterIdx >= 0) {
            val furthest = orderedShowEpisodes[furthestLaterIdx]
            if (furthest.watched) {
                val after = orderedShowEpisodes.getOrNull(furthestLaterIdx + 1) ?: return null
                val resumePos = PlaybackPolicy.resumePositionMs(after.positionMs, after.durationMs ?: 0L)
                return RemoteSyncTarget(
                    episodeId = after.episodeId,
                    show = after.show,
                    season = after.season,
                    episode = after.episode,
                    title = after.title,
                    positionMs = resumePos,
                    isSameEpisode = false,
                    isDownloaded = after.episodeId in downloadedEpisodeIds,
                )
            }
            val resumePos = PlaybackPolicy.resumePositionMs(furthest.positionMs, furthest.durationMs ?: 0L)
            return RemoteSyncTarget(
                episodeId = furthest.episodeId,
                show = furthest.show,
                season = furthest.season,
                episode = furthest.episode,
                title = furthest.title,
                positionMs = resumePos,
                isSameEpisode = false,
                isDownloaded = furthest.episodeId in downloadedEpisodeIds,
            )
        }

        // 2. Check if the current episode was finished on another device.
        if (updatedCurrent.watched && !currentMarkedWatched) {
            val next = orderedShowEpisodes.getOrNull(currentIdx + 1)
            if (next != null) {
                val resumePos = PlaybackPolicy.resumePositionMs(next.positionMs, next.durationMs ?: 0L)
                return RemoteSyncTarget(
                    episodeId = next.episodeId,
                    show = next.show,
                    season = next.season,
                    episode = next.episode,
                    title = next.title,
                    positionMs = resumePos,
                    isSameEpisode = false,
                    isDownloaded = next.episodeId in downloadedEpisodeIds,
                )
            }
        }

        // 3. Check if the current episode is meaningfully further ahead on another device.
        if (updatedCurrent.positionMs > currentPositionMs + SAME_EPISODE_THRESHOLD_MS) {
            val resumePos = PlaybackPolicy.resumePositionMs(
                updatedCurrent.positionMs,
                updatedCurrent.durationMs ?: 0L,
            )
            if (resumePos > currentPositionMs + 5_000L) {
                return RemoteSyncTarget(
                    episodeId = updatedCurrent.episodeId,
                    show = updatedCurrent.show,
                    season = updatedCurrent.season,
                    episode = updatedCurrent.episode,
                    title = updatedCurrent.title,
                    positionMs = resumePos,
                    isSameEpisode = true,
                    isDownloaded = true,
                )
            }
        }

        return null
    }
}
