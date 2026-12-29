package dev.pi_square.mobile.domain.remote.pairing

import com.russhwolf.settings.MapSettings
import com.russhwolf.settings.Settings
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PairingStoreTest {
    @Test
    fun persistsSecretsApartAndRevokesCleanly() {
        val settings = MapSettings()
        val secrets = MapSettings()
        val store = PairingStore(settings, SettingsSecretStore(secrets)).apply { load() }
        val identity = store.getIdentity()
        assertFalse(store.hasCurrent)

        store.save(DesktopRecord("k1", "MacBook", "p1", "s1", listOf("a:1"), pairedAt = 1, lastSeenAt = 1))
        assertFalse(settings.getStringOrNull(PairingStore.DESKTOPS_KEY).orEmpty().contains("s1"), "the secret stays out of plain settings")
        assertEquals("s1", store.getCurrent()?.mobileSecret)
        store.update("k1") { it.copy(lastEventSequence = 7, lanEndpoints = listOf("b:2")) }

        val reloaded = PairingStore(settings, SettingsSecretStore(secrets)).apply { load() }
        assertContentEquals(identity.publicKey, reloaded.getIdentity().publicKey)
        assertEquals(7L, reloaded.getCurrent()?.lastEventSequence)
        assertEquals(listOf("b:2"), reloaded.getCurrent()?.lanEndpoints)

        reloaded.revoke("k1")
        assertFalse(reloaded.hasCurrent)
        assertNull(secrets.getStringOrNull(PairingStore.secretKey("k1")))
    }

    @Test
    fun unpairingOneComputerDoesNotSwitchToAnotherStoredOne() {
        val settings = MapSettings()
        val store = PairingStore(settings, SettingsSecretStore(MapSettings())).also { it.load() }
        store.save(DesktopRecord("old", "Old", "p0", "s0", emptyList(), pairedAt = 1, lastSeenAt = 1))
        store.save(DesktopRecord("new", "New", "p1", "s1", emptyList(), pairedAt = 2, lastSeenAt = 2))
        store.revoke("new")
        assertNull(store.getCurrent(), "an older pairing does not quietly take over")
        assertNull(PairingStore(settings, SettingsSecretStore(MapSettings())).apply { load() }.getCurrent(), "not on the next launch either")
    }

    @Test
    fun onlyAccessesTheNewPairingNamespace() {
        val touched = mutableListOf<String>()
        val storage = MapSettings()
        val guarded = object : Settings by storage {
            override fun getStringOrNull(key: String): String? {
                touched += key
                return storage.getStringOrNull(key)
            }
        }
        val store = PairingStore(guarded, SettingsSecretStore(guarded)).apply { load() }
        store.save(DesktopRecord("k1", "Desktop", "p1", "s1", emptyList()))
        val reopened = PairingStore(guarded, SettingsSecretStore(guarded)).apply { load() }
        assertContentEquals(store.getIdentity().publicKey, reopened.getIdentity().publicKey)
        assertEquals("s1", reopened.getCurrent()?.mobileSecret)
        assertTrue(touched.isNotEmpty())
        assertTrue((touched + storage.keys).all { it.startsWith("pi-square.") })
    }

    @Test
    fun aCorruptIdentityIsReplacedByAFreshOne() {
        val secrets = MapSettings()
        secrets.putString(PairingStore.IDENTITY_KEY, "not-a-key")
        PairingStore(MapSettings(), SettingsSecretStore(secrets)).load()
        assertTrue(secrets.getStringOrNull(PairingStore.IDENTITY_KEY).orEmpty().length > 10)
    }
}
