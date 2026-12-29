package dev.pi_square.mobile

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.tooling.preview.Preview
import dev.pi_square.mobile.app.AppContainer
import dev.pi_square.mobile.domain.work.IncomingShare
import dev.pi_square.mobile.domain.work.LaunchTarget
import dev.pi_square.mobile.ui.LocalAppContainer
import dev.pi_square.mobile.ui.RootApp

@Composable
@Preview
fun App(
    container: AppContainer = remember { AppContainer.createDefault() },
    pairingInvite: String? = null,
    onPairingInviteHandled: () -> Unit = {},
    incomingShare: IncomingShare? = null,
    onShareHandled: () -> Unit = {},
    openSession: String? = null,
    onOpenSessionHandled: () -> Unit = {},
    launchTarget: LaunchTarget? = null,
    onLaunchTargetHandled: () -> Unit = {},
) {
    CompositionLocalProvider(LocalAppContainer provides container) {
        RootApp(
            container = container,
            pairingInvite = pairingInvite,
            onPairingInviteHandled = onPairingInviteHandled,
            incomingShare = incomingShare,
            onShareHandled = onShareHandled,
            openSession = openSession,
            onOpenSessionHandled = onOpenSessionHandled,
            launchTarget = launchTarget,
            onLaunchTargetHandled = onLaunchTargetHandled,
        )
    }
}
