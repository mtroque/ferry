package dev.ferry.tsnetferry;

/**
 * Compile-time stand-in for the gomobile-generated class, used only when
 * {@code app/libs/tsnetferry.aar} has not been built yet (see ../../tsnet-android).
 *
 * Every method throws, loudly and immediately. The app checks
 * {@code BuildConfig.HAVE_TSNET} before touching this, and falls back to direct
 * LAN/tailnet addresses — so a development build works without an NDK, and a build that
 * genuinely needs the tailnet fails with an explanation rather than a mystery.
 *
 * Replace it by running: cd tsnet-android && make aar
 */
// Signatures match the gomobile-generated class exactly, including `throws Exception`
// on start, so swapping the real .aar in needs no call-site changes.
public final class Tsnetferry {
    private static final String MESSAGE =
        "tsnetferry.aar is not built. Run `make aar` in tsnet-android/ (needs Go, gomobile and an NDK), "
            + "or use direct LAN/tailnet addresses in Settings.";

    private Tsnetferry() {}

    public static String start(String stateDir, String hostname, String authKey) throws Exception {
        throw new UnsupportedOperationException(MESSAGE);
    }

    public static String status() {
        return "stopped: aar not built";
    }

    public static String proxyAddr() {
        return "";
    }

    public static String proxyURL() {
        return "";
    }

    public static void stop() {}
}
