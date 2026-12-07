package dev.ferry.app.download

import android.content.Context
import dev.ferry.app.data.DownloadDao
import dev.ferry.app.data.DownloadEntity
import dev.ferry.app.data.DownloadState
import dev.ferry.app.data.EpisodeDao
import dev.ferry.app.media.EpisodeId
import dev.ferry.app.net.AgentApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Downloads live in app-private storage: no storage permission, no scoped-storage
 * dance, and uninstalling the app reclaims the space.
 *
 * Every completed download is verified by re-deriving its episode ID, because a
 * truncated or mis-resumed Range transfer is otherwise indistinguishable from a good
 * file until playback fails.
 */
class DownloadRepository(
    private val context: Context,
    private val downloads: DownloadDao,
    private val episodes: EpisodeDao,
    private val agent: AgentApi,
) {
    val all: Flow<List<DownloadEntity>> get() = downloads.observeAll()

    fun mediaDir(): File = File(context.filesDir, "media").apply { mkdirs() }

    /** `<filesDir>/media/<episodeId>.<ext>` — path carries no meaning, the ID does. */
    fun fileFor(episodeId: String, relPath: String): File {
        val ext = relPath.substringAfterLast('.', "mkv")
        return File(mediaDir(), "$episodeId.$ext")
    }

    suspend fun localFile(episodeId: String): File? {
        val row = downloads.byId(episodeId) ?: return null
        if (row.state != DownloadState.COMPLETE) return null
        val file = File(row.localPath)
        return file.takeIf { it.isFile }
    }

    suspend fun enqueue(episodeId: String) {
        val episode = episodes.byId(episodeId) ?: return
        val target = fileFor(episodeId, episode.relPath)
        downloads.upsert(
            DownloadEntity(
                episodeId = episodeId,
                localPath = target.absolutePath,
                bytesDownloaded = if (target.isFile) target.length() else 0,
                totalBytes = episode.sizeBytes,
                state = DownloadState.QUEUED,
                error = null,
                updatedAt = System.currentTimeMillis(),
            ),
        )
        DownloadScheduler.enqueue(context, episodeId)
    }

    suspend fun deleteLocal(episodeId: String) = withContext(Dispatchers.IO) {
        downloads.byId(episodeId)?.let { File(it.localPath).delete() }
        downloads.delete(episodeId)
    }

    /**
     * Download or resume one episode. Returns true on success.
     *
     * Resuming asks for `bytes=<have>-`; the agent answers 206 and the bytes are
     * appended. A 416 means the local file is at or past the end, which is handled by
     * verifying the ID rather than trusting the length.
     */
    suspend fun run(episodeId: String): Boolean = withContext(Dispatchers.IO) {
        val row = downloads.byId(episodeId) ?: return@withContext false
        val file = File(row.localPath)
        val have = if (file.isFile) file.length() else 0

        downloads.upsert(row.copy(state = DownloadState.RUNNING, bytesDownloaded = have, error = null, updatedAt = System.currentTimeMillis()))

        try {
            agent.openEpisode(episodeId, have).use { response ->
                val body = response.body ?: error("empty response body")
                val appending = response.code == 206 && have > 0
                val total = when {
                    appending -> have + body.contentLength().coerceAtLeast(0)
                    else -> body.contentLength().coerceAtLeast(0)
                }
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
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            out.write(buffer, 0, read)
                            written += read
                            downloads.upsert(
                                downloads.byId(episodeId)!!.copy(
                                    bytesDownloaded = written,
                                    totalBytes = if (total > 0) total else row.totalBytes,
                                    state = DownloadState.RUNNING,
                                    updatedAt = System.currentTimeMillis(),
                                ),
                            )
                        }
                        out.fd.sync()
                    }
                }
            }

            // Verify by content, not by length.
            val actual = EpisodeId.ofFile(file)
            if (actual != episodeId) {
                file.delete()
                downloads.upsert(
                    downloads.byId(episodeId)!!.copy(
                        state = DownloadState.FAILED,
                        bytesDownloaded = 0,
                        error = "content mismatch: got $actual",
                        updatedAt = System.currentTimeMillis(),
                    ),
                )
                return@withContext false
            }

            downloads.upsert(
                downloads.byId(episodeId)!!.copy(
                    state = DownloadState.COMPLETE,
                    bytesDownloaded = file.length(),
                    totalBytes = file.length(),
                    error = null,
                    updatedAt = System.currentTimeMillis(),
                ),
            )
            true
        } catch (e: Exception) {
            downloads.upsert(
                downloads.byId(episodeId)?.copy(
                    state = DownloadState.FAILED,
                    bytesDownloaded = if (file.isFile) file.length() else 0,
                    error = e.message ?: e::class.simpleName,
                    updatedAt = System.currentTimeMillis(),
                ) ?: return@withContext false,
            )
            false
        }
    }

    /** Optional setting: reclaim space once an episode has been watched. */
    suspend fun pruneWatched(): Int {
        var removed = 0
        for (episode in episodes.all()) {
            if (!episode.watched) continue
            if (localFile(episode.episodeId) == null) continue
            deleteLocal(episode.episodeId)
            removed += 1
        }
        return removed
    }
}
