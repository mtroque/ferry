package dev.ferry.app.download

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import dev.ferry.app.R
import dev.ferry.app.ferry
import dev.ferry.app.ui.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Downloads, in a foreground service with a notification.
 *
 * This replaced a WorkManager job per episode. WorkManager was the wrong shape for two
 * reasons: aggressive OEM battery management kills background workers, and a season is
 * tens of gigabytes - a transfer that long needs to be something the system can see and
 * I can watch, not something that quietly stops. A foreground service with a progress
 * notification is both.
 *
 * The service does one thing: fill the download window and stop. It is started by a
 * check while the app is open, or by the periodic [DownloadCheckWorker]. It never
 * decides *what* to download - that is [DownloadWindow], so the phone and the tablet
 * cannot disagree.
 */
class DownloadService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var work: Job? = null
    @Volatile private var stopping = false
    // If a pull-to-refresh arrives while a pass is already running (e.g. retrying an
    // earlier failed episode), run one follow-up pass before stopping instead of dropping it.
    @Volatile private var rerunRequested = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopping = true
            rerunRequested = false
            stopSelf()
            return START_NOT_STICKY
        }

        // Must be posted before anything slow happens, or the system kills us.
        startForegroundWith(notification(getString(R.string.download_checking), null))

        if (work?.isActive == true) {
            rerunRequested = true
            return START_NOT_STICKY
        }

        work = scope.launch {
            val container = applicationContext.ferry
            try {
                // No point starting a transfer if the PC is off or we are away from home.
                if (!container.agentApi.reachable()) {
                    notify(getString(R.string.download_pc_off), null)
                    return@launch
                }

                var ranAny = false
                do {
                    rerunRequested = false
                    val status = container.downloads.refreshWindow()
                    if (status.plan.fetch.isEmpty()) {
                        if (!ranAny) {
                            notify(
                                if (status.fitsEverything) getString(R.string.download_up_to_date)
                                else getString(R.string.download_no_room),
                                null,
                            )
                            return@launch
                        }
                        break
                    }

                    ranAny = true
                    container.downloads.fillWindow(
                        onProgress = { progress ->
                            val percent =
                                if (progress.totalBytes > 0) {
                                    (progress.bytesDownloaded * 100 / progress.totalBytes).toInt()
                                } else 0
                            val seasonCode = progress.episode.season.toString().padStart(2, '0')
                            val epCode = progress.episode.episode.toString().padStart(2, '0')
                            notify(
                                getString(
                                    R.string.download_progress_title,
                                    progress.indexInRun + 1,
                                    progress.totalInRun,
                                ),
                                "${progress.episode.show} · S${seasonCode}E${epCode} · $percent%",
                                percent,
                            )
                        },
                        shouldStop = { stopping },
                    )
                } while (!stopping && rerunRequested)

                // A shortfall is a notice, not a failure: as much as fitted was fetched.
                val after = container.downloads.refreshWindow()
                if (!after.fitsEverything) {
                    notify(
                        getString(R.string.download_no_room),
                        getString(
                            R.string.download_short_by,
                            after.shortfallBytes / (1024 * 1024 * 1024),
                        ),
                        null,
                        ongoing = false,
                    )
                }
            } finally {
                stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopping = true
        scope.cancel()
        super.onDestroy()
    }

    // -----------------------------------------------------------------------
    // Notification
    // -----------------------------------------------------------------------

    private fun startForegroundWith(notification: Notification) {
        ServiceCompat.startForeground(
            this,
            NOTIFICATION_ID,
            notification,
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            } else {
                0
            },
        )
    }

    private fun notify(title: String, text: String?, percent: Int? = null, ongoing: Boolean = true) {
        val manager = getSystemService(NotificationManager::class.java)
        manager.notify(NOTIFICATION_ID, notification(title, text, percent, ongoing))
    }

    private fun notification(
        title: String,
        text: String?,
        percent: Int? = null,
        ongoing: Boolean = true,
    ): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val stop = PendingIntent.getService(
            this,
            1,
            Intent(this, DownloadService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(ongoing)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .apply {
                if (percent != null) setProgress(100, percent, false)
                if (ongoing) addAction(0, getString(R.string.download_stop), stop)
            }
            .build()
    }

    companion object {
        private const val CHANNEL_ID = "ferry-downloads"
        private const val NOTIFICATION_ID = 1
        const val ACTION_STOP = "dev.ferry.app.STOP_DOWNLOADS"

        fun createChannel(context: Context) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                context.getString(R.string.download_channel_name),
                // Low: a progress bar should not buzz a phone for twenty episodes.
                NotificationManager.IMPORTANCE_LOW,
            ).apply { description = context.getString(R.string.download_channel_description) }
            context.getSystemService(NotificationManager::class.java)
                .createNotificationChannel(channel)
        }

        /** Start a window check. Safe to call repeatedly; the service de-duplicates. */
        fun start(context: Context) {
            val intent = Intent(context, DownloadService::class.java)
            try {
                context.startForegroundService(intent)
            } catch (_: IllegalStateException) {
                // On Android 12+ (targetSdk 31+), background WorkManager ticks cannot start
                // a foreground service while the app is backgrounded; the next foreground
                // open will pick up the queued window cleanly.
            }
        }

        fun stop(context: Context) {
            try {
                context.startService(
                    Intent(context, DownloadService::class.java).setAction(ACTION_STOP),
                )
            } catch (_: IllegalStateException) {
                // Service is not running or cannot be started from background.
            }
        }
    }
}
