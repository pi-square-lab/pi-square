package dev.pi_square.mobile.ui.work

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import org.jetbrains.compose.resources.pluralStringResource
import org.jetbrains.compose.resources.stringResource
import dev.pi_square.mobile.domain.remote.link.LinkChannel
import dev.pi_square.mobile.domain.remote.link.LinkIndicator
import dev.pi_square.mobile.domain.remote.link.LinkSnapshot
import dev.pi_square.mobile.resources.Res
import dev.pi_square.mobile.resources.link_connected
import dev.pi_square.mobile.resources.link_connecting
import dev.pi_square.mobile.resources.link_latency
import dev.pi_square.mobile.resources.link_offline
import dev.pi_square.mobile.resources.link_reconnecting
import dev.pi_square.mobile.resources.link_via_lan
import dev.pi_square.mobile.resources.link_via_p2p
import dev.pi_square.mobile.resources.link_via_relay

/** The link in words, as the status button and its dialog show it. */
@Composable
fun describe(indicator: LinkIndicator): String =
    when (indicator) {
        LinkIndicator.Online -> stringResource(Res.string.link_connected)
        LinkIndicator.Connecting -> stringResource(Res.string.link_connecting)
        is LinkIndicator.Reconnecting -> pluralStringResource(Res.plurals.link_reconnecting, indicator.attempt, indicator.attempt)
        LinkIndicator.Offline -> stringResource(Res.string.link_offline)
    }

/** How the phone reaches the desktop, with the latency when it is known. */
@Composable
fun linkDetail(link: LinkSnapshot): String? {
    val channel = link.channel ?: return null
    val via =
        stringResource(
            when (channel) {
                LinkChannel.P2p -> Res.string.link_via_p2p
                LinkChannel.Lan -> Res.string.link_via_lan
                LinkChannel.Relay -> Res.string.link_via_relay
            },
        )
    val rtt = link.rttMs?.takeIf { it > 0 } ?: return via
    return "$via · ${stringResource(Res.string.link_latency, rtt.toInt())}"
}
