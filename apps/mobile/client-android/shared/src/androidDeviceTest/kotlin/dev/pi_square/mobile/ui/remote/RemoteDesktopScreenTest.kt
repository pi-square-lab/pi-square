package dev.pi_square.mobile.ui.remote

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Rule
import org.junit.runner.RunWith
import dev.pi_square.mobile.app.ThemeMode
import dev.pi_square.mobile.domain.remote.RemoteDeviceStatus
import dev.pi_square.mobile.domain.remote.link.LinkChannel
import dev.pi_square.mobile.domain.remote.link.LinkSnapshot
import dev.pi_square.mobile.domain.remote.link.LinkStatus
import dev.pi_square.mobile.domain.work.MirrorState
import dev.pi_square.mobile.resources.Res
import dev.pi_square.mobile.resources.remote_control_not_allowed
import dev.pi_square.mobile.ui.str
import dev.pi_square.mobile.ui.theme.PiSquareTheme
import kotlin.test.Test

@RunWith(AndroidJUnit4::class)
class RemoteDesktopScreenTest {
    @get:Rule
    val composeRule = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun saysWhereToTurnRemoteControlOnWhenTheDesktopHasItOffForThisPhone() {
        val status = RemoteDeviceStatus("Mac", null, emptyList(), true, 0, desktopControl = false)
        val state = MirrorState(paired = true, link = LinkSnapshot(LinkStatus.Online, LinkChannel.Lan, peerOnline = true, desktop = status))
        composeRule.setContent {
            PiSquareTheme(ThemeMode.Dark) {
                RemoteDesktopScreen(state, viewerUrl = "wss://relay.example/v2/desktop/aaaaaaaaaaaaaaaa/viewer", onClose = {})
            }
        }
        composeRule.onNodeWithTag("remote.unavailable").assertTextEquals(str(Res.string.remote_control_not_allowed))
    }
}
