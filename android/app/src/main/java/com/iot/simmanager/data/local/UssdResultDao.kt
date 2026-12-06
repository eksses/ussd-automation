package com.iot.simmanager.data.local

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import kotlinx.coroutines.flow.Flow

@Dao
interface UssdResultDao {
    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insert(entity: UssdResultEntity): Long

    @Query("SELECT * FROM ussd_results ORDER BY timestamp DESC, id DESC LIMIT 100")
    fun getRecentResults(): Flow<List<UssdResultEntity>>

    /**
     * One row per executionId (the newest status) so finished/failed runs never leave
     * stale "Dialing..." or "running" cards stuck in the UI list.
     */
    @Query(
        """
        SELECT * FROM ussd_results
        WHERE id IN (SELECT MAX(id) FROM ussd_results GROUP BY executionId)
        ORDER BY timestamp DESC, id DESC
        LIMIT 60
        """
    )
    fun getLatestPerExecution(): Flow<List<UssdResultEntity>>

    @Query(
        """
        SELECT * FROM ussd_results
        WHERE id IN (SELECT MAX(id) FROM ussd_results GROUP BY executionId)
          AND status IN ('running', 'queued', 'dispatched', 'dialing')
        """
    )
    suspend fun getStuckActiveExecutions(): List<UssdResultEntity>

    @Query("SELECT * FROM ussd_results WHERE synced = 0 ORDER BY timestamp ASC, id ASC LIMIT 50")
    suspend fun getUnsyncedResults(): List<UssdResultEntity>

    @Query("UPDATE ussd_results SET synced = 1 WHERE id = :id")
    suspend fun markSynced(id: Long)

    @Query("DELETE FROM ussd_results WHERE executionId = :executionId")
    suspend fun deleteByExecutionId(executionId: String)

    @Query("DELETE FROM ussd_results WHERE id NOT IN (SELECT id FROM ussd_results ORDER BY timestamp DESC, id DESC LIMIT 200)")
    suspend fun pruneOld()

    @Query("DELETE FROM ussd_results")
    suspend fun clearAll()
}
