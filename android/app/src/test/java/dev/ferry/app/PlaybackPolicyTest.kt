package dev.ferry.app

import dev.ferry.app.data.EpisodeEntity
import dev.ferry.app.player.ChapterSkipPolicy
import dev.ferry.app.player.IntroAutoSkipController
import dev.ferry.app.player.MediaChapter
import dev.ferry.app.player.MpvPlayer
import dev.ferry.app.player.PlaybackPolicy
import dev.ferry.app.player.RemoteResumePolicy
import dev.ferry.app.player.SkipKind
import dev.ferry.app.player.TrackPreferenceMatcher
import dev.ferry.app.sync.crossesWatchedThreshold
import dev.ferry.app.ui.seasonNameFromRelPath
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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

    @Test
    fun `chapter skip policy detects opening and ending chapters`() {
        val chapters = listOf(
            MediaChapter(0, "Opening", 0L, 109_900L),
            MediaChapter(1, "Episode", 109_900L, 1_515_300L),
            MediaChapter(2, "Ending", 1_515_300L, 1_586_400L),
        )

        val intro = ChapterSkipPolicy.activeSkip(chapters, 15_000L)
        assertEquals(SkipKind.INTRO, intro?.kind)
        assertEquals("Skip Intro", intro?.label)
        assertEquals(109_900L, intro?.targetMs)

        assertNull(ChapterSkipPolicy.activeSkip(chapters, 500_000L))

        val outro = ChapterSkipPolicy.activeSkip(chapters, 1_520_000L)
        assertEquals(SkipKind.OUTRO, outro?.kind)
        assertEquals("Next Episode", outro?.label)
        assertNull(outro?.targetMs)
    }

    @Test
    fun `track preference matcher normalizes language codes and falls back cleanly`() {
        val tracks = listOf(
            MpvPlayer.Track(id = 1, type = "audio", lang = "ja", title = "Japanese", codec = "aac", selected = false),
            MpvPlayer.Track(id = 2, type = "audio", lang = "en-US", title = "English", codec = "aac", selected = true),
        )
        assertEquals(1, TrackPreferenceMatcher.findMatchingTrackId(tracks, "jpn"))
        assertEquals(2, TrackPreferenceMatcher.findMatchingTrackId(tracks, "eng"))
        assertNull(TrackPreferenceMatcher.findMatchingTrackId(tracks, "fra"))
    }

    @Test
    fun `seasonNameFromRelPath extracts arc title when present`() {
        assertEquals(
            "Enies Lobby",
            seasonNameFromRelPath("One Pace/Season 19 - Enies Lobby/One Pace - S19E19 - Title.mkv"),
        )
        assertNull(seasonNameFromRelPath("Show/Season 04/Show - S04E01 - Title.mkv"))
    }

    @Test
    fun `auto skip intro waits for file load and retries if initial seek was dropped`() {
        val chapters = listOf(
            MediaChapter(0, "Opening", 0L, 90_000L),
            MediaChapter(1, "Episode", 90_000L, 1_400_000L),
        )
        val controller = IntroAutoSkipController()
        controller.onEpisodeLoading("ep2")

        // Before MPV_EVENT_FILE_LOADED, chapter callbacks must not trigger a premature seek.
        val beforeLoad = controller.evaluate("ep2", chapters, 0L, autoSkipIntro = true, nowMs = 1_000L)
        assertNull(beforeLoad.autoSeekToMs)

        // Once the file finishes loading at 0ms (auto-played next episode starting with intro),
        // the controller requests an auto-seek to the end of the intro.
        controller.onFileLoaded()
        val firstAttempt = controller.evaluate("ep2", chapters, 0L, autoSkipIntro = true, nowMs = 1_100L)
        assertEquals(90_000L, firstAttempt.autoSeekToMs)
        assertNull(firstAttempt.visibleSkip)

        // Within cooldown, it waits without spamming seeks.
        val tooSoon = controller.evaluate("ep2", chapters, 100L, autoSkipIntro = true, nowMs = 1_300L)
        assertNull(tooSoon.autoSeekToMs)

        // If mpv dropped the initial seek and playback is still inside the intro after cooldown,
        // the controller retries the seek.
        val retry = controller.evaluate("ep2", chapters, 500L, autoSkipIntro = true, nowMs = 1_600L)
        assertEquals(90_000L, retry.autoSeekToMs)

        // Once playback reaches the target, the skip is confirmed.
        val landed = controller.evaluate("ep2", chapters, 90_000L, autoSkipIntro = true, nowMs = 1_700L)
        assertNull(landed.autoSeekToMs)
        assertNull(landed.visibleSkip)

        // If the user intentionally scrubs back into the intro after confirmation,
        // it does NOT auto-skip again and instead shows the manual Skip Intro button.
        val scrubbedBack = controller.evaluate("ep2", chapters, 15_000L, autoSkipIntro = true, nowMs = 5_000L)
        assertNull(scrubbedBack.autoSeekToMs)
        assertEquals(SkipKind.INTRO, scrubbedBack.visibleSkip?.kind)
    }

    @Test
    fun `remote resume policy detects further same-episode and later-episode syncs`() {
        fun ep(num: Int, posMs: Long = 0L, watched: Boolean = false) = EpisodeEntity(
            episodeId = "ep$num",
            show = "One Pace",
            season = 1,
            episode = num,
            title = "Episode $num",
            sizeBytes = 1000L,
            durationMs = 1_400_000L,
            relPath = "One Pace/Season 01/ep$num.mkv",
            posterId = null,
            thumbId = null,
            availableOnPc = true,
            removedAt = null,
            positionMs = posMs,
            watched = watched,
        )

        // Same episode further ahead on phone (18:00 vs tablet's 05:00).
        val sameEpTarget = RemoteResumePolicy.findLaterSync(
            currentEpisodeId = "ep1",
            currentPositionMs = 300_000L,
            currentMarkedWatched = false,
            orderedShowEpisodes = listOf(ep(1, posMs = 1_080_000L), ep(2)),
            downloadedEpisodeIds = setOf("ep1", "ep2"),
        )
        assertEquals("ep1", sameEpTarget?.episodeId)
        assertTrue(sameEpTarget?.isSameEpisode == true)
        assertEquals(1_080_000L - PlaybackPolicy.RESUME_BACKOFF_MS, sameEpTarget?.positionMs)

        // Minor difference within threshold should not prompt.
        val tinyDiff = RemoteResumePolicy.findLaterSync(
            currentEpisodeId = "ep1",
            currentPositionMs = 300_000L,
            currentMarkedWatched = false,
            orderedShowEpisodes = listOf(ep(1, posMs = 305_000L), ep(2)),
            downloadedEpisodeIds = setOf("ep1", "ep2"),
        )
        assertNull(tinyDiff)

        // Later episode in the same show watched to 10:00 on phone.
        val laterEpTarget = RemoteResumePolicy.findLaterSync(
            currentEpisodeId = "ep1",
            currentPositionMs = 300_000L,
            currentMarkedWatched = false,
            orderedShowEpisodes = listOf(
                ep(1, posMs = 1_400_000L, watched = true),
                ep(2, posMs = 600_000L, watched = false),
                ep(3),
            ),
            downloadedEpisodeIds = setOf("ep1", "ep2"),
        )
        assertEquals("ep2", laterEpTarget?.episodeId)
        assertFalse(laterEpTarget?.isSameEpisode == true)
        assertTrue(laterEpTarget?.isDownloaded == true)
        assertEquals(600_000L - PlaybackPolicy.RESUME_BACKOFF_MS, laterEpTarget?.positionMs)

        // Current episode finished on phone, next episode not started yet.
        val nextEpTarget = RemoteResumePolicy.findLaterSync(
            currentEpisodeId = "ep1",
            currentPositionMs = 300_000L,
            currentMarkedWatched = false,
            orderedShowEpisodes = listOf(
                ep(1, posMs = 1_400_000L, watched = true),
                ep(2, posMs = 0L, watched = false),
            ),
            downloadedEpisodeIds = setOf("ep1"),
        )
        assertEquals("ep2", nextEpTarget?.episodeId)
        assertEquals(0L, nextEpTarget?.positionMs)
        assertFalse(nextEpTarget?.isDownloaded == true)
    }
}
