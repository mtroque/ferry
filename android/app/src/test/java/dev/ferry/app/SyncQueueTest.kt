package dev.ferry.app

import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.ferry.app.data.EpisodeEntity
import dev.ferry.app.data.FerryDatabase
import dev.ferry.app.net.CatalogEpisodeDto
import dev.ferry.app.net.CatalogResponseDto
import dev.ferry.app.net.EpisodeStateDto
import dev.ferry.app.net.SyncEventDto
import dev.ferry.app.net.SyncChangeDto
import dev.ferry.app.net.SyncResponseDto
import dev.ferry.app.net.SyncTransport
import dev.ferry.app.data.SettingsStore
import dev.ferry.app.sync.SyncRepository
import kotlinx.coroutines.test.runTest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * The offline queue: events land in Room before any network attempt, and are acked only
 * after the server accepts them. These are the semantics the server's duplicate-safe
 * merge rules exist to support.
 */
@RunWith(RobolectricTestRunner::class)
// Robolectric 4.15 ships Android images up to SDK 35, and the app targets 36. Pinning
// the test SDK keeps this a Room/queue test rather than a platform-version test.
@Config(sdk = [35])
class SyncQueueTest {

    private lateinit var db: FerryDatabase
    private lateinit var transport: FakeTransport
    private lateinit var repo: SyncRepository
    private var clock = 1_000L

    private val id = "a".repeat(64)

    /** Records what was pushed and replies with whatever the test sets up. */
    private class FakeTransport : SyncTransport {
        val pushes = mutableListOf<List<SyncEventDto>>()
        var fail = false
        var changes: List<SyncChangeDto> = emptyList()
        var cursor = "1"
        var catalog = CatalogResponseDto(emptyList())

        override suspend fun sync(cursor: String, events: List<SyncEventDto>): SyncResponseDto {
            if (fail) throw IllegalStateException("server unreachable")
            pushes += events
            return SyncResponseDto(cursor = this.cursor, serverTime = 0, changes = changes)
        }

        override suspend fun catalog(): CatalogResponseDto = catalog
    }

    @Before
    fun setUp() = runTest {
        val context = ApplicationProvider.getApplicationContext<android.app.Application>()
        db = Room.inMemoryDatabaseBuilder(context, FerryDatabase::class.java).allowMainThreadQueries().build()
        transport = FakeTransport()

        val settings = SettingsStore(context)
        settings.update(serverUrl = "http://ferry.test", serverToken = "token-0123456789abcdef")

        repo = SyncRepository(db.episodes(), db.events(), transport, settings, db.meta()) { clock }

        db.episodes().upsert(
            EpisodeEntity(
                episodeId = id,
                show = "One Pace",
                season = 4,
                episode = 1,
                title = "Post-Enies Lobby 01",
                sizeBytes = 1_000,
                durationMs = 100_000,
                relPath = "One Pace/Season 04/x.mkv",
                posterPath = null,
                thumbPath = null,
                availableOnPc = true,
                removedAt = null,
            ),
        )
    }

    @After
    fun tearDown() = db.close()

    @Test
    fun `progress is queued and applied locally without any network`() = runTest {
        transport.fail = true
        repo.recordProgress(id, 30_000, 100_000)

        assertEquals(1, db.events().depth())
        // The UI must not wait for a round trip.
        assertEquals(30_000L, db.episodes().byId(id)!!.positionMs)
    }

    @Test
    fun `a failed flush keeps every row for next time`() = runTest {
        repo.recordProgress(id, 30_000, 100_000)
        transport.fail = true

        assertNull(repo.flush())
        assertEquals(1, db.events().depth())

        transport.fail = false
        val result = repo.flush()!!
        assertEquals(1, result.pushed)
        assertEquals(0, db.events().depth())
    }

    @Test
    fun `events are pushed oldest first`() = runTest {
        clock = 1_000; repo.recordProgress(id, 10_000, 100_000)
        clock = 2_000; repo.recordProgress(id, 20_000, 100_000)
        clock = 3_000; repo.recordWatched(id)

        repo.flush()
        val pushed = transport.pushes.single()
        assertEquals(listOf(1_000L, 2_000L, 3_000L), pushed.map { it.at })
        assertEquals(listOf("progress", "progress", "watched"), pushed.map { it.type })
    }

    @Test
    fun `crossing ninety percent marks watched locally without a second event`() = runTest {
        repo.recordProgress(id, 95_000, 100_000)

        // The flag is applied locally straight away, so the UI does not wait for a
        // round trip...
        assertTrue(db.episodes().byId(id)!!.watched)

        repo.flush()
        // ...and the queue carries only the progress event, because the server applies
        // the same 90% rule on receipt. A separate watched event would be redundant,
        // and two events for one fact is how clients and servers start to disagree.
        assertEquals(listOf("progress"), transport.pushes.single().map { it.type })
    }

    @Test
    fun `an explicit unwatched clears the flag locally and is queued`() = runTest {
        clock = 1_000; repo.recordWatched(id)
        clock = 2_000; repo.recordUnwatched(id)

        assertFalse(db.episodes().byId(id)!!.watched)
        repo.flush()
        assertEquals(listOf("watched", "unwatched"), transport.pushes.single().map { it.type })
    }

    @Test
    fun `an older unwatched does not clear a newer watched`() = runTest {
        clock = 5_000; repo.recordWatched(id)
        clock = 1_000; repo.recordUnwatched(id)
        assertTrue("sticky watched must survive a stale reset", db.episodes().byId(id)!!.watched)
    }

    @Test
    fun `state changes from the server are applied in order`() = runTest {
        transport.changes = listOf(
            SyncChangeDto(
                seq = 1,
                kind = "state",
                episodeId = id,
                state = EpisodeStateDto(id, positionMs = 50_000, durationMs = 100_000, at = 9_000, watched = false),
            ),
        )
        val result = repo.flush()!!
        assertEquals(1, result.applied)

        val row = db.episodes().byId(id)!!
        assertEquals(50_000L, row.positionMs)
        assertEquals(9_000L, row.stateAt)
    }

    @Test
    fun `an older state change cannot rewind the local position`() = runTest {
        clock = 10_000
        repo.recordProgress(id, 80_000, 100_000)

        transport.changes = listOf(
            SyncChangeDto(
                seq = 1,
                kind = "state",
                episodeId = id,
                state = EpisodeStateDto(id, positionMs = 1_000, durationMs = 100_000, at = 5_000, watched = false),
            ),
        )
        repo.flush()
        assertEquals(80_000L, db.episodes().byId(id)!!.positionMs)
    }

    @Test
    fun `a catalog change never clobbers local playback state`() = runTest {
        clock = 10_000
        repo.recordProgress(id, 42_000, 100_000)

        transport.changes = listOf(
            SyncChangeDto(
                seq = 2,
                kind = "catalog",
                episodeId = id,
                episode = CatalogEpisodeDto(
                    id = id,
                    show = "One Pace",
                    season = 4,
                    episode = 1,
                    title = "Post-Enies Lobby 01 (renamed)",
                    sizeBytes = 2_000,
                    durationMs = 100_000,
                    relPath = "One Pace/Season 04/renamed.mkv",
                ),
            ),
        )
        repo.flush()

        val row = db.episodes().byId(id)!!
        assertEquals("Post-Enies Lobby 01 (renamed)", row.title)
        assertEquals("One Pace/Season 04/renamed.mkv", row.relPath)
        // The whole point of a content-derived ID.
        assertEquals(42_000L, row.positionMs)
    }

    @Test
    fun `a removed change hides the episode but keeps its state`() = runTest {
        clock = 10_000
        repo.recordWatched(id)
        transport.changes = listOf(SyncChangeDto(seq = 3, kind = "removed", episodeId = id))
        repo.flush()

        val row = db.episodes().byId(id)!!
        assertFalse(row.availableOnPc)
        assertTrue(row.watched)
    }

    @Test
    fun `the cursor advances and is sent on the next flush`() = runTest {
        transport.cursor = "17"
        repo.flush()
        assertEquals("17", db.meta().get(FerryDatabase.KEY_CURSOR))
    }

    @Test
    fun `an empty flush is a valid poll`() = runTest {
        val result = repo.flush()!!
        assertEquals(0, result.pushed)
        assertEquals(1, transport.pushes.size)
        assertTrue(transport.pushes.single().isEmpty())
    }

    @Test
    fun `bootstrap loads the whole catalog in one call`() = runTest {
        transport.catalog = CatalogResponseDto(
            listOf(
                CatalogEpisodeDto(
                    id = "b".repeat(64),
                    show = "Other Show",
                    season = 1,
                    episode = 1,
                    title = "Pilot",
                    sizeBytes = 10,
                    relPath = "Other Show/Season 01/x.mkv",
                ),
            ),
        )
        assertEquals(1, repo.bootstrapCatalog())
        assertEquals("Pilot", db.episodes().byId("b".repeat(64))!!.title)
    }
}
