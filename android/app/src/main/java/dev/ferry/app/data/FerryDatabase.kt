package dev.ferry.app.data

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.TypeConverter
import androidx.room.TypeConverters

@Database(
    entities = [EpisodeEntity::class, EventEntity::class, DownloadEntity::class, MetaEntity::class],
    version = 1,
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

        fun build(context: Context): FerryDatabase =
            Room.databaseBuilder(context, FerryDatabase::class.java, "ferry.db")
                // The queue must survive upgrades: losing it loses watched state that
                // has not reached the server yet.
                .build()
    }
}

class Converters {
    @TypeConverter
    fun toDownloadState(value: String): DownloadState = DownloadState.valueOf(value)

    @TypeConverter
    fun fromDownloadState(state: DownloadState): String = state.name
}
