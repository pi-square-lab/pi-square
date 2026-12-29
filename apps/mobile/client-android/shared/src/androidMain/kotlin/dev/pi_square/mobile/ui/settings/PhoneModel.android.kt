package dev.pi_square.mobile.ui.settings

import android.os.Build
import dev.pi_square.mobile.core.DeviceName

actual fun phoneModel(): String = DeviceName.pick(null, Build.MANUFACTURER, Build.MODEL)
