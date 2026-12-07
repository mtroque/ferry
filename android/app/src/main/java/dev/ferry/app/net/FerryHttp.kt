package dev.ferry.app.net

import android.content.Context
import dev.ferry.app.BuildConfig
import dev.ferry.app.data.SettingsStore
import okhttp3.OkHttpClient
import java.io.File
import java.net.InetSocketAddress
import java.net.Proxy
import java.util.concurrent.TimeUnit

/**
 * The single seam between the app and the network.
 *
 * Production routes everything through the embedded tsnet node's local HTTP proxy;
 * development can point straight at a LAN or tailnet address. Everything above this
 * interface is identical either way, which is what makes the app testable without a
 * tailnet.
 */
interface FerryHttp {
    /** A client configured for this transport. Reused: OkHttp pools connections. */
    suspend fun client(): OkHttpClient

    /** Short human-readable transport state, shown in Settings. */
    fun status(): String

    /** Non-null when an interactive tailnet login is pending. */
    fun loginUrl(): String?
}

object HttpProvider {
    fun create(context: Context, settings: SettingsStore): FerryHttp =
        CompositeHttp(TsnetHttp(context, settings), DirectHttp(), settings)
}

private fun baseClient(): OkHttpClient.Builder =
    OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        // Downloads are tens of gigabytes per season: no read timeout, or a slow
        // episode dies halfway through.
        .readTimeout(0, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)

/** Straight out of the device. Used in development, or on a tailnet-joined phone. */
class DirectHttp : FerryHttp {
    private val client by lazy { baseClient().build() }
    override suspend fun client(): OkHttpClient = client
    override fun status(): String = "direct"
    override fun loginUrl(): String? = null
}

/**
 * Starts the embedded tailnet node and proxies through it.
 *
 * Start is idempotent and returns as soon as the local proxy is listening, so the first
 * request can be made while the node is still coming up — a dial that blocks looks
 * exactly like "the PC is off", which the app already handles.
 */
class TsnetHttp(
    private val context: Context,
    private val settings: SettingsStore,
) : FerryHttp {
    private var proxyAddr: String? = null
    private var client: OkHttpClient? = null
    private var lastError: String? = null

    override suspend fun client(): OkHttpClient {
        client?.let { return it }
        if (!BuildConfig.HAVE_TSNET) error(NOT_BUILT)

        val current = settings.current()
        val stateDir = File(context.filesDir, "tsnet").absolutePath
        val addr = try {
            dev.ferry.tsnetferry.Tsnetferry.start(stateDir, current.tsnetHostname, current.tsnetAuthKey)
        } catch (e: Exception) {
            lastError = e.message
            throw e
        }
        proxyAddr = addr

        val host = addr.substringBeforeLast(':')
        val port = addr.substringAfterLast(':').toInt()
        val built = baseClient()
            // OkHttp speaks HTTP proxying natively: CONNECT for https, absolute-URI for
            // http. createUnresolved keeps resolution on the proxy side.
            .proxy(Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved(host, port)))
            .build()
        client = built
        return built
    }

    override fun status(): String {
        if (!BuildConfig.HAVE_TSNET) return "tsnet .aar not built"
        lastError?.let { return "error: $it" }
        return dev.ferry.tsnetferry.Tsnetferry.status()
    }

    override fun loginUrl(): String? =
        status().takeIf { it.startsWith("needs-login: ") }?.removePrefix("needs-login: ")

    fun stop() {
        if (BuildConfig.HAVE_TSNET) dev.ferry.tsnetferry.Tsnetferry.stop()
        client = null
        proxyAddr = null
    }

    companion object {
        const val NOT_BUILT =
            "tsnetferry.aar is not built — run `make aar` in tsnet-android/, or turn tsnet off in Settings"
    }
}

/** Picks the transport per the current setting, re-reading it on each call. */
class CompositeHttp(
    private val tsnet: TsnetHttp,
    private val direct: DirectHttp,
    private val settings: SettingsStore,
) : FerryHttp {
    private suspend fun active(): FerryHttp =
        if (settings.current().useTsnet && BuildConfig.HAVE_TSNET) tsnet else direct

    override suspend fun client(): OkHttpClient = active().client()

    override fun status(): String =
        if (BuildConfig.HAVE_TSNET) tsnet.status() else direct.status()

    override fun loginUrl(): String? = tsnet.loginUrl()
}
