package dev.ferry.app.media

import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest

/**
 * Content-derived episode identity. The Kotlin half of docs/episode-id.md:
 *
 *   CHUNK = 4 MiB
 *   size >= 2*CHUNK : sha256( uint64_le(size) || first CHUNK || last CHUNK )
 *   size <  2*CHUNK : sha256( uint64_le(size) || whole file )
 *
 * Must stay byte-for-byte identical to packages/shared/src/episode-id.ts. Both are
 * pinned by packages/shared/testdata/vectors.json, which this module's unit test loads
 * from the same file.
 */
object EpisodeId {
    const val CHUNK_BYTES = 4 * 1024 * 1024
    const val WHOLE_FILE_LIMIT = 2 * CHUNK_BYTES
    private const val READ_BUFFER = 1024 * 1024

    fun sizePrefix(size: Long): ByteArray =
        ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(size).array()

    fun ofBytes(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(sizePrefix(bytes.size.toLong()))
        if (bytes.size >= WHOLE_FILE_LIMIT) {
            digest.update(bytes, 0, CHUNK_BYTES)
            digest.update(bytes, bytes.size - CHUNK_BYTES, CHUNK_BYTES)
        } else {
            digest.update(bytes)
        }
        return digest.digest().toHex()
    }

    /** Reads at most 8 MiB regardless of file size. */
    fun ofFile(file: File): String {
        val size = file.length()
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(sizePrefix(size))

        RandomAccessFile(file, "r").use { raf ->
            val buffer = ByteArray(READ_BUFFER)
            fun feed(start: Long, length: Long) {
                raf.seek(start)
                var remaining = length
                while (remaining > 0) {
                    val want = minOf(remaining, READ_BUFFER.toLong()).toInt()
                    val read = raf.read(buffer, 0, want)
                    if (read <= 0) throw IllegalStateException("unexpected EOF reading ${file.path}")
                    digest.update(buffer, 0, read)
                    remaining -= read
                }
            }

            if (size >= WHOLE_FILE_LIMIT) {
                feed(0, CHUNK_BYTES.toLong())
                feed(size - CHUNK_BYTES, CHUNK_BYTES.toLong())
            } else {
                feed(0, size)
            }
        }
        return digest.digest().toHex()
    }

    fun isEpisodeId(value: String): Boolean = value.length == 64 && value.all { it in "0123456789abcdef" }

    private fun ByteArray.toHex(): String {
        val out = StringBuilder(size * 2)
        for (byte in this) {
            val v = byte.toInt() and 0xff
            out.append(HEX[v ushr 4]).append(HEX[v and 0x0f])
        }
        return out.toString()
    }

    private const val HEX = "0123456789abcdef"
}
