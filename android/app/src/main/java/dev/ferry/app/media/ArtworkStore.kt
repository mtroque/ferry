package dev.ferry.app.media

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import dev.ferry.app.net.ServerApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Artwork, cached on disk by content hash.
 *
 * Artwork is addressed by `sha256` of its bytes, which makes the cache unusually
 * simple: an entry can never go stale, so there is no revalidation, no expiry and no
 * invalidation path. A hit is a file read; a miss is one authenticated GET.
 *
 * Hand-rolled rather than pulled from an image-loading library. ferry needs exactly two
 * behaviours - "read this hash from disk" and "fetch it once if absent" - and a cache
 * keyed by immutable content hash is the one case where the hard parts of image caching
 * (staleness, eviction correctness, request coalescing across changing URLs) do not
 * arise. The in-flight map below is the only coordination needed, so a list scrolling
 * past twenty episodes that share one poster issues one request.
 */
class ArtworkStore(
    private val context: Context,
    private val api: ServerApi,
) {
    private val memory = object : LinkedHashMap<String, Bitmap>(0, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Bitmap>?): Boolean =
            size > MEMORY_ENTRIES
    }
    private val memoryLock = Mutex()
    private class Gate(val mutex: Mutex = Mutex(), var waiters: Int = 0)
    private val inFlight = mutableMapOf<String, Gate>()
    private val inFlightLock = Mutex()

    private fun dir(): File = File(context.filesDir, "artwork").apply { mkdirs() }

    private fun fileFor(artworkId: String): File = File(dir(), "$artworkId.jpg")

    /**
     * The bitmap for an artwork id, fetching it once if this device has not seen it.
     *
     * Returns null when the id is unknown to the server or the network is unavailable;
     * callers draw a placeholder. A missing poster is never worth an error.
     */
    suspend fun load(artworkId: String): Bitmap? {
        memoryLock.withLock { memory[artworkId] }?.let { return it }

        // One fetch per id, however many list rows ask at once. Ref-counted so entries
        // are removed once all waiters finish rather than accumulating for the process lifetime.
        val gate = inFlightLock.withLock {
            inFlight.getOrPut(artworkId) { Gate() }.also { it.waiters += 1 }
        }
        return try {
            gate.mutex.withLock {
                memoryLock.withLock { memory[artworkId] }?.let { return@withLock it }

                val bitmap = withContext(Dispatchers.IO) {
                    val file = fileFor(artworkId)
                    val bytes = if (file.isFile) file.readBytes() else fetch(artworkId, file)
                    bytes?.let { BitmapFactory.decodeByteArray(it, 0, it.size) }
                }
                if (bitmap != null) memoryLock.withLock { memory[artworkId] = bitmap }
                bitmap
            }
        } finally {
            inFlightLock.withLock {
                gate.waiters -= 1
                if (gate.waiters <= 0 && inFlight[artworkId] === gate) {
                    inFlight.remove(artworkId)
                }
            }
        }
    }

    private suspend fun fetch(artworkId: String, target: File): ByteArray? {
        val bytes = api.artwork(artworkId) ?: return null
        // Written via a temp file so a killed process cannot leave a half-written image
        // sitting under a hash that promises its contents.
        val temp = File(target.parentFile, "${artworkId}.part")
        temp.writeBytes(bytes)
        if (!temp.renameTo(target)) temp.delete()
        return bytes
    }

    /** Whether this device already has the bytes, without fetching. */
    fun isCached(artworkId: String): Boolean = fileFor(artworkId).isFile

    /** Total bytes the artwork cache is using, for the Settings screen. */
    suspend fun cacheBytes(): Long = withContext(Dispatchers.IO) {
        dir().listFiles()?.sumOf { it.length() } ?: 0
    }

    suspend fun clear() = withContext(Dispatchers.IO) {
        dir().listFiles()?.forEach { it.delete() }
        memoryLock.withLock { memory.clear() }
        Unit
    }

    private companion object {
        /**
         * Enough for a screenful of posters several times over. Artwork is at most
         * 600x900, so an entry is well under a megabyte decoded.
         */
        const val MEMORY_ENTRIES = 48
    }
}
