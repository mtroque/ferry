package dev.ferry.app

import android.app.Application
import androidx.work.Configuration
import dev.ferry.app.data.FerryDatabase
import dev.ferry.app.data.SettingsStore
import dev.ferry.app.download.DownloadRepository
import dev.ferry.app.net.AgentApi
import dev.ferry.app.net.FerryHttp
import dev.ferry.app.net.HttpProvider
import dev.ferry.app.net.ServerApi
import dev.ferry.app.sync.SyncRepository
import dev.ferry.app.sync.SyncScheduler

/**
 * Hand-rolled container. One user, one process, a handful of singletons — a DI
 * framework would be more moving parts than the app has.
 */
class FerryApp : Application(), Configuration.Provider {

    lateinit var container: FerryContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = FerryContainer(this)
        // Sync on app open, then periodically. The queue is the source of truth, so a
        // failed flush here costs nothing.
        SyncScheduler.enqueueNow(this)
        SyncScheduler.schedulePeriodic(this)
    }

    override val workManagerConfiguration: Configuration
        get() = Configuration.Builder().setMinimumLoggingLevel(android.util.Log.INFO).build()
}

class FerryContainer(app: Application) {
    val settings: SettingsStore = SettingsStore(app)
    val database: FerryDatabase = FerryDatabase.build(app)

    /** The one place that knows whether traffic goes through tsnet or straight out. */
    val http: FerryHttp by lazy { HttpProvider.create(app, settings) }

    val serverApi: ServerApi by lazy { ServerApi(http, settings) }
    val agentApi: AgentApi by lazy { AgentApi(http, settings) }

    val sync: SyncRepository by lazy {
        SyncRepository(database.episodes(), database.events(), serverApi, settings)
    }
    val downloads: DownloadRepository by lazy {
        DownloadRepository(app, database.downloads(), database.episodes(), agentApi)
    }
}

/** Convenience for Workers and Activities, which only get a Context. */
val android.content.Context.ferry: FerryContainer
    get() = (applicationContext as FerryApp).container
