package dev.ferry.app

import dev.ferry.app.data.EpisodeEntity
import dev.ferry.app.download.DownloadWindow
import dev.ferry.app.download.DownloadWindow.WINDOW_SIZE
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The automatic download window, Kotlin side.
 *
 * Deliberately the same cases as `packages/shared/test/window.test.ts`: a part-watched
 * season, a window running over a season boundary, a window running off the end of the
 * catalog, the other device moving the window, and a device with no room. If these two
 * files ever disagree, the phone and the tablet are holding different episodes.
 */
class DownloadWindowTest {

    private val GB = 1024L * 1024 * 1024

    private fun ep(
        season: Int,
        episode: Int,
        show: String = "One Piece",
        watched: Boolean = false,
        removedAt: Long? = null,
        sizeBytes: Long = GB,
    ) = EpisodeEntity(
        episodeId = "%s-s%02de%02d".format(show, season, episode),
        show = show,
        season = season,
        episode = episode,
        title = "E$episode",
        sizeBytes = sizeBytes,
        durationMs = 1_420_000,
        relPath = "x.mkv",
        posterId = null,
        thumbId = null,
        availableOnPc = true,
        removedAt = removedAt,
        watched = watched,
    )

    /** `seasons` seasons of `per` episodes, with everything up to (s,e) watched. */
    private fun library(
        seasons: Int,
        per: Int,
        watchedThroughSeason: Int = 0,
        watchedThroughEpisode: Int = 0,
        show: String = "One Piece",
    ): List<EpisodeEntity> = buildList {
        for (s in 1..seasons) {
            for (e in 1..per) {
                val watched =
                    s < watchedThroughSeason ||
                        (s == watchedThroughSeason && e <= watchedThroughEpisode)
                add(ep(s, e, show = show, watched = watched))
            }
        }
    }

    // --- targetSet ---------------------------------------------------------

    @Test
    fun `a fresh library takes the first 20 in show order`() {
        val target = DownloadWindow.targetSet(library(3, 24))
        assertEquals(WINDOW_SIZE, target.size)
        assertEquals(1, target.first().season)
        assertEquals(1, target.first().episode)
        assertEquals(20, target.last().episode)
    }

    @Test
    fun `mid-season - the window starts at the next unwatched episode`() {
        val target = DownloadWindow.targetSet(library(3, 24, 1, 8))
        assertEquals(WINDOW_SIZE, target.size)
        assertEquals(1 to 9, target.first().season to target.first().episode)
        // 9..24 of season 1 is 16 episodes, so it reaches into season 2.
        assertEquals(2 to 4, target.last().season to target.last().episode)
    }

    @Test
    fun `the last episode of a season - the window runs straight into the next one`() {
        val target = DownloadWindow.targetSet(library(3, 24, 1, 23))
        assertEquals(1 to 24, target[0].season to target[0].episode)
        assertEquals(2 to 1, target[1].season to target[1].episode)
        assertEquals(WINDOW_SIZE, target.size)
    }

    @Test
    fun `a watched gap in the middle is skipped, not counted`() {
        val episodes = library(1, 24).map {
            if (it.episode == 3 || it.episode == 4) it.copy(watched = true) else it
        }
        val target = DownloadWindow.targetSet(episodes)
        assertEquals(
            listOf(1, 2, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22),
            target.map { it.episode },
        )
    }

    @Test
    fun `no next season - the window is simply shorter than 20`() {
        val target = DownloadWindow.targetSet(library(1, 10))
        assertEquals(10, target.size)
        assertEquals(1 to 10, target.last().season to target.last().episode)
    }

    @Test
    fun `a fully watched show contributes nothing`() {
        val target = DownloadWindow.targetSet(library(2, 5, 2, 5))
        assertTrue(target.isEmpty())
    }

    @Test
    fun `episodes deleted from the PC are skipped, so the window never parks on a hole`() {
        val episodes = library(1, 24).map {
            if (it.episode <= 2) it.copy(availableOnPc = false, removedAt = 1000) else it
        }
        val target = DownloadWindow.targetSet(episodes)
        assertEquals(3, target.first().episode)
        assertEquals(WINDOW_SIZE, target.size)
    }

    @Test
    fun `each show gets its own window`() {
        val episodes = library(1, 30) + library(1, 30, show = "Frieren")
        val target = DownloadWindow.targetSet(episodes)
        assertEquals(WINDOW_SIZE, target.count { it.show == "One Piece" })
        assertEquals(WINDOW_SIZE, target.count { it.show == "Frieren" })
    }

    @Test
    fun `excluded shows are omitted from the target set and become prunable`() {
        val episodes = library(1, 30) + library(1, 30, show = "Frieren")
        val target = DownloadWindow.targetSet(episodes, excludedShows = setOf("One Piece"))
        assertEquals(0, target.count { it.show == "One Piece" })
        assertEquals(WINDOW_SIZE, target.count { it.show == "Frieren" })

        val have = listOf(ep(1, 1, show = "One Piece").episodeId, ep(1, 1, show = "Frieren").episodeId)
        assertEquals(
            listOf(ep(1, 1, show = "One Piece").episodeId),
            DownloadWindow.prunable(have, target),
        )
    }

    @Test
    fun `show order is by season then episode, not by catalog order`() {
        val shuffled = listOf(ep(2, 1), ep(1, 2), ep(1, 1), ep(2, 2))
        val target = DownloadWindow.targetSet(shuffled, size = 4)
        assertEquals(
            listOf(1 to 1, 1 to 2, 2 to 1, 2 to 2),
            target.map { it.season to it.episode },
        )
    }

    // --- the other device advancing progress -------------------------------

    @Test
    fun `the window slides forward without this device playing anything`() {
        val before = DownloadWindow.targetSet(library(2, 24))
        assertEquals(1, before.first().episode)
        assertEquals(1 to 20, before.last().season to before.last().episode)

        // The tablet watched 1-3; this device re-synced and recomputed.
        val after = DownloadWindow.targetSet(library(2, 24, 1, 3))
        assertEquals(1 to 4, after.first().season to after.first().episode)
        assertEquals(1 to 23, after.last().season to after.last().episode)
    }

    @Test
    fun `what the other device watched becomes prunable here`() {
        val have = listOf(1, 2, 3, 4).map { ep(1, it).episodeId }

        // Nothing to prune while they are all still in the window.
        assertEquals(emptyList<String>(), DownloadWindow.prunable(have, DownloadWindow.targetSet(library(2, 24))))

        val after = DownloadWindow.targetSet(library(2, 24, 1, 3))
        assertEquals(
            listOf(1, 2, 3).map { ep(1, it).episodeId }.sorted(),
            DownloadWindow.prunable(have, after),
        )
    }

    @Test
    fun `an episode in an earlier season the window has passed is prunable`() {
        val target = DownloadWindow.targetSet(library(3, 24, 2, 24))
        assertEquals(
            listOf(ep(1, 5).episodeId),
            DownloadWindow.prunable(listOf(ep(1, 5).episodeId), target),
        )
    }

    // --- storage -----------------------------------------------------------

    @Test
    fun `everything fits - the whole target set is fetched`() {
        val target = DownloadWindow.targetSet(library(1, 5))
        val plan = DownloadWindow.plan(target, emptySet(), freeBytes = 100 * GB, reserveBytes = 2 * GB)
        assertEquals(5, plan.fetch.size)
        assertTrue(plan.skippedForSpace.isEmpty())
        assertEquals(0L, plan.shortfallBytes)
        assertTrue(plan.fitsEverything)
    }

    @Test
    fun `low storage - fetch in show order as far as it fits, and report the rest`() {
        val target = DownloadWindow.targetSet(library(1, 10))
        val plan = DownloadWindow.plan(target, emptySet(), freeBytes = 5 * GB, reserveBytes = 2 * GB)

        // 3 GB usable, 1 GB each.
        assertEquals(listOf(1, 2, 3), plan.fetch.map { it.episode })
        assertEquals(7, plan.skippedForSpace.size)
        // The shortfall covers the whole target set, not just the first episode to miss.
        assertEquals(7 * GB, plan.shortfallBytes)
        assertTrue(!plan.fitsEverything)
    }

    @Test
    fun `a later episode is never taken ahead of an earlier one that did not fit`() {
        val target = listOf(ep(1, 1, sizeBytes = 10 * GB), ep(1, 2, sizeBytes = GB))
        val plan = DownloadWindow.plan(target, emptySet(), freeBytes = 5 * GB, reserveBytes = 0)
        // Episode 2 would have fitted; taking it would mean watching out of order.
        assertTrue(plan.fetch.isEmpty())
        assertEquals(2, plan.skippedForSpace.size)
    }

    @Test
    fun `no room at all is a notice, not a failure`() {
        val target = DownloadWindow.targetSet(library(1, 3))
        val plan = DownloadWindow.plan(target, emptySet(), freeBytes = GB, reserveBytes = 2 * GB)
        assertTrue(plan.fetch.isEmpty())
        assertTrue(plan.shortfallBytes > 0)
    }

    @Test
    fun `the reserve is never spent`() {
        val target = listOf(ep(1, 1, sizeBytes = 3 * GB))
        val plan = DownloadWindow.plan(target, emptySet(), freeBytes = 4 * GB, reserveBytes = 2 * GB)
        assertTrue(plan.fetch.isEmpty())
    }

    @Test
    fun `what is already on disk costs nothing`() {
        val target = DownloadWindow.targetSet(library(1, 3)).map { it.copy(sizeBytes = 3 * GB) }
        val plan = DownloadWindow.plan(
            target,
            have = setOf(target[0].episodeId, target[1].episodeId),
            freeBytes = 5 * GB,
            reserveBytes = 0,
        )
        assertEquals(2, plan.alreadyHave.size)
        assertEquals(1, plan.fetch.size)
    }

    @Test
    fun `a resumed download only needs its remaining bytes`() {
        val target = listOf(ep(1, 1, sizeBytes = 10 * GB))
        val plan = DownloadWindow.plan(
            target,
            emptySet(),
            freeBytes = 3 * GB,
            partialBytes = { 8 * GB },
            reserveBytes = 0,
        )
        assertEquals(1, plan.fetch.size)
    }

    @Test
    fun `an episode with no known size is costed at a sane default`() {
        val target = listOf(ep(1, 1, sizeBytes = 0))
        assertEquals(
            1,
            DownloadWindow.plan(target, emptySet(), freeBytes = 100 * GB, reserveBytes = 0).fetch.size,
        )
        assertTrue(
            DownloadWindow.plan(target, emptySet(), freeBytes = 1024, reserveBytes = 0).fetch.isEmpty(),
        )
    }

    @Test
    fun `pinned episodes are included even when their franchise is excluded`() {
        val movies = listOf(
            ep(0, 1, show = "Marvel"),
            ep(0, 2, show = "Marvel"),
            ep(0, 3, show = "Marvel", watched = true),
        )
        val target = DownloadWindow.targetSet(
            episodes = movies,
            excludedShows = setOf("Marvel"),
            pinnedEpisodeIds = setOf(movies[1].episodeId, movies[2].episodeId),
        )
        // Movie 2 is included despite Marvel being excluded; Movie 3 is watched so still omitted.
        assertEquals(listOf(movies[1].episodeId), target.map { it.episodeId })
    }

    @Test
    fun `priorityOrder places prioritized episodes ahead of normal show order`() {
        val target = DownloadWindow.targetSet(library(1, 5))
        val plan = DownloadWindow.plan(
            target = target,
            have = emptySet(),
            freeBytes = 100 * GB,
            reserveBytes = 0,
            priorityOrder = listOf(target[3].episodeId, target[1].episodeId),
        )
        assertEquals(listOf(4, 2, 1, 3, 5), plan.fetch.map { it.episode })
    }
}
