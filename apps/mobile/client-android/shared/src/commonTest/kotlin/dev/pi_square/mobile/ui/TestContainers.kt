package dev.pi_square.mobile.ui

import com.russhwolf.settings.MapSettings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import dev.pi_square.mobile.domain.remote.pairing.SettingsSecretStore
import dev.pi_square.mobile.data.remote.MemorySessionCache
import dev.pi_square.mobile.domain.work.DesktopMirror
import dev.pi_square.mobile.domain.work.MirrorPlatform

/** A desktop mirror with nothing paired and nothing to reach, for tests of other screens. */
fun unpairedMirror(scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)): DesktopMirror =
    DesktopMirror(
        MirrorPlatform(
            settings = MapSettings(),
            secrets = SettingsSecretStore(MapSettings()),
            cache = MemorySessionCache(),
            createTransport = { _, _ -> error("this test has no desktop") },
            deviceName = "Test",
            now = { 0L },
        ),
        scope,
    )
