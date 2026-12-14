package dev.ferry.app.download

import dev.ferry.app.data.EpisodeEntity

/**
 * The automatic download window.
 *
 * One rule, the same on this device and the other one, with no per-show settings:
 *
 * > each device keeps the **next 20 unwatched episodes** of each show downloaded,
 * > in show order.
 *
 * "Show order" is `(season, episode)` ascending. "Unwatched" is the merged watched flag
 * from the server, which is why the target set is recomputed after every sync: the
 * tablet finishing three episodes slides the phone's window forward by three, without
 * the phone playing anything.
 *
 * This is a hand-mirror of `packages/shared/src/window.ts`, and
 * `DownloadWindowTest.kt` asserts the same cases as `window.test.ts` so the two cannot
 * drift apart. Pure functions, no Android types, no I/O - the storage check and the
 * deleting live in [DownloadRepository].
 */
object DownloadWindow {

    /** How many unwatched episodes of each show a device keeps downloaded. */
    const val WINDOW_SIZE = 20

    /** Free space never consumed by downloads, so the device stays usable. */
    const val STORAGE_RESERVE_BYTES = 2L * 1024 * 1024 * 1024

    /** What an episode is assumed to cost when the catalog has no size for it yet. */
    const val ASSUMED_EPISODE_BYTES = 350L * 1024 * 1024

    /** Show order: season, then episode, then id so the order is total and stable. */
    val showOrder: Comparator<EpisodeEntity> =
        compareBy({ it.season }, { it.episode }, { it.episodeId })

    /** Order across shows: alphabetical by show name, then show order within each show. */
    private val targetOrder: Comparator<EpisodeEntity> =
        compareBy<EpisodeEntity> { it.show }.then(showOrder)

    /**
     * The target set: the first [size] unwatched episodes of each enabled show, in show order,
     * plus any unwatched episodes explicitly pinned by the user (for example, selecting
     * individual movies in a franchise whose Auto-sync is turned off).
     *
     * Episodes `cleanup` has already deleted from the PC are skipped rather than
     * counted - the bytes are gone for good, so counting them would park the window on
     * top of a hole and stop it ever filling. Shows in [excludedShows] are omitted from the
     * automatic window so the user can opt specific series or franchises out on this device.
     */
    fun targetSet(
        episodes: List<EpisodeEntity>,
        size: Int = WINDOW_SIZE,
        excludedShows: Set<String> = emptySet(),
        pinnedEpisodeIds: Set<String> = emptySet(),
    ): List<EpisodeEntity> {
        val eligible = episodes.filter { it.availableOnPc && it.removedAt == null && !it.watched }
        val autoSelected = eligible
            .filter { it.show !in excludedShows }
            .groupBy { it.show }
            .toSortedMap()
            .values
            .flatMap { forShow -> forShow.sortedWith(showOrder).take(size) }

        if (pinnedEpisodeIds.isEmpty()) return autoSelected

        val included = autoSelected.mapTo(HashSet()) { it.episodeId }
        val pinnedExtras = eligible
            .filter { it.episodeId in pinnedEpisodeIds && it.episodeId !in included }
            .sortedWith(targetOrder)
        return if (pinnedExtras.isEmpty()) autoSelected else (autoSelected + pinnedExtras).sortedWith(targetOrder)
    }

    /**
     * Local copies that should be deleted: anything held that is not in the target set.
     *
     * That is one rule covering both cases - an episode that has been watched, and an
     * episode in an earlier season the window has moved past.
     */
    fun prunable(have: Collection<String>, target: List<EpisodeEntity>): List<String> {
        val keep = target.mapTo(HashSet()) { it.episodeId }
        return have.filterNot { it in keep }.sorted()
    }

    data class Plan(
        /** In show order, and only as far as the free space goes. */
        val fetch: List<EpisodeEntity>,
        /** In the target set, but there is no room. A notice in the UI, never an error. */
        val skippedForSpace: List<EpisodeEntity>,
        /** Bytes still needed to hold the whole target set. 0 when it all fits. */
        val shortfallBytes: Long,
        /** Target-set members already complete on disk. */
        val alreadyHave: List<EpisodeEntity>,
    ) {
        val fitsEverything: Boolean get() = skippedForSpace.isEmpty()
    }

    /**
     * Decide what to actually fetch.
     *
     * Episodes are taken in show order until the budget runs out, and the rest are
     * reported rather than attempted: "the next three fit" is far more useful than a
     * disk that fills and fails on episode nine. A later episode is never taken ahead
     * of an earlier one that did not fit, because that would mean watching out of order.
     */
    fun plan(
        target: List<EpisodeEntity>,
        have: Set<String>,
        freeBytes: Long,
        partialBytes: (String) -> Long = { 0 },
        reserveBytes: Long = STORAGE_RESERVE_BYTES,
        priorityOrder: List<String> = emptyList(),
    ): Plan {
        var budget = freeBytes - reserveBytes
        val fetch = mutableListOf<EpisodeEntity>()
        val skipped = mutableListOf<EpisodeEntity>()
        val held = mutableListOf<EpisodeEntity>()
        var shortfall = 0L

        val priorityRank = if (priorityOrder.isEmpty()) {
            emptyMap()
        } else {
            priorityOrder.withIndex().associate { (idx, id) -> id to idx }
        }
        val orderedTarget = if (priorityRank.isEmpty()) {
            target.sortedWith(targetOrder)
        } else {
            target.sortedWith(
                compareBy<EpisodeEntity> { priorityRank[it.episodeId] ?: Int.MAX_VALUE }
                    .then(targetOrder),
            )
        }

        for (episode in orderedTarget) {
            if (episode.episodeId in have) {
                held += episode
                continue
            }
            // Only the remaining bytes count: a download resumed at 80% needs a fifth
            // of the room a fresh one does.
            val total = if (episode.sizeBytes > 0) episode.sizeBytes else ASSUMED_EPISODE_BYTES
            val need = (total - partialBytes(episode.episodeId)).coerceAtLeast(0)

            if (need > budget) {
                skipped += episode
                // Include any existing reserve deficit once (when budget starts negative),
                // then zero the budget so each subsequent skipped episode adds its full need.
                shortfall += need - budget
                budget = 0
                continue
            }
            budget -= need
            fetch += episode
        }

        return Plan(
            fetch = fetch,
            skippedForSpace = skipped,
            shortfallBytes = shortfall,
            alreadyHave = held,
        )
    }
}
