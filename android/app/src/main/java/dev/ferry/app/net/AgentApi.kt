package dev.ferry.app.net

import dev.ferry.app.data.SettingsStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Request
import okhttp3.Response

/**
 * The PC's file server, on the tailnet.
 *
 * Only reachable while the PC is on *and* the embedded tsnet node is up, which is why
 * every call here goes through [FerryHttp.ensureTailnet] first: the node is started on
 * demand rather than kept running, so browsing and syncing cost no battery.
 *
 * `health()` reporting null is the normal case, not an error - the PC is usually off.
 */
class AgentApi(
    private val http: FerryHttp,
    private val settings: SettingsStore,
) {
    /**
     * Is the PC reachable right now?
     *
     * Starts the tailnet node if needed. Returns null when the agent URL is unset, the
     * node could not start, or the PC simply is not there - the caller treats all three
     * the same way.
     */
    suspend fun health(): HealthDto? = withContext(Dispatchers.IO) {
        val url = settings.current().agentUrl
        if (url.isBlank()) return@withContext null
        if (!http.ensureTailnet()) return@withContext null

        runCatching {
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
        if (!http.ensureTailnet()) throw ApiException(0, "the tailnet node is not available")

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
