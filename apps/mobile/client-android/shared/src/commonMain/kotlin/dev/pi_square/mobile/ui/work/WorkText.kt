package dev.pi_square.mobile.ui.work

import androidx.compose.runtime.Composable
import org.jetbrains.compose.resources.stringResource
import dev.pi_square.mobile.domain.work.MirrorError
import dev.pi_square.mobile.resources.Res
import dev.pi_square.mobile.resources.chat_compacting
import dev.pi_square.mobile.resources.chat_level_high
import dev.pi_square.mobile.resources.chat_level_low
import dev.pi_square.mobile.resources.chat_level_max
import dev.pi_square.mobile.resources.chat_level_medium
import dev.pi_square.mobile.resources.chat_level_minimal
import dev.pi_square.mobile.resources.chat_level_none
import dev.pi_square.mobile.resources.chat_level_off
import dev.pi_square.mobile.resources.chat_level_xhigh
import dev.pi_square.mobile.resources.chat_retrying
import dev.pi_square.mobile.resources.chat_today_at
import dev.pi_square.mobile.resources.work_error_not_connected
import dev.pi_square.mobile.resources.work_error_unknown
import dev.pi_square.mobile.resources.work_untitled
import java.util.Calendar

/** A thinking level in the phone's language; unknown levels show as the desktop names them. */
@Composable
fun levelLabel(level: String): String =
    when (level) {
        "off" -> stringResource(Res.string.chat_level_off)
        "none" -> stringResource(Res.string.chat_level_none)
        "minimal" -> stringResource(Res.string.chat_level_minimal)
        "low" -> stringResource(Res.string.chat_level_low)
        "medium" -> stringResource(Res.string.chat_level_medium)
        "high" -> stringResource(Res.string.chat_level_high)
        "xhigh" -> stringResource(Res.string.chat_level_xhigh)
        "max" -> stringResource(Res.string.chat_level_max)
        else -> level
    }

/** The desktop's `session.state.detail` ("retry 1/3", "compacting") in the phone's language. */
@Composable
fun activityLabel(detail: String?): String? {
    if (detail == "compacting") return stringResource(Res.string.chat_compacting)
    val retry = detail?.let(RETRY::matchEntire) ?: return null
    return stringResource(Res.string.chat_retrying, retry.groupValues[1].toInt(), retry.groupValues[2].toInt())
}

/** "Today 14:05": the time the conversation above started. */
@Composable
fun clockLabel(epochMs: Long): String {
    val calendar = Calendar.getInstance().apply { timeInMillis = epochMs }
    val time = "%02d:%02d".format(calendar.get(Calendar.HOUR_OF_DAY), calendar.get(Calendar.MINUTE))
    return stringResource(Res.string.chat_today_at, time)
}

/** A desktop session's title, or the placeholder the desktop sidebar shows for an untitled one. */
@Composable
fun workSessionTitle(title: String?): String =
    title?.trim()?.takeIf(String::isNotEmpty) ?: stringResource(Res.string.work_untitled)

@Composable
fun MirrorError.message(): String =
    when (this) {
        MirrorError.NotConnected -> stringResource(Res.string.work_error_not_connected)
        MirrorError.Unknown -> stringResource(Res.string.work_error_unknown)
    }

private val RETRY = Regex("retry (\\d+)/(\\d+)")
