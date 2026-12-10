package com.vibe.os;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;

/*
 * The Home button's target: owns the HOME intent filter so VibeNativeActivity
 * does not. Android 10+ starts a HOME intent in the home-type root task and
 * does not reuse a singleTask instance that lives in a standard task (one
 * opened from another launcher, `am start -n`, `make loader-push-so`): with
 * HOME on VibeNativeActivity itself that made a second VibeNativeActivity in
 * the same process, a second android_main and a second engine over the first
 * one's globals (two JS threads, black screen, or a SIGSEGV).
 *
 * This activity has no UI (Theme.NoDisplay) and its own task affinity, so the
 * forward below finds VibeNativeActivity's one task (or makes it) instead of
 * landing in the home task. The extra makes Berrry go to the home launcher, as
 * a HOME intent used to (apply_launch_intent in host_android.c).
 * docs/architecture.md, "Home button".
 */
public class HomeActivity extends Activity {
    static final String EXTRA_HOME = "com.vibe.os.HOME";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        forward();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        forward();
    }

    private void forward() {
        Intent i = new Intent(this, VibeNativeActivity.class)
            .setAction(Intent.ACTION_MAIN)
            .putExtra(EXTRA_HOME, true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            startActivity(i);
        } catch (RuntimeException e) {
            android.util.Log.e("VibeHome", "forward to VibeNativeActivity failed", e);
        }
        finish();
        overridePendingTransition(0, 0);
    }
}
