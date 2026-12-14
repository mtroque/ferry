package dev.ferry.app.data

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Upsert
import kotlinx.coroutines.flow.Flow

@Dao
interface EpisodeDao {
    @Query("SELECT * FROM episodes WHERE removedAt IS NULL ORDER BY show, season, episode")
    fun observeAll(): Flow<List<EpisodeEntity>>

    @Query("SELECT * FROM episodes ORDER BY show, season, episode")
    suspend fun all(): List<EpisodeEntity>

    @Query("SELECT * FROM episodes WHERE episodeId = :episodeId")
    suspend fun byId(episodeId: String): EpisodeEntity?

    @Upsert
    suspend fun upsert(episodes: List<EpisodeEntity>)

    @Upsert
    suspend fun upsert(episode: EpisodeEntity)

    /**
     * Catalog upsert that preserves local playback state.
     *
     * The catalog and the state are written by different parties (agent vs. this
     * phone), so a catalog refresh must never clobber a position.
     */
    @Query(
        """
        UPDATE episodes SET
          show = :show, mediaType = :mediaType, season = :season, episode = :episode, title = :title,
          sizeBytes = :sizeBytes, durationMs = :durationMs, relPath = :relPath,
          posterId = :posterId, thumbId = :thumbId,
          availableOnPc = :availableOnPc, removedAt = :removedAt
        WHERE episodeId = :episodeId
        """,
    )
    suspend fun updateCatalogFields(
        episodeId: String,
        show: String,
        mediaType: String,
        season: Int,
        episode: Int,
        title: String,
        sizeBytes: Long,
        durationMs: Long?,
        relPath: String,
        posterId: String?,
        thumbId: String?,
        availableOnPc: Boolean,
        removedAt: Long?,
    ): Int

    @Query(
        """
        UPDATE episodes
           SET positionMs = :positionMs,
               stateAt = CASE WHEN :at > stateAt THEN :at ELSE stateAt END
         WHERE episodeId = :episodeId
           AND (stateAt = -1 OR positionMs < :positionMs)
        """,
    )
    suspend fun applyProgress(episodeId: String, positionMs: Long, at: Long): Int

    @Query("UPDATE episodes SET positionMs = :positionMs, stateAt = :at WHERE episodeId = :episodeId")
    suspend fun forceProgress(episodeId: String, positionMs: Long, at: Long): Int

    @Query("UPDATE episodes SET watched = :watched, watchedAt = :at WHERE episodeId = :episodeId")
    suspend fun setWatched(episodeId: String, watched: Boolean, at: Long?)

    @Query("UPDATE episodes SET availableOnPc = :available WHERE episodeId = :episodeId")
    suspend fun setAvailableOnPc(episodeId: String, available: Boolean)

    @Query("UPDATE episodes SET removedAt = :at, availableOnPc = 0 WHERE episodeId = :episodeId")
    suspend fun markRemoved(episodeId: String, at: Long)
}

@Dao
interface EventDao {
    @Insert(onConflict = OnConflictStrategy.ABORT)
    suspend fun enqueue(event: EventEntity): Long

    /** Oldest first: the queue is flushed in insertion order. */
    @Query("SELECT * FROM events ORDER BY id ASC LIMIT :limit")
    suspend fun peek(limit: Int): List<EventEntity>

    @Query("SELECT COUNT(*) FROM events")
    fun observeDepth(): Flow<Int>

    @Query("SELECT COUNT(*) FROM events")
    suspend fun depth(): Int

    @Query("DELETE FROM events WHERE id IN (:ids)")
    suspend fun ack(ids: List<Long>)
}

@Dao
interface DownloadDao {
    @Query("SELECT * FROM downloads")
    fun observeAll(): Flow<List<DownloadEntity>>

    @Query("SELECT * FROM downloads WHERE episodeId = :episodeId")
    suspend fun byId(episodeId: String): DownloadEntity?

    @Query("SELECT * FROM downloads")
    suspend fun observeAllOnce(): List<DownloadEntity>

    @Query("SELECT * FROM downloads WHERE state = :state")
    suspend fun byState(state: DownloadState): List<DownloadEntity>

    /**
     * Bytes already on disk for each incomplete download.
     *
     * The window planner needs these so a download resumed at 80% is costed at its
     * remaining fifth rather than its full size.
     */
    @Query("SELECT episodeId, bytesDownloaded FROM downloads WHERE state != 'COMPLETE'")
    suspend fun partialBytesRows(): List<PartialBytes>

    @Upsert
    suspend fun upsert(download: DownloadEntity)

    /** Progress only, so a running transfer does not rewrite the whole row. */
    @Query(
        """
        UPDATE downloads
           SET bytesDownloaded = :bytesDownloaded,
               totalBytes = :totalBytes,
               state = 'RUNNING',
               updatedAt = :updatedAt
         WHERE episodeId = :episodeId
        """,
    )
    suspend fun updateProgress(
        episodeId: String,
        bytesDownloaded: Long,
        totalBytes: Long,
        updatedAt: Long,
    )

    @Query("DELETE FROM downloads WHERE episodeId = :episodeId")
    suspend fun delete(episodeId: String)
}

/** Projection for [DownloadDao.partialBytesRows]. */
data class PartialBytes(val episodeId: String, val bytesDownloaded: Long)

@Dao
interface MetaDao {
    @Query("SELECT value FROM meta WHERE key = :key")
    suspend fun get(key: String): String?

    @Upsert
    suspend fun put(meta: MetaEntity)
}
