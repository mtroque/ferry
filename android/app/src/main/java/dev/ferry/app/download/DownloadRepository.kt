package dev.ferry.app.download

import android.content.Context
import android.os.StatFs
import dev.ferry.app.data.DownloadDao
import dev.ferry.app.data.DownloadEntity
import dev.ferry.app.data.DownloadState
import dev.ferry.app.data.EpisodeDao
import dev.ferry.app.data.EpisodeEntity
import dev.ferry.app.data.SettingsStore
import dev.ferry.app.media.EpisodeId
import dev.ferry.app.net.AgentApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Keeping the download window filled.
 *
 * There is no "download this episode" flow any more, and no decision for me to make
 * per episode. After every sync the device recomputes the target set - the next 20
 * unwatched episodes of each show, in show order - fetches whatever is missing while
 * the PC is reachable, and deletes whatever has fallen outside it. Progress from the
 * other device moves the window without this device playing anything, which is exactly
 * why the recompute has to happen on every sync rather than on playback.
 *
 * Downloads live in app-private storage: no storage permission, no scoped-storage
 * dance, and uninstalling the app reclaims the space. Every completed download is
 * verified by re-deriving its episode ID, because a truncated or mis-resumed Range
 * transfer is otherwise indistinguishable from a good file until playback fails.
 */
class DownloadRepository(
    private val context: Context,
    private val downloads: DownloadDao,
    private val episodes: EpisodeDao,
    private val agent: AgentApi,
    private val settings: SettingsStore,
) {
    val all: Flow<List<DownloadEntity>> get() = downloads.observeAll()

    /**
     * Ordered list of user-prioritized episode IDs (front = highest priority).
     * Synchronized because the UI thread calls [prioritize] while [DownloadService]
     * reads and removes completed IDs on Dispatchers.IO.
     */
    private val priorityLock = Any()
    private val priorityIds = ArrayDeque<String>()

    fun prioritize(episodeId: String) {
        synchronized(priorityLock) {
            priorityIds.remove(episodeId)
            priorityIds.addFirst(episodeId)
        }
    }

    fun clearPriority(episodeId: String) {
        synchronized(priorityLock) {
            priorityIds.remove(episodeId)
        }
    }

    fun currentPriorityOrder(): List<String> = synchronized(priorityLock) {
        priorityIds.toList()
    }

    fun mediaDir(): File = File(context.filesDir, "media").apply { mkdirs() }

    /** `<filesDir>/media/<episodeId>.<ext>` - the path carries no meaning, the ID does. */
    fun fileFor(episodeId: String, relPath: String): File {
        val ext = relPath.substringAfterLast('.', "mkv")
        return File(mediaDir(), "$episodeId.$ext")
    }

    suspend fun localFile(episodeId: String): File? {
        val row = downloads.byId(episodeId) ?: return null
        if (row.state != DownloadState.COMPLETE) return null
        return File(row.localPath).takeIf { it.isFile }
    }

    /** Bytes free on the volume the downloads live on. */
    fun freeBytes(): Long = runCatching {
        val stat = StatFs(mediaDir().absolutePath)
        stat.availableBlocksLong * stat.blockSizeLong
    }.getOrDefault(0)

    // -----------------------------------------------------------------------
    // The window
    // -----------------------------------------------------------------------

    data class WindowStatus(
        val target: List<EpisodeEntity>,
        val plan: DownloadWindow.Plan,
        val pruned: Int,
    ) {
        val missing: Int get() = plan.fetch.size
        val shortfallBytes: Long get() = plan.shortfallBytes
        val fitsEverything: Boolean get() = plan.fitsEverything
    }

    /**
     * Recompute the target set, delete what has fallen out of it, and plan what to get.
     *
     * Pruning happens *before* planning so the space a watched episode was using is
     * available to the episode that replaced it in the window - otherwise a full device
     * would report a shortfall it does not actually have.
     */
    suspend fun refreshWindow(): WindowStatus {
        val all = episodes.all()
        settings.ensureAutoSyncOptInMigrated(all.mapTo(HashSet()) { it.show })
        val currentSettings = settings.current()
        val target = DownloadWindow.targetSet(
            episodes = all,
            size = currentSettings.downloadWindowSize,
            excludedShows = currentSettings.excludedShowsFor(all.map { it.show }),
            pinnedEpisodeIds = currentSettings.pinnedEpisodes,
        )

        val pruned = pruneOutsideWindow(target)

        val complete = downloads.byState(DownloadState.COMPLETE).map { it.episodeId }.toSet()
        val partial = downloads.partialBytesRows().associate { it.episodeId to it.bytesDownloaded }
        val plan = DownloadWindow.plan(
            target = target,
            have = complete,
            freeBytes = freeBytes(),
            partialBytes = { id -> partial[id] ?: 0 },
            priorityOrder = currentPriorityOrder(),
        )
        return WindowStatus(target = target, plan = plan, pruned = pruned)
    }

    /**
     * Delete local copies that are no longer in the target set.
     *
     * This is `pruneWatched` generalised: one rule covers both an episode that has been
     * watched and an episode in an earlier season the window has moved past. It never
     * touches an episode that is still wanted, so running it often is free.
     */
    suspend fun pruneOutsideWindow(target: List<EpisodeEntity>): Int {
        val held = downloads.observeAllOnce().map { it.episodeId }
        var removed = 0
        for (episodeId in DownloadWindow.prunable(held, target)) {
            deleteLocal(episodeId)
            removed += 1
        }
        return removed
    }

    /**
     * Fetch everything the window is missing, in show order, stopping at `shouldStop`.
     *
     * Returns the number of episodes completed. A failure on one episode does not
     * abandon the rest: the PC going off mid-season is the normal case, and the next
     * check resumes from the bytes already on disk.
     */
    suspend fun fillWindow(
        onProgress: (DownloadProgress) -> Unit = {},
        shouldStop: () -> Boolean = { false },
        shouldYield: () -> Boolean = { false },
    ): Int {
        val status = refreshWindow()
        var completed = 0

        for ((index, episode) in status.plan.fetch.withIndex()) {
            if (shouldStop() || shouldYield()) break
            val existingFile = fileFor(episode.episodeId, episode.relPath)
            val existingBytes = if (existingFile.isFile) existingFile.length() else 0L
            val existingTotal = if (episode.sizeBytes > 0L) {
                episode.sizeBytes
            } else {
                downloads.byId(episode.episodeId)?.totalBytes ?: 0L
            }
            onProgress(
                DownloadProgress(
                    episode = episode,
                    indexInRun = index,
                    totalInRun = status.plan.fetch.size,
                    bytesDownloaded = existingBytes,
                    totalBytes = existingTotal,
                ),
            )
            enqueueRow(episode)
            val ok = run(
                episodeId = episode.episodeId,
                onBytes = { done, total ->
                    onProgress(
                        DownloadProgress(
                            episode = episode,
                            indexInRun = index,
                            totalInRun = status.plan.fetch.size,
                            bytesDownloaded = done,
                            totalBytes = total,
                        ),
                    )
                },
                shouldYield = { shouldStop() || shouldYield() },
            )
            if (ok) {
                completed += 1
                clearPriority(episode.episodeId)
            }
            if (shouldStop() || shouldYield()) break
        }
        return completed
    }

    data class DownloadProgress(
        val episode: EpisodeEntity,
        val indexInRun: Int,
        val totalInRun: Int,
        val bytesDownloaded: Long,
        val totalBytes: Long,
    )

    private suspend fun enqueueRow(episode: EpisodeEntity) {
        val target = fileFor(episode.episodeId, episode.relPath)
        val existing = downloads.byId(episode.episodeId)
        downloads.upsert(
            DownloadEntity(
                episodeId = episode.episodeId,
                localPath = target.absolutePath,
                bytesDownloaded = if (target.isFile) target.length() else 0,
                totalBytes = if (episode.sizeBytes > 0) episode.sizeBytes else existing?.totalBytes ?: 0,
                state = DownloadState.QUEUED,
                error = null,
                updatedAt = System.currentTimeMillis(),
            ),
        )
    }

    /** Remove a local copy and forget it. */
    suspend fun deleteLocal(episodeId: String) = withContext(Dispatchers.IO) {
        clearPriority(episodeId)
        downloads.byId(episodeId)?.let { File(it.localPath).delete() }
        downloads.delete(episodeId)
    }

    /**
     * Re-queue all failed downloads (clearing their error) so the next download pass
     * retries them. Called on explicit pull-to-refresh.
     */
    suspend fun retryFailed(): Int {
        val failed = downloads.byState(DownloadState.FAILED)
        val now = System.currentTimeMillis()
        for (row in failed) {
            downloads.upsert(
                row.copy(
                    state = DownloadState.QUEUED,
                    error = null,
                    updatedAt = now,
                ),
            )
        }
        return failed.size
    }

    /**
     * Download or resume one episode. Returns true on success.
     *
     * Resuming asks for `bytes=<have>-`; the agent answers 206 and the bytes are
     * appended. Anything else means the server ignored the Range, and the local file is
     * restarted rather than spliced.
     */
    suspend fun run(
        episodeId: String,
        onBytes: (done: Long, total: Long) -> Unit = { _, _ -> },
        shouldYield: () -> Boolean = { false },
    ): Boolean = withContext(Dispatchers.IO) {
        val row = downloads.byId(episodeId) ?: return@withContext false
        val catalogSize = episodes.byId(episodeId)?.sizeBytes ?: 0L
        val knownTotal = maxOf(row.totalBytes, catalogSize)
        val file = File(row.localPath)
        val have = if (file.isFile) file.length() else 0

        downloads.upsert(
            row.copy(
                state = DownloadState.RUNNING,
                bytesDownloaded = have,
                totalBytes = knownTotal,
                error = null,
                updatedAt = System.currentTimeMillis(),
            ),
        )

        var yielded = false
        try {
            agent.openEpisode(episodeId, have).use { response ->
                val body = response.body ?: error("empty response body")
                val appending = response.code == 206 && have > 0
                val contentRangeTotal = parseContentRangeTotal(response.header("Content-Range"))
                val contentLength = body.contentLength()
                // Prefer Content-Range total on 206 responses; never compute `have + 0` when
                // OkHttp reports an unknown (-1) content length, which would shrink totalBytes
                // down to the already-downloaded partial size on resumed downloads.
                val responseTotal = when {
                    contentRangeTotal != null -> contentRangeTotal
                    appending && contentLength > 0L -> have + contentLength
                    !appending && contentLength > 0L -> contentLength
                    else -> 0L
                }
                val total = if (responseTotal > 0L) maxOf(responseTotal, knownTotal) else knownTotal
                if (!appending && have > 0) {
                    // The server ignored our Range: start over rather than splice two
                    // different byte streams together.
                    file.delete()
                }

                file.parentFile?.mkdirs()
                java.io.FileOutputStream(file, appending).use { out ->
                    body.byteStream().use { input ->
                        val buffer = ByteArray(256 * 1024)
                        var written = if (appending) have else 0
                        var lastReport = 0L
                        while (true) {
                            currentCoroutineContext().ensureActive()
                            if (shouldYield()) {
                                yielded = true
                                break
                            }
                            val read = input.read(buffer)
                            if (read <= 0) break
                            out.write(buffer, 0, read)
                            written += read
                            // A database write per 256 KiB chunk would be thousands of
                            // writes per episode; once a second is plenty for a bar.
                            val now = System.currentTimeMillis()
                            if (now - lastReport >= 1000) {
                                lastReport = now
                                downloads.updateProgress(
                                    episodeId = episodeId,
                                    bytesDownloaded = written,
                                    totalBytes = if (total > 0) total else row.totalBytes,
                                    updatedAt = now,
                                )
                                onBytes(written, if (total > 0) total else row.totalBytes)
                            }
                        }
                        out.fd.sync()
                    }
                }
            }

            if (yielded) {
                // Keep partial bytes on disk for HTTP Range resume and return to QUEUED
                // so a prioritized episode can run immediately. If the download row was
                // already pruned (e.g. Auto-sync turned off mid-transfer), remove any
                // leftover partial file rather than resurrecting the row.
                val currentRow = downloads.byId(episodeId)
                if (currentRow != null) {
                    downloads.upsert(
                        currentRow.copy(
                            state = DownloadState.QUEUED,
                            bytesDownloaded = if (file.isFile) file.length() else 0,
                            totalBytes = maxOf(currentRow.totalBytes, knownTotal),
                            error = null,
                            updatedAt = System.currentTimeMillis(),
                        ),
                    )
                } else {
                    file.delete()
                }
                return@withContext false
            }

            // Verify by content, not by length.
            val actual = EpisodeId.ofFile(file)
            if (actual != episodeId) {
                file.delete()
                downloads.byId(episodeId)?.let {
                    downloads.upsert(
                        it.copy(
                            state = DownloadState.FAILED,
                            bytesDownloaded = 0,
                            error = "content mismatch: got ${actual.take(12)}",
                            updatedAt = System.currentTimeMillis(),
                        ),
                    )
                }
                return@withContext false
            }

            downloads.byId(episodeId)?.let {
                downloads.upsert(
                    it.copy(
                        state = DownloadState.COMPLETE,
                        bytesDownloaded = file.length(),
                        totalBytes = file.length(),
                        error = null,
                        updatedAt = System.currentTimeMillis(),
                    ),
                )
            }
            true
        } catch (e: CancellationException) {
            // Preserve partial bytes and return to QUEUED so stopping downloads never
            // falsely flags an episode as FAILED.
            downloads.byId(episodeId)?.let {
                downloads.upsert(
                    it.copy(
                        state = DownloadState.QUEUED,
                        bytesDownloaded = if (file.isFile) file.length() else 0,
                        totalBytes = maxOf(it.totalBytes, knownTotal),
                        error = null,
                        updatedAt = System.currentTimeMillis(),
                    ),
                )
            }
            throw e
        } catch (e: Exception) {
            downloads.byId(episodeId)?.let {
                downloads.upsert(
                    it.copy(
                        state = DownloadState.FAILED,
                        bytesDownloaded = if (file.isFile) file.length() else 0,
                        totalBytes = maxOf(it.totalBytes, knownTotal),
                        error = e.message ?: e::class.simpleName,
                        updatedAt = System.currentTimeMillis(),
                    ),
                )
            }
            false
        }
    }

    private fun parseContentRangeTotal(header: String?): Long? {
        if (header.isNullOrBlank()) return null
        val slash = header.lastIndexOf('/')
        if (slash < 0 || slash == header.lastIndex) return null
        return header.substring(slash + 1).trim().toLongOrNull()?.takeIf { it > 0L }
    }

    /**
     * Delete local copies of watched episodes.
     *
     * Kept as a named operation because it is what the Settings button does, but it is
     * now the window rule applied rather than its own policy: a watched episode is
     * outside the target set by definition.
     */
    suspend fun pruneWatched(): Int {
        val all = episodes.all()
        settings.ensureAutoSyncOptInMigrated(all.mapTo(HashSet()) { it.show })
        val currentSettings = settings.current()
        return pruneOutsideWindow(
            DownloadWindow.targetSet(
                episodes = all,
                size = currentSettings.downloadWindowSize,
                excludedShows = currentSettings.excludedShowsFor(all.map { it.show }),
                pinnedEpisodeIds = currentSettings.pinnedEpisodes,
            ),
        )
    }
}
