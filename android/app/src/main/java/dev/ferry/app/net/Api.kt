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

/**
 * Artwork references are content hashes (`sha256` of the stored JPEG), not paths.
 * See packages/shared/src/artwork.ts.
 */
@Serializable
data class ArtworkRefsDto(val poster: String? = null, val thumb: String? = null, val still: String? = null)

@Serializable
data class CatalogEpisodeDto(
    val id: String,
    val show: String,
    val mediaType: String = "series",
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
data class PlaybackPreferencesDto(
    val speed: Double = 1.0,
    val audioLang: String? = null,
    val subtitleLang: String? = null,
    val subtitlesEnabled: Boolean? = null,
    val updatedAt: Long = 0,
)

@Serializable
data class SyncRequestDto(
    val deviceId: String,
    val cursor: String,
    val events: List<SyncEventDto>,
    val showPreferences: Map<String, PlaybackPreferencesDto>? = null,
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
    /**
     * More changes are waiting past `cursor`: call again straight away.
     *
     * A Vercel function response is capped at 4.5 MB, so a full catch-up arrives in
     * pages. Defaults to false so an older server still parses.
     */
    val hasMore: Boolean = false,
    val showPreferences: Map<String, PlaybackPreferencesDto>? = null,
)

// --- enrollment ---------------------------------------------------------------

@Serializable
data class EnrollRedeemRequestDto(
    val code: String,
    val deviceId: String,
    val name: String = "",
)

@Serializable
data class DeviceDto(
    val id: String,
    val name: String = "",
    val role: String = "device",
    val createdAt: Long = 0,
    val lastSeenAt: Long? = null,
    val revokedAt: Long? = null,
)

@Serializable
data class EnrollRedeemResponseDto(
    /** Returned exactly once; the server keeps only its hash. */
    val token: String,
    val device: DeviceDto,
)

@Serializable
data class ApiErrorDto(val error: String = "", val detail: String? = null)

@Serializable
data class HealthDto(
    val ok: Boolean,
    val service: String = "",
    val version: String = "",
    val time: Long = 0,
    @SerialName("episodes") val episodes: Int? = null,
)
