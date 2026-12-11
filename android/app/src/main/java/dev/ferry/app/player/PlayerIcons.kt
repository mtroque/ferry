package dev.ferry.app.player

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.unit.dp

/**
 * Lightweight Material-style 24dp vector icons for the player controls.
 *
 * Defined inline rather than pulling in `material-icons-extended` (~30 MB of icons
 * we do not use) so the APK stays lean.
 */
object PlayerIcons {

    val ArrowBack: ImageVector by lazy {
        icon("ArrowBack") {
            path(fill = SolidColor(Color.White)) {
                moveTo(20f, 11f)
                horizontalLineTo(7.83f)
                lineTo(13.42f, 5.41f)
                lineTo(12f, 4f)
                lineTo(4f, 12f)
                lineTo(12f, 20f)
                lineTo(13.41f, 18.59f)
                lineTo(7.83f, 13f)
                horizontalLineTo(20f)
                close()
            }
        }
    }

    val Play: ImageVector by lazy {
        icon("Play") {
            path(fill = SolidColor(Color.White)) {
                moveTo(8f, 5f)
                verticalLineTo(19f)
                lineTo(19f, 12f)
                close()
            }
        }
    }

    val Pause: ImageVector by lazy {
        icon("Pause") {
            path(fill = SolidColor(Color.White)) {
                moveTo(6f, 5f)
                horizontalLineTo(10f)
                verticalLineTo(19f)
                horizontalLineTo(6f)
                close()
                moveTo(14f, 5f)
                horizontalLineTo(18f)
                verticalLineTo(19f)
                horizontalLineTo(14f)
                close()
            }
        }
    }

    /** Counter-clockwise circular open-chevron arrow; "10" is centered inside by the button. */
    val Rewind: ImageVector by lazy {
        icon("Rewind") {
            path(
                stroke = SolidColor(Color.White),
                strokeLineWidth = 1.45f,
                strokeLineCap = StrokeCap.Round,
                strokeLineJoin = StrokeJoin.Round,
            ) {
                moveTo(3.66f, 15.37f)
                arcTo(
                    horizontalEllipseRadius = 9.0f,
                    verticalEllipseRadius = 9.0f,
                    theta = 0f,
                    isMoreThanHalf = true,
                    isPositiveArc = false,
                    x1 = 4.91f,
                    y1 = 6.46f,
                )
            }
            path(
                stroke = SolidColor(Color.White),
                strokeLineWidth = 1.45f,
                strokeLineCap = StrokeCap.Round,
                strokeLineJoin = StrokeJoin.Round,
            ) {
                moveTo(4.67f, 3.07f)
                lineTo(4.91f, 6.46f)
                lineTo(8.21f, 5.64f)
            }
        }
    }

    /** Clockwise circular open-chevron arrow; "10" is centered inside by the button. */
    val Forward: ImageVector by lazy {
        icon("Forward") {
            path(
                stroke = SolidColor(Color.White),
                strokeLineWidth = 1.45f,
                strokeLineCap = StrokeCap.Round,
                strokeLineJoin = StrokeJoin.Round,
            ) {
                moveTo(20.34f, 15.37f)
                arcTo(
                    horizontalEllipseRadius = 9.0f,
                    verticalEllipseRadius = 9.0f,
                    theta = 0f,
                    isMoreThanHalf = true,
                    isPositiveArc = true,
                    x1 = 19.09f,
                    y1 = 6.46f,
                )
            }
            path(
                stroke = SolidColor(Color.White),
                strokeLineWidth = 1.45f,
                strokeLineCap = StrokeCap.Round,
                strokeLineJoin = StrokeJoin.Round,
            ) {
                moveTo(19.33f, 3.07f)
                lineTo(19.09f, 6.46f)
                lineTo(15.79f, 5.64f)
            }
        }
    }

    val Fullscreen: ImageVector by lazy {
        icon("Fullscreen") {
            path(fill = SolidColor(Color.White)) {
                moveTo(7f, 14f)
                horizontalLineTo(5f)
                verticalLineTo(19f)
                horizontalLineTo(10f)
                verticalLineTo(17f)
                horizontalLineTo(7f)
                close()
                moveTo(5f, 10f)
                horizontalLineTo(7f)
                verticalLineTo(7f)
                horizontalLineTo(10f)
                verticalLineTo(5f)
                horizontalLineTo(5f)
                close()
                moveTo(17f, 17f)
                horizontalLineTo(14f)
                verticalLineTo(19f)
                horizontalLineTo(19f)
                verticalLineTo(14f)
                horizontalLineTo(17f)
                close()
                moveTo(14f, 5f)
                verticalLineTo(7f)
                horizontalLineTo(17f)
                verticalLineTo(10f)
                horizontalLineTo(19f)
                verticalLineTo(5f)
                close()
            }
        }
    }

    val FullscreenExit: ImageVector by lazy {
        icon("FullscreenExit") {
            path(fill = SolidColor(Color.White)) {
                moveTo(5f, 16f)
                horizontalLineTo(8f)
                verticalLineTo(19f)
                horizontalLineTo(10f)
                verticalLineTo(14f)
                horizontalLineTo(5f)
                close()
                moveTo(8f, 8f)
                horizontalLineTo(5f)
                verticalLineTo(10f)
                horizontalLineTo(10f)
                verticalLineTo(5f)
                horizontalLineTo(8f)
                close()
                moveTo(14f, 19f)
                horizontalLineTo(16f)
                verticalLineTo(16f)
                horizontalLineTo(19f)
                verticalLineTo(14f)
                horizontalLineTo(14f)
                close()
                moveTo(16f, 8f)
                verticalLineTo(5f)
                horizontalLineTo(14f)
                verticalLineTo(10f)
                horizontalLineTo(19f)
                verticalLineTo(8f)
                close()
            }
        }
    }

    val Subtitles: ImageVector by lazy {
        icon("Subtitles") {
            path(fill = SolidColor(Color.White)) {
                moveTo(20f, 4f)
                horizontalLineTo(4f)
                curveTo(2.9f, 4f, 2f, 4.9f, 2f, 6f)
                verticalLineTo(18f)
                curveTo(2f, 19.1f, 2.9f, 20f, 4f, 20f)
                horizontalLineTo(20f)
                curveTo(21.1f, 20f, 22f, 19.1f, 22f, 18f)
                verticalLineTo(6f)
                curveTo(22f, 4.9f, 21.1f, 4f, 20f, 4f)
                close()
                moveTo(4f, 12f)
                horizontalLineTo(8f)
                verticalLineTo(14f)
                horizontalLineTo(4f)
                close()
                moveTo(14f, 18f)
                horizontalLineTo(4f)
                verticalLineTo(16f)
                horizontalLineTo(14f)
                close()
                moveTo(20f, 18f)
                horizontalLineTo(16f)
                verticalLineTo(16f)
                horizontalLineTo(20f)
                close()
                moveTo(20f, 14f)
                horizontalLineTo(10f)
                verticalLineTo(12f)
                horizontalLineTo(20f)
                close()
            }
        }
    }

    val AudioTrack: ImageVector by lazy {
        icon("AudioTrack") {
            path(fill = SolidColor(Color.White)) {
                moveTo(12f, 3f)
                curveTo(7.03f, 3f, 3f, 7.03f, 3f, 12f)
                verticalLineTo(19f)
                curveTo(3f, 20.1f, 3.9f, 21f, 5f, 21f)
                horizontalLineTo(9f)
                verticalLineTo(13f)
                horizontalLineTo(5f)
                verticalLineTo(12f)
                curveTo(5f, 8.13f, 8.13f, 5f, 12f, 5f)
                curveTo(15.87f, 5f, 19f, 8.13f, 19f, 12f)
                verticalLineTo(13f)
                horizontalLineTo(15f)
                verticalLineTo(21f)
                horizontalLineTo(19f)
                curveTo(20.1f, 21f, 21f, 20.1f, 21f, 19f)
                verticalLineTo(12f)
                curveTo(21f, 7.03f, 16.97f, 3f, 12f, 3f)
                close()
            }
        }
    }

    val Speed: ImageVector by lazy {
        icon("Speed") {
            path(fill = SolidColor(Color.White)) {
                moveTo(20.38f, 8.57f)
                lineTo(19.15f, 10.43f)
                curveTo(19.69f, 11.53f, 20f, 12.73f, 20f, 14f)
                curveTo(20f, 15.1f, 19.77f, 16.15f, 19.35f, 17.1f)
                horizontalLineTo(4.65f)
                curveTo(4.23f, 16.15f, 4f, 15.1f, 4f, 14f)
                curveTo(4f, 9.58f, 7.58f, 6f, 12f, 6f)
                curveTo(13.52f, 6f, 14.94f, 6.43f, 16.15f, 7.17f)
                lineTo(17.99f, 5.93f)
                curveTo(16.29f, 4.71f, 14.23f, 4f, 12f, 4f)
                curveTo(6.48f, 4f, 2f, 8.48f, 2f, 14f)
                curveTo(2f, 15.85f, 2.5f, 17.55f, 3.35f, 19f)
                horizontalLineTo(20.65f)
                curveTo(21.5f, 17.55f, 22f, 15.85f, 22f, 14f)
                curveTo(22f, 12.01f, 21.41f, 10.14f, 20.38f, 8.57f)
                close()
                moveTo(10.59f, 15.41f)
                curveTo(11.37f, 16.19f, 12.64f, 16.19f, 13.42f, 15.41f)
                lineTo(19.08f, 6.92f)
                lineTo(10.59f, 12.58f)
                curveTo(9.81f, 13.36f, 9.81f, 14.63f, 10.59f, 15.41f)
                close()
            }
        }
    }

    val Brightness: ImageVector by lazy {
        icon("Brightness") {
            path(fill = SolidColor(Color.White)) {
                moveTo(20f, 8.69f)
                verticalLineTo(4f)
                horizontalLineTo(15.31f)
                lineTo(12f, 0.69f)
                lineTo(8.69f, 4f)
                horizontalLineTo(4f)
                verticalLineTo(8.69f)
                lineTo(0.69f, 12f)
                lineTo(4f, 15.31f)
                verticalLineTo(20f)
                horizontalLineTo(8.69f)
                lineTo(12f, 23.31f)
                lineTo(15.31f, 20f)
                horizontalLineTo(20f)
                verticalLineTo(15.31f)
                lineTo(23.31f, 12f)
                close()
                moveTo(12f, 18f)
                curveTo(8.69f, 18f, 6f, 15.31f, 6f, 12f)
                curveTo(6f, 8.69f, 8.69f, 6f, 12f, 6f)
                curveTo(15.31f, 6f, 18f, 8.69f, 18f, 12f)
                curveTo(18f, 15.31f, 15.31f, 18f, 12f, 18f)
                close()
                moveTo(12f, 8f)
                curveTo(9.79f, 8f, 8f, 9.79f, 8f, 12f)
                curveTo(8f, 14.21f, 9.79f, 16f, 12f, 16f)
                curveTo(14.21f, 16f, 16f, 14.21f, 16f, 12f)
                curveTo(16f, 9.79f, 14.21f, 8f, 12f, 8f)
                close()
            }
        }
    }

    val VolumeUp: ImageVector by lazy {
        icon("VolumeUp") {
            path(fill = SolidColor(Color.White)) {
                moveTo(3f, 9f)
                verticalLineTo(15f)
                horizontalLineTo(7f)
                lineTo(12f, 20f)
                verticalLineTo(4f)
                lineTo(7f, 9f)
                horizontalLineTo(3f)
                close()
                moveTo(16.5f, 12f)
                curveTo(16.5f, 10.23f, 15.48f, 8.71f, 14f, 7.97f)
                verticalLineTo(16.02f)
                curveTo(15.48f, 15.29f, 16.5f, 13.77f, 16.5f, 12f)
                close()
                moveTo(14f, 3.23f)
                verticalLineTo(5.29f)
                curveTo(16.89f, 6.15f, 19f, 8.83f, 19f, 12f)
                curveTo(19f, 15.17f, 16.89f, 17.85f, 14f, 18.71f)
                verticalLineTo(20.77f)
                curveTo(18.01f, 19.86f, 21f, 16.28f, 21f, 12f)
                curveTo(21f, 7.72f, 18.01f, 4.14f, 14f, 3.23f)
                close()
            }
        }
    }

    val VolumeOff: ImageVector by lazy {
        icon("VolumeOff") {
            path(fill = SolidColor(Color.White)) {
                moveTo(16.5f, 12f)
                curveTo(16.5f, 10.23f, 15.48f, 8.71f, 14f, 7.97f)
                verticalLineTo(10.18f)
                lineTo(16.45f, 12.63f)
                curveTo(16.48f, 12.43f, 16.5f, 12.22f, 16.5f, 12f)
                close()
                moveTo(19f, 12f)
                curveTo(19f, 12.94f, 18.8f, 13.82f, 18.46f, 14.64f)
                lineTo(19.97f, 16.15f)
                curveTo(20.63f, 14.91f, 21f, 13.5f, 21f, 12f)
                curveTo(21f, 7.72f, 18.01f, 4.14f, 14f, 3.23f)
                verticalLineTo(5.29f)
                curveTo(16.89f, 6.15f, 19f, 8.83f, 19f, 12f)
                close()
                moveTo(4.27f, 3f)
                lineTo(3f, 4.27f)
                lineTo(7.73f, 9f)
                horizontalLineTo(3f)
                verticalLineTo(15f)
                horizontalLineTo(7f)
                lineTo(12f, 20f)
                verticalLineTo(13.27f)
                lineTo(16.25f, 17.52f)
                curveTo(15.58f, 18.04f, 14.83f, 18.45f, 14f, 18.7f)
                verticalLineTo(20.76f)
                curveTo(15.38f, 20.45f, 16.63f, 19.81f, 17.69f, 18.95f)
                lineTo(19.73f, 21f)
                lineTo(21f, 19.73f)
                lineTo(12f, 10.73f)
                lineTo(4.27f, 3f)
                close()
                moveTo(12f, 4f)
                lineTo(9.91f, 6.09f)
                lineTo(12f, 8.18f)
                verticalLineTo(4f)
                close()
            }
        }
    }

    private inline fun icon(name: String, block: ImageVector.Builder.() -> Unit): ImageVector =
        ImageVector.Builder(
            name = name,
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = 24f,
            viewportHeight = 24f,
        ).apply(block).build()
}
