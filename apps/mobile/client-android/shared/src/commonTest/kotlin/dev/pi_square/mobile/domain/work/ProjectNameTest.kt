package dev.pi_square.mobile.domain.work

import dev.pi_square.mobile.domain.remote.RemoteProjectSummary
import dev.pi_square.mobile.domain.remote.RemoteSessionStatus
import dev.pi_square.mobile.domain.remote.RemoteSessionSummary
import kotlin.test.Test
import kotlin.test.assertEquals

class ProjectNameTest {
    @Test
    fun namesAProjectByTheDesktopThenBySessionsThenByItsFolder() {
        val state =
            MirrorState(
                projects = listOf(RemoteProjectSummary("/code/pi-square", "pi-square", "project", 3)),
                sessions = listOf(RemoteSessionSummary("s1", "/code/api", "API 服务", "t", null, 1, RemoteSessionStatus.Idle, false)),
            )
        assertEquals("pi-square", state.projectName("/code/pi-square"))
        assertEquals("API 服务", state.projectName("/code/api"))
        assertEquals("tools", state.projectName("C:\\work\\tools\\"))
    }
}
