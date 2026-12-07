package dev.ferry.app.net

import dev.ferry.app.data.SettingsStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Request
import okhttp3.Response

/**
 * The PC's file server. Only reachable while the PC is on, which is exactly what
 * `health()` reports — and what gates the download buttons in the UI.
 */
class AgentApi(
    private val http: FerryHttp,
    private val settings: SettingsStore,
) {
    suspend fun health(): HealthDto? = withContext(Dispatchers.IO) {
        runCatching {
            val url = settings.current().agentUrl
            if (url.isBlank()) return@runCatching null
            val request = Request.Builder().url("$url/health").build()
            http.client().newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use null
                FerryJson.decodeFromString<HealthDto>(response.body?.string().orEmpty())
            }
        }.getOrNull()
    }

    suspend fun reachable(): Boolean = health()?.ok == true

    /**
     * Open a byte range of an episode. `from` is the first byte wanted, which is how a
     * resumed download continues: the caller passes the size of what it already has.
     *
     * The response is returned open; the caller must close it.
     */
    suspend fun openEpisode(episodeId: String, from: Long): Response = withContext(Dispatchers.IO) {
        val url = settings.current().agentUrl
        require(url.isNotBlank()) { "no agent URL configured" }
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

    suspend fun artworkUrl(episodeId: String, kind: String): String? {
        val url = settings.current().agentUrl
        return if (url.isBlank()) null else "$url/artwork/$episodeId/$kind"
    }
}
