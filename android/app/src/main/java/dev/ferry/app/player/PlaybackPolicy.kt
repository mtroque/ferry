package dev.ferry.app.player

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
