package dev.ferry.app.download

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import dev.ferry.app.ferry
import java.util.concurrent.TimeUnit

/**
 * The periodic "is the PC on?" check.
 *
 * All this does is decide whether to start [DownloadService]; it never transfers
 * anything itself. That split is deliberate - WorkManager is good at waking up on a
 * schedule and bad at holding a multi-gigabyte transfer open against OEM battery
 * management, so it is used only for the former.
 *
 * It syncs first, because the window depends on what the other device has watched: a
 * check that downloaded against a stale target set would fetch episodes the tablet
 * finished an hour ago.
 */
class DownloadCheckWorker(context: Context, params: WorkerParameters) :
    CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val container = applicationContext.ferry
        val settings = container.settings.current()
        if (!settings.autoDownload || !settings.canDownload) return Result.success()

        // Sync before deciding, then recompute. Failing to sync is not a failure: the
        // window is still computable from what this device already knows.
        container.sync.flush()
        val status = container.downloads.refreshWindow()
        if (status.plan.fetch.isEmpty()) return Result.success()

        // Starting the tailnet node and probing the PC is the service's job, so that
        // the cost of being wrong is one notification rather than a wakelock here.
        DownloadService.start(applicationContext)
        return Result.success()
    }
}

object DownloadScheduler {
    private const val PERIODIC = "ferry-download-check"

    /**
     * Unmetered on purpose: a season is tens of gigabytes and the PC is on the same
     * network as the wifi I would be downloading over anyway.
     */
    private val constraints = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.UNMETERED)
        .setRequiresStorageNotLow(true)
        .build()

    fun schedulePeriodic(context: Context) {
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            PERIODIC,
            ExistingPeriodicWorkPolicy.KEEP,
            PeriodicWorkRequestBuilder<DownloadCheckWorker>(6, TimeUnit.HOURS)
                .setConstraints(constraints)
                .build(),
        )
    }

    fun cancelPeriodic(context: Context) {
        WorkManager.getInstance(context).cancelUniqueWork(PERIODIC)
    }
}
