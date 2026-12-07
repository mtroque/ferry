package dev.ferry.app.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val FerryTeal = Color(0xFF5F9EA0)
private val FerryDeep = Color(0xFF102027)

private val DarkScheme = darkColorScheme(
    primary = FerryTeal,
    background = FerryDeep,
    surface = Color(0xFF16323C),
)

private val LightScheme = lightColorScheme(
    primary = Color(0xFF26686A),
)

@Composable
fun FerryTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = if (isSystemInDarkTheme()) DarkScheme else LightScheme,
        content = content,
    )
}
