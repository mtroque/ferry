package dev.ferry.app.net

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * Wire types, mirroring packages/shared/src/types.ts by hand.
 *
 * `ignoreUnknownKeys` matches the server's forward-compatibility promise: unknown
 * fields are ignored, unknown event *types* are not.
 */
val FerryJson = Json {
    ignoreUnknownKeys = true
    encodeDefaults = true
    explicitNulls = false
}

/** Progress at or beyond this fraction of the duration also marks an episode watched. */
const val WATCHED_THRESHOLD = 0.9

@Serializable
data class ArtworkRefsDto(val poster: String? = null, val thumb: String? = null, val still: String? = null)

@Serializable
data class CatalogEpisodeDto(
    val id: String,
    val show: String,
    val season: Int,
    val episode: Int,
    val title: String,
    val sizeBytes: Long,
    val durationMs: Long? = null,
    val relPath: String,
    val artwork: ArtworkRefsDto = ArtworkRefsDto(),
    val availableOnPc: Boolean = true,
    val removedAt: Long? = null,
    val updatedAt: Long = 0,
)

@Serializable
data class EpisodeStateDto(
    val episodeId: String,
    val positionMs: Long,
    val durationMs: Long,
    val at: Long,
    val watched: Boolean,
    val watchedAt: Long? = null,
)

@Serializable
data class SyncEventDto(
    val type: String,
    val episodeId: String,
    val at: Long,
    val positionMs: Long? = null,
    val durationMs: Long? = null,
    val deviceId: String? = null,
)

@Serializable
data class SyncRequestDto(
    val deviceId: String,
    val cursor: String,
    val events: List<SyncEventDto>,
)

@Serializable
data class SyncChangeDto(
    val seq: Long,
    val kind: String,
    val episodeId: String,
    val state: EpisodeStateDto? = null,
    val episode: CatalogEpisodeDto? = null,
)

@Serializable
data class SyncResponseDto(
    val cursor: String,
    val serverTime: Long,
    val changes: List<SyncChangeDto>,
)

@Serializable
data class CatalogResponseDto(val episodes: List<CatalogEpisodeDto>)

@Serializable
data class HealthDto(
    val ok: Boolean,
    val service: String = "",
    val version: String = "",
    val time: Long = 0,
    @SerialName("episodes") val episodes: Int? = null,
)
