package dev.ferry.app

import dev.ferry.app.player.PlaybackPolicy
import dev.ferry.app.sync.crossesWatchedThreshold
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PlaybackPolicyTest {

    private val twentyMinutes = 20 * 60 * 1000L

    @Test
    fun `resume starts 3 seconds before the saved position`() {
        assertEquals(
            60_000L - PlaybackPolicy.RESUME_BACKOFF_MS,
            PlaybackPolicy.resumePositionMs(60_000, twentyMinutes),
        )
    }

    @Test
    fun `a position inside the first few seconds resumes from the start`() {
        assertEquals(0L, PlaybackPolicy.resumePositionMs(0, twentyMinutes))
        assertEquals(0L, PlaybackPolicy.resumePositionMs(1_500, twentyMinutes))
    }

    @Test
    fun `resume never goes negative`() {
        assertTrue(PlaybackPolicy.resumePositionMs(5_001, twentyMinutes) >= 0)
    }

    @Test
    fun `a finished episode starts over instead of resuming into the credits`() {
        val finished = (twentyMinutes * 0.95).toLong()
        assertEquals(0L, PlaybackPolicy.resumePositionMs(finished, twentyMinutes))
    }

    @Test
    fun `watched at ninety percent, and not before`() {
        assertTrue(PlaybackPolicy.shouldMarkWatched((twentyMinutes * 0.9).toLong(), twentyMinutes))
        assertFalse(PlaybackPolicy.shouldMarkWatched((twentyMinutes * 0.89).toLong(), twentyMinutes))
        // An unknown duration can never mark anything watched.
        assertFalse(PlaybackPolicy.shouldMarkWatched(twentyMinutes, 0))
    }

    @Test
    fun `the player and the sync layer agree on what watched means`() {
        for (fraction in listOf(0.0, 0.5, 0.8999, 0.9, 0.95, 1.0)) {
            val position = (twentyMinutes * fraction).toLong()
            assertEquals(
                "disagreement at $fraction",
                PlaybackPolicy.shouldMarkWatched(position, twentyMinutes),
                crossesWatchedThreshold(position, twentyMinutes),
            )
        }
    }

    @Test
    fun `saves are throttled to the interval but not skipped`() {
        val now = 1_000_000L
        // Due: 10 s since the last save.
        assertTrue(PlaybackPolicy.shouldSave(lastSavedMs = 1_000, positionMs = 11_000, now = now, lastSaveAt = now - 10_000))
        // Not due yet.
        assertFalse(PlaybackPolicy.shouldSave(lastSavedMs = 1_000, positionMs = 11_000, now = now, lastSaveAt = now - 9_000))
        // Nothing changed: nothing to save, however long it has been.
        assertFalse(PlaybackPolicy.shouldSave(lastSavedMs = 11_000, positionMs = 11_000, now = now, lastSaveAt = 0))
    }
}
