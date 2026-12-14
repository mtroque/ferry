package dev.ferry.app.sync

import dev.ferry.app.data.EpisodeDao
import dev.ferry.app.data.EpisodeEntity
import dev.ferry.app.data.EventDao
import dev.ferry.app.data.EventEntity
import dev.ferry.app.data.FerryDatabase
import dev.ferry.app.data.MetaDao
import dev.ferry.app.data.MetaEntity
import dev.ferry.app.data.PlaybackPrefs
import dev.ferry.app.data.SettingsStore
import dev.ferry.app.net.CatalogEpisodeDto
import dev.ferry.app.net.EpisodeStateDto
import dev.ferry.app.net.PlaybackPreferencesDto
import dev.ferry.app.net.SyncTransport
import dev.ferry.app.net.SyncEventDto
import dev.ferry.app.player.PlaybackPolicy
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import dev.ferry.app.net.WATCHED_THRESHOLD
import kotlinx.coroutines.flow.Flow

/**
 * The offline queue and its flush.
 *
 * Every playback event is written to Room **before** any network attempt, and rows are
 * deleted only after the server has accepted them — which is why the server's merge
 * rules must be duplicate-safe, and why re-flushing a batch is harmless.
 */
class SyncRepository(
    private val episodes: EpisodeDao,
    private val events: EventDao,
    private val api: SyncTransport,
    private val settings: SettingsStore,
    private val meta: MetaDao? = null,
    private val now: () -> Long = System::currentTimeMillis,
) {
    /** Up to this many events per flush; the server rejects more than 5000. */
    private val batchSize = 500

    val queueDepth: Flow<Int> get() = events.observeDepth()

    // -----------------------------------------------------------------------
    // Enqueueing. These never touch the network.
    // -----------------------------------------------------------------------

    suspend fun recordProgress(episodeId: String, positionMs: Long, durationMs: Long) {
        val at = now()
        events.enqueue(
            EventEntity(
                type = "progress",
                episodeId = episodeId,
                positionMs = positionMs,
                durationMs = durationMs,
                at = at,
                createdAt = at,
            ),
        )
        // Apply locally straight away so the UI does not wait for a round trip.
        episodes.applyProgress(episodeId, positionMs, at)
        if (crossesWatchedThreshold(positionMs, durationMs)) markWatchedLocally(episodeId, at)
    }

    suspend fun recordWatched(episodeId: String) {
        val at = now()
        events.enqueue(EventEntity(type = "watched", episodeId = episodeId, positionMs = 0, durationMs = 0, at = at, createdAt = at))
        markWatchedLocally(episodeId, at)
    }

    suspend fun recordUnwatched(episodeId: String) {
        val at = now()
        events.enqueue(EventEntity(type = "unwatched", episodeId = episodeId, positionMs = 0, durationMs = 0, at = at, createdAt = at))
        val existing = episodes.byId(episodeId)
        if (existing != null && existing.watched && at > (existing.watchedAt ?: -1)) {
            episodes.setWatched(episodeId, watched = false, at = at)
            episodes.forceProgress(episodeId, positionMs = 0L, at = maxOf(existing.stateAt, at))
        }
    }

    /**
     * Reset an episode or movie back to unwatched at 0 ms, even when it only had partial
     * progress (`watched == false`, `positionMs > 0`).
     *
     * Because the server's progress merge is furthest-position-wins and `unwatched` only
     * fires from `watched == true`, resetting partial progress enqueues a `watched` at `at`
     * followed by `unwatched` at `at + 1`. The server folds both into a single change row
     * (`positionMs = 0, watched = false, watchedAt = at + 1`) and rejects older progress
     * from other devices with `ev.at <= watchedAt`.
     */
    suspend fun recordResetProgress(episodeId: String) {
        val existing = episodes.byId(episodeId)
        val at = maxOf(now(), (existing?.watchedAt ?: -1L) + 1L)
        val resetAt: Long
        if (existing?.watched == true) {
            events.enqueue(EventEntity(type = "unwatched", episodeId = episodeId, positionMs = 0, durationMs = 0, at = at, createdAt = at))
            resetAt = at
        } else {
            events.enqueue(EventEntity(type = "watched", episodeId = episodeId, positionMs = 0, durationMs = 0, at = at, createdAt = at))
            resetAt = at + 1L
            events.enqueue(EventEntity(type = "unwatched", episodeId = episodeId, positionMs = 0, durationMs = 0, at = resetAt, createdAt = resetAt))
        }
        if (existing != null) {
            episodes.setWatched(episodeId, watched = false, at = resetAt)
            episodes.forceProgress(episodeId, positionMs = 0L, at = maxOf(existing.stateAt, resetAt))
        }
    }

    private suspend fun markWatchedLocally(episodeId: String, at: Long) {
        val existing = episodes.byId(episodeId) ?: return
        // Mirrors the server rule: ties go to watched, and a stale event cannot
        // resurrect a flag an explicit reset cleared.
        if (existing.watched) {
            if (at > (existing.watchedAt ?: -1)) episodes.setWatched(episodeId, watched = true, at = at)
        } else if (at >= (existing.watchedAt ?: -1)) {
            episodes.setWatched(episodeId, watched = true, at = at)
        }
    }

    // -----------------------------------------------------------------------
    // Flushing
    // -----------------------------------------------------------------------

    data class FlushResult(val pushed: Int, val applied: Int, val remaining: Int)

    /**
     * Push queued events and apply whatever came back. Returns null when the server was
     * unreachable or refused the batch, leaving the queue untouched for next time.
     *
     * The loop runs until the queue is drained *and* the feed says there is nothing
     * left: a Vercel function response is capped at 4.5 MB, so a device that has been
     * offline for a week catches up over several pages rather than one giant reply.
     * `hasMore` is the only thing that changed about the protocol - the cursor was
     * already "the last seq you saw", so paging needed no new concept.
     */
    private val flushMutex = Mutex()

    suspend fun flush(): FlushResult? = flushMutex.withLock {
        if (!settings.current().configured) return@withLock null
        // Migrate legacy opt-out settings before applying incoming catalog changes so
        // media already on this device keeps its setting while newly discovered media
        // defaults to Auto-sync off.
        settings.ensureAutoSyncOptInMigrated(episodes.all().mapTo(HashSet()) { it.show })

        var pushed = 0
        var applied = 0
        var pages = 0
        while (true) {
            val batch = events.peek(batchSize)
            val cursor = readCursor()
            val currentSettings = settings.current()
            val localShowPrefs = currentSettings.showPlaybackPrefs
                .filterValues { it.updatedAt > 0L }
                .mapValues { (_, p) ->
                    PlaybackPreferencesDto(
                        speed = p.speed,
                        audioLang = p.audioLang,
                        subtitleLang = p.subtitleLang,
                        subtitlesEnabled = p.subtitlesEnabled,
                        updatedAt = p.updatedAt,
                    )
                }
                .takeIf { it.isNotEmpty() }
            val response = try {
                api.sync(cursor, batch.map { it.toDto(currentSettings.deviceId) }, localShowPrefs)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Rows stay in the queue. The next flush retries them.
                return@withLock null
            }

            // Acknowledged only after a 2xx.
            if (batch.isNotEmpty()) events.ack(batch.map { it.id })
            pushed += batch.size

            response.showPreferences?.let { remote ->
                settings.mergeShowPlaybackPrefs(
                    remote.mapValues { (_, p) ->
                        PlaybackPrefs(
                            speed = p.speed,
                            audioLang = p.audioLang,
                            subtitleLang = p.subtitleLang,
                            subtitlesEnabled = p.subtitlesEnabled,
                            updatedAt = p.updatedAt,
                        )
                    },
                )
            }

            for (change in response.changes) {
                when (change.kind) {
                    "catalog" -> change.episode?.let { applyCatalog(it) }
                    "removed" -> episodes.markRemoved(change.episodeId, now())
                    "state" -> change.state?.let { applyState(it) }
                }
                applied += 1
            }
            writeCursor(response.cursor)
            pages += 1

            val queueDrained = batch.size < batchSize
            if (queueDrained && !response.hasMore) {
                return@withLock FlushResult(pushed, applied, events.depth())
            }
            // A server that always claims hasMore would otherwise spin for ever.
            if (pages > MAX_PAGES) return@withLock FlushResult(pushed, applied, events.depth())
        }
        @Suppress("UNREACHABLE_CODE")
        null
    }

    private suspend fun applyCatalog(dto: CatalogEpisodeDto) {
        // Update the catalog fields in place when the row exists, so a refresh can
        // never clobber a locally held position.
        val updated = episodes.updateCatalogFields(
            episodeId = dto.id,
            show = dto.show,
            mediaType = dto.mediaType,
            season = dto.season,
            episode = dto.episode,
            title = dto.title,
            sizeBytes = dto.sizeBytes,
            durationMs = dto.durationMs,
            relPath = dto.relPath,
            posterId = dto.artwork.poster,
            thumbId = dto.artwork.thumb,
            availableOnPc = dto.availableOnPc,
            removedAt = dto.removedAt,
        )
        if (updated == 0) {
            episodes.upsert(
                EpisodeEntity(
                    episodeId = dto.id,
                    show = dto.show,
                    mediaType = dto.mediaType,
                    season = dto.season,
                    episode = dto.episode,
                    title = dto.title,
                    sizeBytes = dto.sizeBytes,
                    durationMs = dto.durationMs,
                    relPath = dto.relPath,
                    posterId = dto.artwork.poster,
                    thumbId = dto.artwork.thumb,
                    availableOnPc = dto.availableOnPc,
                    removedAt = dto.removedAt,
                ),
            )
        }
    }

    private suspend fun applyState(state: EpisodeStateDto) {
        val existing = episodes.byId(state.episodeId) ?: return
        val remoteReset = !state.watched &&
            state.watchedAt != null &&
            state.watchedAt > (existing.watchedAt ?: -1L) &&
            state.at >= existing.stateAt
        if (remoteReset) {
            episodes.forceProgress(state.episodeId, state.positionMs, state.at)
        } else if (existing.stateAt == -1L || state.positionMs > existing.positionMs) {
            episodes.applyProgress(state.episodeId, state.positionMs, maxOf(state.at, existing.stateAt))
        }
        // The server is authoritative about watched: it has seen every device's events.
        if (state.watched != existing.watched || state.watchedAt != existing.watchedAt) {
            episodes.setWatched(state.episodeId, state.watched, state.watchedAt)
        }
    }

    private suspend fun readCursor(): String = meta?.get(FerryDatabase.KEY_CURSOR) ?: cursorFallback

    private suspend fun writeCursor(cursor: String) {
        if (meta != null) meta.put(MetaEntity(FerryDatabase.KEY_CURSOR, cursor)) else cursorFallback = cursor
    }

    /** Used when no MetaDao was injected (tests). */
    private var cursorFallback: String = "0"

    private companion object {
        /**
         * A full catch-up is a few hundred pages at most; past that the server is
         * misbehaving and spinning is worse than stopping.
         */
        const val MAX_PAGES = 1000
    }
}

fun crossesWatchedThreshold(positionMs: Long, durationMs: Long): Boolean =
    PlaybackPolicy.shouldMarkWatched(positionMs, durationMs)

private fun EventEntity.toDto(deviceId: String): SyncEventDto = when (type) {
    "progress" -> SyncEventDto(
        type = "progress",
        episodeId = episodeId,
        at = at,
        positionMs = positionMs,
        durationMs = durationMs,
        deviceId = deviceId,
    )
    else -> SyncEventDto(type = type, episodeId = episodeId, at = at, deviceId = deviceId)
}
