package dev.ferry.app.data

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.TypeConverter
import androidx.room.TypeConverters
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [EpisodeEntity::class, EventEntity::class, DownloadEntity::class, MetaEntity::class],
    version = 3,
    exportSchema = false,
)
@TypeConverters(Converters::class)
abstract class FerryDatabase : RoomDatabase() {
    abstract fun episodes(): EpisodeDao
    abstract fun events(): EventDao
    abstract fun downloads(): DownloadDao
    abstract fun meta(): MetaDao

    companion object {
        const val KEY_CURSOR = "sync_cursor"

        val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("ALTER TABLE episodes ADD COLUMN mediaType TEXT NOT NULL DEFAULT 'series'")
            }
        }

        // Devices that had already synced movies under schema v1 (before mediaType existed)
        // migrated with DEFAULT 'series' while keeping their old sync_cursor, so incremental
        // sync never re-sent those catalog rows. Resetting sync_cursor forces one clean
        // catalog catch-up from cursor "0" without touching local watch state or queued events.
        val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL("DELETE FROM meta WHERE key = '$KEY_CURSOR'")
            }
        }

        fun build(context: Context): FerryDatabase =
            Room.databaseBuilder(context, FerryDatabase::class.java, "ferry.db")
                // The queue must survive upgrades: losing it loses watched state that
                // has not reached the server yet.
                .addMigrations(MIGRATION_1_2, MIGRATION_2_3)
                .build()
    }
}

class Converters {
    @TypeConverter
    fun toDownloadState(value: String): DownloadState = DownloadState.valueOf(value)

    @TypeConverter
    fun fromDownloadState(state: DownloadState): String = state.name
}
