package com.iot.simmanager.data.local

import androidx.room.Database
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(entities = [UssdResultEntity::class, OutboxEntity::class], version = 3, exportSchema = false)
abstract class AppDatabase : RoomDatabase() {
    abstract fun ussdResultDao(): UssdResultDao
    abstract fun outboxDao(): OutboxDao

    companion object {
        /** Adds the durable SMS outbox without touching existing USSD results. */
        val MIGRATION_2_3: Migration = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    "CREATE TABLE IF NOT EXISTS `sms_outbox` (" +
                        "`dedupKey` TEXT NOT NULL, `sender` TEXT NOT NULL, `body` TEXT NOT NULL, " +
                        "`timestamp` INTEGER NOT NULL, `simSlot` INTEGER, `status` TEXT NOT NULL, " +
                        "`attempts` INTEGER NOT NULL, `nextAttemptAt` INTEGER NOT NULL, `lastError` TEXT, " +
                        "`createdAt` INTEGER NOT NULL, `updatedAt` INTEGER NOT NULL, PRIMARY KEY(`dedupKey`))"
                )
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_sms_outbox_status` ON `sms_outbox` (`status`)")
                db.execSQL("CREATE INDEX IF NOT EXISTS `index_sms_outbox_nextAttemptAt` ON `sms_outbox` (`nextAttemptAt`)")
            }
        }
    }
}
