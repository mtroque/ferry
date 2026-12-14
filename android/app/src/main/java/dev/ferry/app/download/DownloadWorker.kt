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

        // Only wake the foreground service if the PC is actually reachable on the LAN.
        if (!container.agentApi.reachable()) return Result.success()

        // Prefer the foreground service so transfers show a progress notification and
        // survive longer than a WorkManager slice. On Android 12+, starting a foreground
        // service from a background worker is blocked, so fall back to downloading directly
        // inside WorkManager — every transfer uses HTTP Range resume, so even if Android
        // pauses the worker mid-file, returning Result.retry() picks up where it left off.
        if (DownloadService.start(applicationContext)) {
            return Result.success()
        }

        container.downloads.fillWindow(
            onProgress = { /* Background worker runs silently; UI observes Room downloads. */ },
            shouldStop = { isStopped },
        )
        val after = container.downloads.refreshWindow()
        return if (isStopped || after.plan.fetch.isNotEmpty()) {
            Result.retry()
        } else {
            Result.success()
        }
    }
}

object DownloadScheduler {
    private const val PERIODIC = "ferry-download-check"

    private fun constraints() = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .setRequiresStorageNotLow(true)
        .build()

    fun schedulePeriodic(
        context: Context,
        policy: ExistingPeriodicWorkPolicy = ExistingPeriodicWorkPolicy.UPDATE,
    ) {
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            PERIODIC,
            policy,
            PeriodicWorkRequestBuilder<DownloadCheckWorker>(1, TimeUnit.HOURS)
                .setConstraints(constraints())
                .build(),
        )
    }

    fun cancelPeriodic(context: Context) {
        WorkManager.getInstance(context).cancelUniqueWork(PERIODIC)
    }
}
