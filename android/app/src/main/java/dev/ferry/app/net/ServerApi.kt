package dev.ferry.app.net

import dev.ferry.app.data.SettingsStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

class ApiException(val status: Int, message: String) : Exception("ferry-server $status: $message")

/**
 * What SyncRepository needs from the server. An interface so the queue semantics can be
 * tested without a network or a server process.
 */
interface SyncTransport {
    suspend fun sync(cursor: String, events: List<SyncEventDto>): SyncResponseDto
    suspend fun catalog(): CatalogResponseDto
}

/** The state server: one sync endpoint plus two read-only snapshots. */
class ServerApi(
    private val http: FerryHttp,
    private val settings: SettingsStore,
) : SyncTransport {
    private val jsonType = "application/json".toMediaType()

    override suspend fun sync(cursor: String, events: List<SyncEventDto>): SyncResponseDto = withContext(Dispatchers.IO) {
        val current = settings.current()
        val body = FerryJson.encodeToString(
            SyncRequestDto(deviceId = current.deviceId, cursor = cursor, events = events),
        )
        val request = Request.Builder()
            .url("${current.serverUrl}/sync")
            .header("authorization", "Bearer ${current.serverToken}")
            .post(body.toRequestBody(jsonType))
            .build()

        http.client().newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            if (!response.isSuccessful) throw ApiException(response.code, text.take(300))
            FerryJson.decodeFromString<SyncResponseDto>(text)
        }
    }

    override suspend fun catalog(): CatalogResponseDto = withContext(Dispatchers.IO) {
        val current = settings.current()
        val request = Request.Builder()
            .url("${current.serverUrl}/catalog")
            .header("authorization", "Bearer ${current.serverToken}")
            .build()
        http.client().newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            if (!response.isSuccessful) throw ApiException(response.code, text.take(300))
            FerryJson.decodeFromString<CatalogResponseDto>(text)
        }
    }

    suspend fun reachable(): Boolean = withContext(Dispatchers.IO) {
        runCatching {
            val current = settings.current()
            val request = Request.Builder().url("${current.serverUrl}/health").build()
            http.client().newCall(request).execute().use { it.isSuccessful }
        }.getOrDefault(false)
    }
}
