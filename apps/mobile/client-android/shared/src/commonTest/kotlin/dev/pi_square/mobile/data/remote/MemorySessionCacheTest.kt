package dev.pi_square.mobile.data.remote

import kotlin.test.Test

class MemorySessionCacheTest {
    @Test
    fun keepsTheMostRecentAndDropsTranscripts() {
        SessionCacheContract.exercise(MemorySessionCache())
    }
}
