package com.vibe.os;

import android.content.Context;
import android.graphics.Rect;
import android.os.Bundle;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewParent;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityNodeProvider;
import java.nio.charset.StandardCharsets;

/**
 * The canvas's tap targets as accessibility nodes (TalkBack, Switch Access,
 * uiautomator). The whole screen is one native surface, so this transparent
 * full-window view stands in for it: one virtual child per target the engine
 * publishes (host_android.c a11y_publish -> VibeNativeActivity
 * .setAccessibilityTargets), virtual id = index in that list. Later targets are
 * drawn on top, so a point resolves to the LAST one containing it.
 *
 * It takes no input: NativeActivity's input queue gets every touch and key
 * first, and the native side answers all of them, except hover (explore by
 * touch) while a service is on, which it hands back so it lands here. Not
 * focusable, so it never takes key or IME focus from the hidden editor.
 * ACTION_CLICK becomes a native tap at the target's center
 * (VibeNativeActivity.nativeOnAccessibilityClick). Hand-written in place of
 * AndroidX's ExploreByTouchHelper: no Gradle here.
 */
final class AccessibilityView extends View {
    private static final int HOST = View.NO_ID;
    private static final int NONE = Integer.MIN_VALUE;

    /* One published list, replaced whole (UI thread reads, JS thread writes). */
    private static final class Targets {
        final int fbW, fbH;
        final String[] ids, labels;
        final int[] rects;   /* x, y, w, h per target, framebuffer px */
        Targets(int fbW, int fbH, String[] ids, String[] labels, int[] rects) {
            this.fbW = fbW; this.fbH = fbH; this.ids = ids; this.labels = labels; this.rects = rects;
        }
    }

    private volatile Targets targets = new Targets(1, 1, new String[0], new String[0], new int[0]);
    private int focused = NONE, hovered = NONE;
    private final int[] loc = new int[2];
    private final Provider provider = new Provider();

    AccessibilityView(Context context) {
        super(context);
        setFocusable(false);
        setFocusableInTouchMode(false);
        setClickable(false);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_YES);
    }

    /* JS thread: a new list. text = "id\0label\0" per target, UTF-8. */
    void publish(int fbW, int fbH, byte[] text, int[] rects) {
        int n = rects.length / 4;
        String[] ids = new String[n], labels = new String[n];
        String[] parts = new String(text, StandardCharsets.UTF_8).split("\0", -1);
        for (int i = 0; i < n; i++) {
            ids[i] = 2 * i < parts.length ? parts[2 * i] : "";
            labels[i] = 2 * i + 1 < parts.length ? parts[2 * i + 1] : ids[i];
        }
        final Targets next = new Targets(Math.max(1, fbW), Math.max(1, fbH), ids, labels, rects);
        post(new Runnable() {
            @Override public void run() { swap(next); }
        });
    }

    /* UI thread. Focus and hover follow their target's id to its new index. */
    private void swap(Targets next) {
        Targets was = targets;
        targets = next;
        focused = follow(was, next, focused);
        hovered = follow(was, next, hovered);
        if (!isEnabledA11y()) return;
        AccessibilityEvent e = AccessibilityEvent.obtain(AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED);
        e.setContentChangeTypes(AccessibilityEvent.CONTENT_CHANGE_TYPE_SUBTREE);
        e.setPackageName(getContext().getPackageName());
        e.setSource(this);
        ViewParent parent = getParent();
        if (parent != null) parent.requestSendAccessibilityEvent(this, e);
    }

    private static int follow(Targets was, Targets next, int index) {
        if (index == NONE || index < 0 || index >= was.ids.length) return NONE;
        String id = was.ids[index];
        if (index < next.ids.length && next.ids[index].equals(id)) return index;
        for (int i = 0; i < next.ids.length; i++) if (next.ids[i].equals(id)) return i;
        return NONE;
    }

    private boolean isEnabledA11y() {
        AccessibilityManager am = (AccessibilityManager) getContext().getSystemService(Context.ACCESSIBILITY_SERVICE);
        return am != null && am.isEnabled();
    }

    /* Framebuffer px -> this view's coordinates. Touch coordinates are window
     * coordinates and the framebuffer is the window's size, so this is the
     * identity unless the two ever differ. */
    private Rect viewRect(Targets t, int i) {
        View root = getRootView();
        float sx = root.getWidth() > 0 ? (float) root.getWidth() / t.fbW : 1f;
        float sy = root.getHeight() > 0 ? (float) root.getHeight() / t.fbH : 1f;
        getLocationInWindow(loc);
        int x = t.rects[i * 4], y = t.rects[i * 4 + 1], w = t.rects[i * 4 + 2], h = t.rects[i * 4 + 3];
        return new Rect(Math.round(x * sx) - loc[0], Math.round(y * sy) - loc[1],
                        Math.round((x + w) * sx) - loc[0], Math.round((y + h) * sy) - loc[1]);
    }

    private int targetAt(float vx, float vy) {
        Targets t = targets;
        for (int i = t.ids.length - 1; i >= 0; i--)
            if (viewRect(t, i).contains((int) vx, (int) vy)) return i;
        return NONE;
    }

    @Override public boolean onTouchEvent(MotionEvent event) { return false; }

    /* Explore by touch: what ExploreByTouchHelper.dispatchHoverEvent does. */
    @Override
    public boolean dispatchHoverEvent(MotionEvent event) {
        AccessibilityManager am = (AccessibilityManager) getContext().getSystemService(Context.ACCESSIBILITY_SERVICE);
        if (am == null || !am.isEnabled() || !am.isTouchExplorationEnabled()) return super.dispatchHoverEvent(event);
        int action = event.getActionMasked();
        if (action == MotionEvent.ACTION_HOVER_EXIT) { setHovered(NONE); return true; }
        if (action != MotionEvent.ACTION_HOVER_ENTER && action != MotionEvent.ACTION_HOVER_MOVE) return false;
        int at = targetAt(event.getX(), event.getY());
        setHovered(at);
        return at != NONE;
    }

    private void setHovered(int index) {
        if (index == hovered) return;
        int was = hovered;
        hovered = index;
        if (index != NONE) send(index, AccessibilityEvent.TYPE_VIEW_HOVER_ENTER);
        if (was != NONE) send(was, AccessibilityEvent.TYPE_VIEW_HOVER_EXIT);
    }

    private void send(int index, int type) {
        ViewParent parent = getParent();
        if (parent == null || !isEnabledA11y()) return;
        Targets t = targets;
        AccessibilityEvent e = AccessibilityEvent.obtain(type);
        e.setPackageName(getContext().getPackageName());
        e.setClassName("android.widget.Button");
        if (index >= 0 && index < t.ids.length) e.setContentDescription(t.labels[index]);
        e.setSource(this, index);
        parent.requestSendAccessibilityEvent(this, e);
    }

    @Override
    public AccessibilityNodeProvider getAccessibilityNodeProvider() { return provider; }

    private final class Provider extends AccessibilityNodeProvider {
        @Override
        public AccessibilityNodeInfo createAccessibilityNodeInfo(int id) {
            Targets t = targets;
            if (id == HOST) {
                AccessibilityNodeInfo info = AccessibilityNodeInfo.obtain(AccessibilityView.this);
                onInitializeAccessibilityNodeInfo(info);
                for (int i = 0; i < t.ids.length; i++) info.addChild(AccessibilityView.this, i);
                return info;
            }
            if (id < 0 || id >= t.ids.length) return null;
            AccessibilityNodeInfo info = AccessibilityNodeInfo.obtain(AccessibilityView.this, id);
            info.setParent(AccessibilityView.this);
            info.setPackageName(getContext().getPackageName());
            info.setClassName("android.widget.Button");
            info.setContentDescription(t.labels[id]);
            info.setViewIdResourceName(t.ids[id]);
            Rect r = viewRect(t, id);
            info.setBoundsInParent(r);
            int[] screen = new int[2];
            getLocationOnScreen(screen);
            r.offset(screen[0], screen[1]);
            info.setBoundsInScreen(r);
            info.setVisibleToUser(true);
            info.setEnabled(true);
            info.setClickable(true);
            info.setFocusable(true);
            info.addAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_CLICK);
            boolean has = focused == id;
            info.setAccessibilityFocused(has);
            info.addAction(has ? AccessibilityNodeInfo.AccessibilityAction.ACTION_CLEAR_ACCESSIBILITY_FOCUS
                               : AccessibilityNodeInfo.AccessibilityAction.ACTION_ACCESSIBILITY_FOCUS);
            return info;
        }

        @Override
        public AccessibilityNodeInfo findFocus(int focus) {
            if (focus != AccessibilityNodeInfo.FOCUS_ACCESSIBILITY || focused == NONE) return null;
            return createAccessibilityNodeInfo(focused);
        }

        @Override
        public boolean performAction(int id, int action, Bundle arguments) {
            if (id == HOST) return performAccessibilityAction(action, arguments);
            Targets t = targets;
            if (id < 0 || id >= t.ids.length) return false;
            switch (action) {
                case AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS:
                    if (focused == id) return false;
                    if (focused != NONE) send(focused, AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUS_CLEARED);
                    focused = id;
                    send(id, AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUSED);
                    return true;
                case AccessibilityNodeInfo.ACTION_CLEAR_ACCESSIBILITY_FOCUS:
                    if (focused != id) return false;
                    focused = NONE;
                    send(id, AccessibilityEvent.TYPE_VIEW_ACCESSIBILITY_FOCUS_CLEARED);
                    return true;
                case AccessibilityNodeInfo.ACTION_CLICK: {
                    int x = t.rects[id * 4] + t.rects[id * 4 + 2] / 2;
                    int y = t.rects[id * 4 + 1] + t.rects[id * 4 + 3] / 2;
                    try {
                        VibeNativeActivity.nativeOnAccessibilityClick(x, y);
                    } catch (UnsatisfiedLinkError e) {
                        return false;   /* native side not up yet */
                    }
                    send(id, AccessibilityEvent.TYPE_VIEW_CLICKED);
                    return true;
                }
                default:
                    return false;
            }
        }
    }
}
