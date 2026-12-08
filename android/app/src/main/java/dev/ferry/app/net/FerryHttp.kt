package dev.ferry.app.net

import android.content.Context
import dev.ferry.app.BuildConfig
import dev.ferry.app.data.SettingsStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.launchIn
import kotlinx.coroutines.flow.onEach
import okhttp3.OkHttpClient
import java.io.File
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.SocketAddress
import java.net.URI
import java.util.concurrent.TimeUnit

/**
 * The single seam between the app and the network - and now the thing that decides
 * *which* network.
 *
 * ferry talks to two very different places:
 *
 *   * the **server**, on the public internet, for sync and artwork. This has to work
 *     with tsnet stopped, logged out, or never configured, because browsing the library
 *     and syncing progress are the things that must never depend on the tailnet.
 *   * the **agent**, on the tailnet, for video. Only reachable through the embedded
 *     tsnet node, and only while the PC is on.
 *
 * So routing is per host, not per setting: a [ProxySelector] sends agent-host requests
 * through the local tsnet proxy and everything else straight out. One OkHttp client,
 * one connection pool, no mode to get wrong - and no way for a misconfigured toggle to
 * route sync traffic through a tailnet that is not up.
 *
 * tsnet is started lazily by [ensureTailnet], called only when something actually needs
 * the agent: a download check while the app is open, or a periodic WorkManager check.
 * Browsing and syncing never start it, which is what keeps it off the battery budget.
 */
interface FerryHttp {
    /** The shared client. Routes per host; safe to use before tsnet is up. */
    fun client(): OkHttpClient

    /**
     * Start the tailnet node if it is not already running.
     *
     * Returns false when tsnet is unavailable or failed to come up, which the caller
     * treats exactly like "the PC is off" - a state the app is built around anyway.
     */
    suspend fun ensureTailnet(): Boolean

    /** Stop the node to save battery. Sync and browsing keep working afterwards. */
    fun stopTailnet()

    /** Short human-readable transport state, shown in Settings. */
    fun status(): String

    /** Non-null when an interactive tailnet login is pending. */
    fun loginUrl(): String?
}

object HttpProvider {
    fun create(context: Context, settings: SettingsStore): FerryHttp = SplitHttp(context, settings)
}

/**
 * Where the tsnet proxy is listening, or null when it is not.
 *
 * Shared between the client's ProxySelector and the lifecycle methods, and read on
 * OkHttp's threads, hence `@Volatile`.
 */
private class TailnetState {
    @Volatile var proxyHost: String? = null
    @Volatile var proxyPort: Int = 0
    @Volatile var lastError: String? = null

    val proxy: Proxy?
        get() {
            val host = proxyHost ?: return null
            // createUnresolved keeps name resolution on the proxy side, which is the
            // whole point: tailnet names do not resolve on the device.
            return Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved(host, proxyPort))
        }
}

private class SplitHttp(
    private val context: Context,
    private val settings: SettingsStore,
) : FerryHttp {

    private val tailnet = TailnetState()

    /**
     * The host that must go through the tailnet.
     *
     * Kept current by a collector on the settings flow rather than refreshed at call
     * time, because the proxy selector runs on OkHttp's threads and cannot suspend to
     * go and read a preference. Getting this wrong in the "stale" direction would route
     * agent traffic outside the tailnet, so it is maintained eagerly.
     */
    @Volatile private var agentHost: String? = null

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    init {
        settings.flow
            .onEach { noteAgentUrl(it.agentUrl) }
            .launchIn(scope)
    }

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            // Downloads are gigabytes per episode: no read timeout, or a slow episode
            // dies halfway through.
            .readTimeout(0, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .proxySelector(FerryProxySelector())
            .build()
    }

    /**
     * Agent host through the tsnet proxy, everything else direct.
     *
     * When the agent host is wanted but tsnet is not up, this deliberately returns a
     * dead local proxy rather than NO_PROXY. A tailnet name can resolve publicly, so
     * falling back to a direct connection could send a request for my media server out
     * of the phone's ordinary internet connection. Failing instantly against a closed
     * local port is both safe and indistinguishable, to the caller, from "the PC is
     * off" - which the app already handles everywhere.
     */
    private inner class FerryProxySelector : ProxySelector() {
        override fun select(uri: URI?): List<Proxy> {
            val host = uri?.host ?: return listOf(Proxy.NO_PROXY)
            val viaTailnet = host.equals(agentHost, ignoreCase = true)
            if (!viaTailnet) return listOf(Proxy.NO_PROXY)
            return listOf(tailnet.proxy ?: DEAD_PROXY)
        }

        override fun connectFailed(uri: URI?, address: SocketAddress?, failure: IOException?) {
            // Nothing to fail over to: there is exactly one route per host by design.
        }
    }

    override fun client(): OkHttpClient = client

    private fun noteAgentUrl(agentUrl: String) {
        agentHost = runCatching { URI(agentUrl).host }.getOrNull()
    }

    override suspend fun ensureTailnet(): Boolean {
        val current = settings.current()
        noteAgentUrl(current.agentUrl)
        if (current.agentUrl.isBlank()) return false
        if (!BuildConfig.HAVE_TSNET) {
            tailnet.lastError = NOT_BUILT
            return false
        }
        if (tailnet.proxyHost != null) return true

        val stateDir = File(context.filesDir, "tsnet").absolutePath
        return try {
            // Start is idempotent and returns as soon as the local proxy is listening,
            // so the first request can be made while the node is still coming up.
            val addr = dev.ferry.tsnetferry.Tsnetferry.start(
                stateDir,
                current.tsnetHostname,
                current.tsnetAuthKey,
            )
            tailnet.proxyHost = addr.substringBeforeLast(':')
            tailnet.proxyPort = addr.substringAfterLast(':').toInt()
            tailnet.lastError = null
            true
        } catch (e: Exception) {
            tailnet.lastError = e.message ?: e::class.simpleName
            false
        }
    }

    override fun stopTailnet() {
        if (BuildConfig.HAVE_TSNET && tailnet.proxyHost != null) {
            runCatching { dev.ferry.tsnetferry.Tsnetferry.stop() }
        }
        tailnet.proxyHost = null
        tailnet.proxyPort = 0
        // The OkHttp client is kept: its pool holds direct connections to the server,
        // which have nothing to do with the tailnet and should survive this.
    }

    override fun status(): String {
        if (!BuildConfig.HAVE_TSNET) return "server: direct; tailnet: $NOT_BUILT"
        tailnet.lastError?.let { return "server: direct; tailnet error: $it" }
        if (tailnet.proxyHost == null) return "server: direct; tailnet: stopped"
        return "server: direct; tailnet: " + runCatching {
            dev.ferry.tsnetferry.Tsnetferry.status()
        }.getOrElse { "unknown" }
    }

    override fun loginUrl(): String? =
        status().substringAfter("needs-login: ", "").takeIf { it.isNotBlank() }

    companion object {
        /** Refuses instantly and locally; never leaves the device. */
        private val DEAD_PROXY =
            Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("127.0.0.1", 1))

        const val NOT_BUILT =
            "tsnetferry.aar is not built - run `make aar` in tsnet-android/. " +
                "Sync and browsing work without it; downloads do not."
    }
}
