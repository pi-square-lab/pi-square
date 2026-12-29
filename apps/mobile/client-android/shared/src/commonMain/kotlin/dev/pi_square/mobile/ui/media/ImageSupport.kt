package dev.pi_square.mobile.ui.media

import androidx.compose.ui.graphics.ImageBitmap

expect fun imageBitmapFromBytes(bytes: ByteArray): ImageBitmap?
