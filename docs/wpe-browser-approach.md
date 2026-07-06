# WPE Browser Approach

The active Browser app uses the normal Android WebView path:

- `app/jni/webview.c` is a thin JNI wrapper.
- `app/java/com/vibe/os/WebViewBridge.java` owns a visible Android `WebView`.
- `vibe/android/eink/minimal_phone/apps/internet/browser@full/index.js` draws only the Browser chrome and positions the WebView in the content rect.

The WPE WebKit work is kept as reference/experimental code, not the default backend:

- `app/jni/webview_wpe.c`
- `app/jni/vibe_subprocess.c`
- `app/jni/egltrace.c`
- `app/jni/wpe-ref/`
- `app/java/com/vibe/os/WPEProcessLauncher.java`
- `app/java/com/vibe/os/WPEProcessService.java`
- `app/java/com/vibe/os/WPENetworkService.java`
- `docs/wpe-source-overrides.md`

To experiment with WPE again, swap `webview_wpe.c` back into `app/jni/Android.mk`, restore the WPE include paths and shared libraries there, and build with WPE libraries bundled into the APK. The Makefile keeps WPE packaging behind `BUNDLE_WPE=1` so normal builds stay on Android WebView.
