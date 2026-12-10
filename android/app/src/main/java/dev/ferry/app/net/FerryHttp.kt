package dev.ferry.app.net

import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/**
 * Shared HTTP client for talking to both the sync server (HTTPS) and the local-network
 * media agent (HTTP/HTTPS on the home LAN).
 */
interface FerryHttp {
    fun client(): OkHttpClient
}

object HttpProvider {
    fun create(): FerryHttp = DirectHttp()
}

private class DirectHttp : FerryHttp {
    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            // Downloads are gigabytes per episode: no read timeout, or a slow episode
            // dies halfway through.
            .readTimeout(0, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    override fun client(): OkHttpClient = client
}
