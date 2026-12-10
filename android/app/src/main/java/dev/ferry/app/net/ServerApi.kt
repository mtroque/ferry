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
    suspend fun sync(
        cursor: String,
        events: List<SyncEventDto>,
        showPreferences: Map<String, PlaybackPreferencesDto>? = null,
    ): SyncResponseDto
}

/**
 * The state server, on the public internet.
 *
 * Every request carries this device's own credential, and - when Vercel Deployment
 * Protection is switched on - the bypass header too.
 */
class ServerApi(
    private val http: FerryHttp,
    private val settings: SettingsStore,
) : SyncTransport {
    private val jsonType = "application/json".toMediaType()

    private suspend fun authed(path: String): Request.Builder {
        val current = settings.current()
        val builder = Request.Builder()
            .url("${current.serverUrl}$path")
            .header("authorization", "Bearer ${current.serverToken}")
        if (current.protectionBypass.isNotBlank()) {
            builder.header("x-vercel-protection-bypass", current.protectionBypass)
            // No bypass cookie: this is an app, not a browser session.
            builder.header("x-vercel-set-bypass-cookie", "false")
        }
        return builder
    }

    override suspend fun sync(
        cursor: String,
        events: List<SyncEventDto>,
        showPreferences: Map<String, PlaybackPreferencesDto>?,
    ): SyncResponseDto =
        withContext(Dispatchers.IO) {
            val deviceId = settings.current().deviceId
            val body = FerryJson.encodeToString(
                SyncRequestDto(
                    deviceId = deviceId,
                    cursor = cursor,
                    events = events,
                    showPreferences = showPreferences,
                ),
            )
            val request = authed("/sync").post(body.toRequestBody(jsonType)).build()

            http.client().newCall(request).execute().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) throw ApiException(response.code, text.take(300))
                FerryJson.decodeFromString<SyncResponseDto>(text)
            }
        }

    /**
     * Artwork bytes for a content hash.
     *
     * Returns null rather than throwing on a miss: a dangling reference should show a
     * placeholder, not break the library screen. The bytes under a hash cannot change,
     * so the caller caches them for ever.
     */
    suspend fun artwork(artworkId: String): ByteArray? = withContext(Dispatchers.IO) {
        runCatching {
            val request = authed("/artwork/$artworkId").build()
            http.client().newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use null
                response.body?.bytes()
            }
        }.getOrNull()
    }

    suspend fun reachable(): Boolean = withContext(Dispatchers.IO) {
        runCatching {
            // /health is unauthenticated, but the bypass header is still needed when
            // Deployment Protection is on - otherwise this reports "unreachable" for a
            // server that is perfectly fine.
            val request = authed("/health").build()
            http.client().newCall(request).execute().use { it.isSuccessful }
        }.getOrDefault(false)
    }

    /**
     * Redeem a one-time enrollment code for this device's own credential.
     *
     * Unauthenticated by necessity - the code *is* the credential - and the only call
     * that takes the server URL as an argument, because at this point it has not been
     * saved yet.
     */
    suspend fun enroll(
        serverUrl: String,
        code: String,
        deviceId: String,
        name: String,
        protectionBypass: String,
    ): EnrollRedeemResponseDto = withContext(Dispatchers.IO) {
        val body = FerryJson.encodeToString(
            EnrollRedeemRequestDto(code = code, deviceId = deviceId, name = name),
        )
        val builder = Request.Builder()
            .url("${serverUrl.trimEnd('/')}/enroll/redeem")
            .post(body.toRequestBody(jsonType))
        if (protectionBypass.isNotBlank()) {
            builder.header("x-vercel-protection-bypass", protectionBypass)
            builder.header("x-vercel-set-bypass-cookie", "false")
        }

        http.client().newCall(builder.build()).execute().use { response ->
            val text = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val detail = runCatching {
                    FerryJson.decodeFromString<ApiErrorDto>(text).detail
                }.getOrNull()
                throw ApiException(response.code, detail ?: text.take(300))
            }
            FerryJson.decodeFromString<EnrollRedeemResponseDto>(text)
        }
    }
}
