package dev.ferry.app.data

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

/**
 * The phone's cache of the server's catalog plus its own playback state.
 *
 * `episodeId` is the content-derived ID from docs/episode-id.md and is the primary key
 * everywhere, so a file renamed on the PC is still the same row here.
 */
@Entity(tableName = "episodes", indices = [Index("show", "season", "episode")])
data class EpisodeEntity(
    @PrimaryKey val episodeId: String,
    val show: String,
    /** "series" or "movie" — defaults to "series" for existing rows and older servers. */
    val mediaType: String = "series",
    val season: Int,
    val episode: Int,
    val title: String,
    val sizeBytes: Long,
    val durationMs: Long?,
    val relPath: String,
    /**
     * Artwork ids: `sha256` of the JPEG bytes the server holds, not paths on the PC.
     * That is what lets the library draw itself with the PC switched off, and what
     * makes the on-disk artwork cache safe to keep for ever.
     */
    val posterId: String?,
    val thumbId: String?,
    /** The bytes exist on the PC. Says nothing about whether the PC is reachable. */
    val availableOnPc: Boolean,
    val removedAt: Long?,
    // --- local playback state, merged from /sync and from this device's playback ---
    val positionMs: Long = 0,
    val stateAt: Long = -1,
    val watched: Boolean = false,
    val watchedAt: Long? = null,
) {
    val isMovie: Boolean get() = mediaType == "movie"
}

/**
 * The offline event queue. Every playback event lands here **before** any network
 * attempt, and a row is deleted only after the server has accepted it.
 */
@Entity(tableName = "events", indices = [Index("createdAt")])
data class EventEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    /** "progress" | "watched" | "unwatched" */
    val type: String,
    val episodeId: String,
    val positionMs: Long,
    val durationMs: Long,
    /** Stamped at enqueue time from the device clock: the only ordering authority. */
    val at: Long,
    val createdAt: Long,
)

enum class DownloadState { QUEUED, RUNNING, COMPLETE, FAILED }

@Entity(tableName = "downloads")
data class DownloadEntity(
    @PrimaryKey val episodeId: String,
    val localPath: String,
    val bytesDownloaded: Long,
    val totalBytes: Long,
    val state: DownloadState,
    val error: String?,
    val updatedAt: Long,
)

/** Cursor and other small scalars that are not worth a DataStore round trip. */
@Entity(tableName = "meta")
data class MetaEntity(
    @PrimaryKey val key: String,
    val value: String,
)
