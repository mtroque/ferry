package dev.ferry.app.net

import dev.ferry.app.data.SettingsStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Request
import okhttp3.Response
import java.util.concurrent.TimeUnit

/**
 * The PC's file server, reached directly over the local network.
 *
 * `health()` reporting null is the normal case, not an error — either the PC is off or
 * the device is away from home.
 */
class AgentApi(
    private val http: FerryHttp,
    private val settings: SettingsStore,
) {
    /** Fast client for reachability checks so being away from home fails quickly. */
    private val probeClient by lazy {
        http.client().newBuilder()
            .connectTimeout(3, TimeUnit.SECONDS)
            .readTimeout(5, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .build()
    }

    /**
     * Is the media host reachable on the local network right now?
     *
     * Returns null when the media host URL is unset, the PC is off, or the device is
     * not on the home network.
     */
    suspend fun health(): HealthDto? = withContext(Dispatchers.IO) {
        val url = settings.current().agentUrl
        if (url.isBlank()) return@withContext null

        runCatching {
            val request = Request.Builder().url("$url/health").build()
            probeClient.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use null
                FerryJson.decodeFromString<HealthDto>(response.body?.string().orEmpty())
            }
        }.getOrNull()
    }

    suspend fun reachable(): Boolean = health()?.ok == true

    /**
     * LAN HTTP URL for streaming an episode directly from the PC media host when no
     * complete local copy exists yet. Returns null when the media host is unreachable.
     */
    suspend fun streamUrlFor(episodeId: String): String? {
        val url = settings.current().agentUrl.trimEnd('/')
        if (url.isBlank() || !reachable()) return null
        return "$url/files/$episodeId"
    }

    /**
     * Open a byte range of an episode. `from` is the first byte wanted, which is how a
     * resumed download continues: the caller passes the size of what it already has.
     *
     * The response is returned open; the caller must close it.
     */
    suspend fun openEpisode(episodeId: String, from: Long): Response = withContext(Dispatchers.IO) {
        val url = settings.current().agentUrl
        require(url.isNotBlank()) { "no media host URL configured" }

        val builder = Request.Builder().url("$url/files/$episodeId")
        if (from > 0) builder.header("Range", "bytes=$from-")
        val response = http.client().newCall(builder.build()).execute()
        if (!response.isSuccessful) {
            val code = response.code
            response.close()
            throw ApiException(code, "GET /files/$episodeId from $from")
        }
        response
    }
}
