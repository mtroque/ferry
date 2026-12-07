package dev.ferry.app

import dev.ferry.app.media.EpisodeId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import kotlin.random.Random

/**
 * The Kotlin half of the episode-ID contract.
 *
 * Vectors come from packages/shared/testdata/vectors.json, copied into the test
 * resources by a Gradle task, so this test and the TypeScript one can never drift onto
 * different vector sets. The vector *files* are generated from the documented byte
 * formula rather than committed.
 */
class EpisodeIdTest {

    private data class Vector(val sizeBytes: Int, val branch: String, val episodeId: String, val note: String)

    private fun loadVectors(): List<Vector> {
        val json = javaClass.classLoader!!.getResourceAsStream("ferry/vectors.json")!!
            .bufferedReader().use { it.readText() }
        // A hand-rolled read keeps kotlinx.serialization out of the unit-test classpath
        // and keeps the test honest about the file's actual shape.
        return Regex(
            """\{\s*"sizeBytes":\s*(\d+),\s*"branch":\s*"(\w+)",\s*"episodeId":\s*"([0-9a-f]{64})",\s*"note":\s*"([^"]*)"\s*\}""",
        ).findAll(json).map { m ->
            Vector(m.groupValues[1].toInt(), m.groupValues[2], m.groupValues[3], m.groupValues[4])
        }.toList()
    }

    /** byte(i) = ((i * 2654435761) + 97) mod 256 — see docs/episode-id.md. */
    private fun vectorBytes(size: Int): ByteArray =
        ByteArray(size) { i -> (((i and 0xff) * 177 + 97) and 0xff).toByte() }

    @Test
    fun `the vectors file is present and complete`() {
        val vectors = loadVectors()
        assertEquals(
            "expected the 7 committed vectors; is the Gradle copy task wired up?",
            7,
            vectors.size,
        )
        assertTrue(vectors.any { it.sizeBytes == 0 })
        assertTrue(vectors.any { it.sizeBytes == EpisodeId.WHOLE_FILE_LIMIT })
    }

    @Test
    fun `every committed vector matches this implementation`() {
        val dir = createTempDir(prefix = "ferry-vectors")
        try {
            for (vector in loadVectors()) {
                val file = File(dir, "vector-${vector.sizeBytes}.bin")
                file.writeBytes(vectorBytes(vector.sizeBytes))

                assertEquals(
                    "episode ID for ${vector.sizeBytes} bytes (${vector.note})",
                    vector.episodeId,
                    EpisodeId.ofFile(file),
                )
                assertEquals(
                    "branch for ${vector.sizeBytes} bytes",
                    if (vector.sizeBytes >= EpisodeId.WHOLE_FILE_LIMIT) "chunks" else "whole",
                    vector.branch,
                )
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `the file and in-memory paths agree`() {
        val dir = createTempDir(prefix = "ferry-agree")
        try {
            for (size in listOf(0, 1, 1024, EpisodeId.WHOLE_FILE_LIMIT, EpisodeId.WHOLE_FILE_LIMIT + 7)) {
                val bytes = vectorBytes(size)
                val file = File(dir, "agree-$size.bin")
                file.writeBytes(bytes)
                assertEquals(EpisodeId.ofFile(file), EpisodeId.ofBytes(bytes))
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `the size prefix is little-endian`() {
        assertEquals(
            listOf<Byte>(1, 0, 0, 0, 0, 0, 0, 0),
            EpisodeId.sizePrefix(1).toList(),
        )
        assertEquals(
            listOf<Byte>(0, 1, 0, 0, 0, 0, 0, 0),
            EpisodeId.sizePrefix(256).toList(),
        )
    }

    @Test
    fun `renaming a file cannot change its ID`() {
        val dir = createTempDir(prefix = "ferry-rename")
        try {
            val bytes = Random(7).nextBytes(4096)
            val release = File(dir, "[Group] Thing [1080p][AB12CD34].mkv").apply { writeBytes(bytes) }
            val filed = File(dir, "One Piece - S12E03 - Post-Enies Lobby 03.mkv").apply { writeBytes(bytes) }
            assertEquals(EpisodeId.ofFile(release), EpisodeId.ofFile(filed))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `two files sharing both chunks but differing in length get different IDs`() {
        // The middle is never hashed, so only the size prefix separates these.
        val a = vectorBytes(EpisodeId.WHOLE_FILE_LIMIT + 1)
        val b = vectorBytes(EpisodeId.WHOLE_FILE_LIMIT + 2)
        a.copyInto(b, 0, 0, EpisodeId.CHUNK_BYTES)
        a.copyInto(b, b.size - EpisodeId.CHUNK_BYTES, a.size - EpisodeId.CHUNK_BYTES, a.size)
        assertNotEquals(EpisodeId.ofBytes(a), EpisodeId.ofBytes(b))
    }

    @Test
    fun `isEpisodeId is strict about shape`() {
        val valid = "a".repeat(64)
        assertTrue(EpisodeId.isEpisodeId(valid))
        assertFalse(EpisodeId.isEpisodeId(valid.uppercase()))
        assertFalse(EpisodeId.isEpisodeId(valid.take(63)))
        assertFalse(EpisodeId.isEpisodeId(valid.take(63) + "z"))
    }
}
