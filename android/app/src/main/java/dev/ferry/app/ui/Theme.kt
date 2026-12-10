package dev.ferry.app.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

// Midnight Slate & Indigo palette
private val SlateBg = Color(0xFF0D1117)
private val SlateSurface = Color(0xFF161B22)
private val SlateSurfaceVariant = Color(0xFF21262D)
private val SlateSurfaceHigh = Color(0xFF1E242C)
private val SlateSurfaceHighest = Color(0xFF28303B)
private val IndigoPrimary = Color(0xFF7C9BFF)
private val IndigoOnPrimary = Color(0xFF0A1229)
private val IndigoPrimaryContainer = Color(0xFF1E2B52)
private val IndigoOnPrimaryContainer = Color(0xFFDCE4FF)
private val SteelSecondary = Color(0xFF9BA8B8)
private val SteelOnSecondary = Color(0xFF141B24)
private val SteelSecondaryContainer = Color(0xFF252D38)
private val SteelOnSecondaryContainer = Color(0xFFD7E0EA)
private val SlateText = Color(0xFFF0F6FC)
private val SlateMuted = Color(0xFF8B949E)
private val SlateOutline = Color(0xFF30363D)
private val SlateOutlineVariant = Color(0xFF262C34)

private val DarkScheme = darkColorScheme(
    primary = IndigoPrimary,
    onPrimary = IndigoOnPrimary,
    primaryContainer = IndigoPrimaryContainer,
    onPrimaryContainer = IndigoOnPrimaryContainer,
    secondary = SteelSecondary,
    onSecondary = SteelOnSecondary,
    secondaryContainer = SteelSecondaryContainer,
    onSecondaryContainer = SteelOnSecondaryContainer,
    background = SlateBg,
    onBackground = SlateText,
    surface = SlateSurface,
    onSurface = SlateText,
    surfaceVariant = SlateSurfaceVariant,
    onSurfaceVariant = SlateMuted,
    surfaceContainerLowest = SlateBg,
    surfaceContainerLow = Color(0xFF12161D),
    surfaceContainer = SlateSurface,
    surfaceContainerHigh = SlateSurfaceHigh,
    surfaceContainerHighest = SlateSurfaceHighest,
    outline = SlateOutline,
    outlineVariant = SlateOutlineVariant,
)

private val LightScheme = lightColorScheme(
    primary = Color(0xFF3B5BDB),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFDFE6FF),
    onPrimaryContainer = Color(0xFF10205C),
    secondary = Color(0xFF4F5D75),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFE4E9F2),
    onSecondaryContainer = Color(0xFF1A2230),
    background = Color(0xFFF6F8FA),
    onBackground = Color(0xFF12171F),
    surface = Color.White,
    onSurface = Color(0xFF12171F),
    surfaceVariant = Color(0xFFEAEFF4),
    onSurfaceVariant = Color(0xFF57606A),
    outline = Color(0xFFD0D7DE),
    outlineVariant = Color(0xFFE1E6EC),
)

@Composable
fun FerryTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = if (isSystemInDarkTheme()) DarkScheme else LightScheme,
        content = content,
    )
}
