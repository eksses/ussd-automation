package com.iot.simmanager.di

import android.content.Context
import androidx.room.Room
import com.iot.simmanager.data.local.AppDatabase
import com.iot.simmanager.data.local.UssdResultDao
import com.iot.simmanager.domain.executor.UssdExecutor
import com.iot.simmanager.ussd.TelephonyUssdExecutor
import dagger.Module
import dagger.Provides
import dagger.hilt.InstallIn
import dagger.hilt.android.qualifiers.ApplicationContext
import dagger.hilt.components.SingletonComponent
import javax.inject.Singleton

@Module
@InstallIn(SingletonComponent::class)
object AppModule {

    @Provides
    @Singleton
    fun provideDatabase(@ApplicationContext context: Context): AppDatabase {
        return Room.databaseBuilder(
            context,
            AppDatabase::class.java,
            "epa_ussd_cache.db"
        )
            // Explicit migrations keep the SMS outbox. Only pre-v2 installs may be rebuilt.
            .addMigrations(AppDatabase.MIGRATION_2_3)
            .fallbackToDestructiveMigrationFrom(1)
            .build()
    }

    @Provides
    @Singleton
    fun provideOutboxDao(db: AppDatabase): com.iot.simmanager.data.local.OutboxDao = db.outboxDao()

    @Provides
    @Singleton
    fun provideUssdResultDao(db: AppDatabase): UssdResultDao = db.ussdResultDao()

    @Provides
    @Singleton
    fun provideUssdExecutor(impl: TelephonyUssdExecutor): UssdExecutor = impl
}
