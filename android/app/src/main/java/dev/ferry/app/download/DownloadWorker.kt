package dev.ferry.app.download

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import dev.ferry.app.ferry

/**
 * Downloads run in WorkManager so they survive the app being backgrounded, and are
 * resumable, because the PC can go off mid-transfer at any moment.
 */
class DownloadWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val episodeId = inputData.getString(KEY_EPISODE_ID) ?: return Result.failure()
        val container = applicationContext.ferry

        // The PC being off is not a failure: retry later with backoff.
        if (!container.agentApi.reachable()) return Result.retry()

        return if (container.downloads.run(episodeId)) Result.success() else Result.retry()
    }

    companion object {
        const val KEY_EPISODE_ID = "episodeId"
    }
}

object DownloadScheduler {
    private val constraints = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .setRequiresStorageNotLow(true)
        .build()

    fun enqueue(context: Context, episodeId: String) {
        WorkManager.getInstance(context).enqueueUniqueWork(
            "ferry-download-$episodeId",
            ExistingWorkPolicy.KEEP,
            OneTimeWorkRequestBuilder<DownloadWorker>()
                .setConstraints(constraints)
                .setInputData(workDataOf(DownloadWorker.KEY_EPISODE_ID to episodeId))
                .build(),
        )
    }

    fun cancel(context: Context, episodeId: String) {
        WorkManager.getInstance(context).cancelUniqueWork("ferry-download-$episodeId")
    }
}
