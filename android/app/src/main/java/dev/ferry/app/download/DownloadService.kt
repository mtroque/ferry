package dev.ferry.app.download

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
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
    // Set when the user prioritizes another episode mid-transfer so the current transfer
    // yields cleanly (keeping its partial bytes for HTTP Range resume) and the next pass
    // immediately picks up the prioritized item.
    @Volatile private var yieldForPriority = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        createChannel(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopping = true
            rerunRequested = false
            yieldForPriority = false
            work?.cancel()
            clearForegroundNotification()
            stopSelf()
            return START_NOT_STICKY
        }

        if (intent?.action == ACTION_REEVALUATE) {
            if (work?.isActive == true) {
                rerunRequested = true
                yieldForPriority = true
            } else {
                clearForegroundNotification()
                stopSelf()
            }
            return START_NOT_STICKY
        }

        val isPrioritize = intent?.action == ACTION_PRIORITIZE

        // Must be posted before anything slow happens, or the system kills us.
        if (work?.isActive != true) {
            startForegroundWith(notification(getString(R.string.download_checking), null))
        }

        if (work?.isActive == true) {
            rerunRequested = true
            if (isPrioritize) yieldForPriority = true
            return START_NOT_STICKY
        }

        work = scope.launch {
            val container = applicationContext.ferry
            // Hold a partial WakeLock and Wi-Fi lock while transferring so Android does not
            // throttle or suspend the LAN download when the user leaves the app or locks
            // the screen. Released unconditionally in finally.
            val wakeLock = runCatching {
                getSystemService(PowerManager::class.java)
                    ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ferry:DownloadService")
                    ?.apply { acquire(60 * 60 * 1000L) }
            }.getOrNull()
            val wifiLock = runCatching {
                @Suppress("DEPRECATION")
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                applicationContext.getSystemService(WifiManager::class.java)
                    ?.createWifiLock(mode, "ferry:DownloadService")
                    ?.apply { acquire() }
            }.getOrNull()
            var keepShortfallNotification = false
            try {
                // No point starting a transfer if the PC is off or we are away from home.
                if (!container.agentApi.reachable()) {
                    return@launch
                }

                var ranAny = false
                do {
                    rerunRequested = false
                    yieldForPriority = false
                    val status = container.downloads.refreshWindow()
                    if (status.plan.fetch.isEmpty()) {
                        if (!ranAny && !status.fitsEverything) {
                            keepShortfallNotification = true
                            notify(
                                getString(R.string.download_no_room),
                                getString(
                                    R.string.download_short_by,
                                    status.shortfallBytes / (1024 * 1024 * 1024),
                                ),
                                null,
                                ongoing = false,
                            )
                        }
                        break
                    }

                    ranAny = true
                    container.downloads.fillWindow(
                        onProgress = { progress ->
                            // Avoid reposting a stale progress notification after Stop or
                            // a sync-off yield has already been requested.
                            if (stopping || yieldForPriority) return@fillWindow
                            val percent =
                                if (progress.totalBytes > 0) {
                                    (progress.bytesDownloaded * 100 / progress.totalBytes).toInt()
                                        .coerceIn(0, 100)
                                } else 0
                            val remainingTotal = (progress.totalInRun - progress.indexInRun).coerceAtLeast(1)
                            val ep = progress.episode
                            val itemLabel = when {
                                ep.isMovie && ep.show != ep.title -> "${ep.show} · ${ep.title}"
                                ep.isMovie -> ep.title
                                else -> {
                                    val seasonCode = ep.season.toString().padStart(2, '0')
                                    val epCode = ep.episode.toString().padStart(2, '0')
                                    "${ep.show} · S${seasonCode}E${epCode}"
                                }
                            }
                            val sizeDetail = if (progress.totalBytes > 0L) {
                                "${formatBytes(progress.bytesDownloaded)} / ${formatBytes(progress.totalBytes)}"
                            } else {
                                null
                            }
                            val detailText = buildString {
                                append("$percent%")
                                if (sizeDetail != null) append(" · $sizeDetail")
                                append(" · $remainingTotal left")
                            }
                            notify(
                                title = itemLabel,
                                text = detailText,
                                percent = percent,
                                subText = "$remainingTotal left",
                            )
                        },
                        shouldStop = { stopping },
                        shouldYield = { yieldForPriority },
                    )
                } while (!stopping && rerunRequested)

                // A shortfall is a notice, not a failure: as much as fitted was fetched.
                val after = container.downloads.refreshWindow()
                if (!stopping && !after.fitsEverything) {
                    keepShortfallNotification = true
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
                runCatching { if (wifiLock?.isHeld == true) wifiLock.release() }
                runCatching { if (wakeLock?.isHeld == true) wakeLock.release() }
                if (!keepShortfallNotification) {
                    clearForegroundNotification()
                }
                stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        stopping = true
        scope.cancel()
        super.onDestroy()
    }

    private fun clearForegroundNotification() {
        runCatching {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        }
        runCatching {
            getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
        }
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

    private fun notify(
        title: String,
        text: String?,
        percent: Int? = null,
        ongoing: Boolean = true,
        subText: String? = null,
    ) {
        val manager = getSystemService(NotificationManager::class.java)
        manager.notify(NOTIFICATION_ID, notification(title, text, percent, ongoing, subText))
    }

    private fun notification(
        title: String,
        text: String?,
        percent: Int? = null,
        ongoing: Boolean = true,
        subText: String? = null,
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
            .setSubText(subText)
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

    private fun formatBytes(bytes: Long): String {
        val mb = bytes / (1024.0 * 1024.0)
        return if (mb >= 1024.0) {
            String.format(java.util.Locale.US, "%.1f GB", mb / 1024.0)
        } else {
            "${mb.toLong().coerceAtLeast(0L)} MB"
        }
    }

    companion object {
        private const val CHANNEL_ID = "ferry-downloads"
        private const val NOTIFICATION_ID = 1
        const val ACTION_STOP = "dev.ferry.app.STOP_DOWNLOADS"
        const val ACTION_PRIORITIZE = "dev.ferry.app.PRIORITIZE_DOWNLOAD"
        const val ACTION_REEVALUATE = "dev.ferry.app.REEVALUATE_DOWNLOADS"
        @Volatile private var isRunning = false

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

        /**
         * Start a window check in the foreground service. Safe to call repeatedly; the
         * service de-duplicates. Returns true if the foreground service started, or false
         * if Android 12+ blocked starting a foreground service from the background (in
         * which case [DownloadCheckWorker] falls back to running Range-resumable downloads
         * directly inside WorkManager).
         */
        fun start(context: Context): Boolean {
            val intent = Intent(context, DownloadService::class.java)
            return try {
                context.startForegroundService(intent)
                true
            } catch (_: IllegalStateException) {
                false
            }
        }

        /**
         * Notify the service that the user prioritized an episode. If a transfer is
         * already running it yields cleanly and starts the prioritized episode next;
         * otherwise the service starts fresh.
         */
        fun prioritize(context: Context): Boolean {
            val intent = Intent(context, DownloadService::class.java).setAction(ACTION_PRIORITIZE)
            return try {
                context.startForegroundService(intent)
                true
            } catch (_: IllegalStateException) {
                false
            }
        }

        /**
         * If the service is currently transferring, yield the active download and re-evaluate
         * the window (e.g. when the user turns Auto-sync off or cancels a download mid-transfer).
         * No-op when the service is not running so it never starts a notification unnecessarily.
         */
        fun reevaluate(context: Context) {
            if (!isRunning) return
            try {
                context.startService(
                    Intent(context, DownloadService::class.java).setAction(ACTION_REEVALUATE),
                )
            } catch (_: IllegalStateException) {
                // Service is not running or cannot be started from background.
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
