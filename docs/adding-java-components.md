# Adding Java Components to the Build

A how-to for the Android-surface work in `accessibility-automation.md`,
`notification-access.md`, and `default-apps.md`. Each adds a Java
service/receiver and sometimes a resource — both of which the manual APK build
handles, but in non-obvious ways. **None of this can be done on the phone
itself** — there's no javac/d8/aapt2 in the bundled prefix or the proot rootfs.
Either build from a dev machine with the SDK/NDK (`make apk`) or offload the
build to an Ascii Box (see `ascii-box-builds.md`).

## Where Java lives, how it's built

```
hosts/android/java/com/vibe/os/*.java
        │ javac  -classpath android.jar
        ▼  *.class
        │ d8
        ▼  classes.dex   →  zipped into base.apk  (Makefile:83-84)
```

The Makefile already compiles `hosts/android/java/**` and bundles `classes.dex` (the app
is `android:hasCode="true"`). So **adding a new `.java` is free** — drop it in
`hosts/android/java/com/vibe/os/`, declare the component in the manifest, rebuild. No
Makefile change for code-only additions. New classes follow the existing
patterns: `JsProxyHandler` for Java→JS callbacks, a static facade + `volatile`
singleton for JS→service queries (see the bound services in the surface docs).

## The resource wrinkle (only the a11y service hits this)

`make apk` runs `aapt2 link --manifest …` with **no resource inputs** — there is
no `res/` dir and no `resources.arsc` in the APK today (Makefile:45-54, comment:
"minimal - just manifest"). That's fine until a manifest references a resource:

```
android:resource="@xml/accessibility_config"   ← needs a real resource table
```

Whenever a component needs a `res/` resource (so far: only the
`AccessibilityService` config, which *requires* `canPerformGestures` and the
`meta-data` pointer in xml — neither is settable at runtime), add a compile step
before the link:

```make
# in the apk: target, before aapt2 link
$(AAPT2) compile --dir hosts/android/src/main/res -o $(OUT)/apk/res.zip

# then add to the existing aapt2 link invocation:
$(AAPT2) link \
    -o $(OUT)/apk/base.apk \
    --manifest hosts/android/src/main/AndroidManifest.xml \
    -R $(OUT)/apk/res.zip \          # <-- new
    -I $(PLATFORM) \
    --min-sdk-version 28 --target-sdk-version 28 \
    --version-code 1 --version-name 1.0 -v
```

`aapt2 compile --dir` flattens `res/` to a zip of `.flat` files; `-R` feeds them
to link, which then emits `resources.arsc` into `base.apk`. After that,
`@xml/...`, `@string/...`, etc. resolve.

### Which surfaces need res/, which don't

```
SURFACE                     res/xml needed?   why
AccessibilityService        YES               canPerformGestures + meta-data must be in xml
NotificationListener        no                manifest <service> only
SMS / Dialer roles          no                IN_CALL_SERVICE_UI is a manifest meta-data boolean
```

So sequence the build change with the a11y work; the notification and
SMS/dialer surfaces land with a code-only rebuild.

## Manifest editing

One manifest exists:

```
hosts/android/src/main/AndroidManifest.xml          the real app
```

Add services/receivers/permissions there. The loader APK (on-device hot .so)
has no manifest of its own: `make loader-manifest` derives
`build/AndroidManifest-loader.xml` from the real one, changing only
`android:value="vibe"` to `"vibe_loader"`, so new components reach the loader
build automatically.

## Checklist for a new system surface

```
1. hosts/android/java/com/vibe/os/Vibe<Thing>Service.java   (+ shims if abstract callbacks)
2. AndroidManifest.xml: <service>/<receiver> + android:permission + intent-filter
3. (a11y only) hosts/android/src/main/res/xml/<config>.xml + Makefile aapt2 compile/-R
4. (Tier-1 perms) <uses-permission> if not already declared
5. vibe/.../lib/_<thing>.js: env.<thing>.* over callStaticSync + createProxy
6. make apk && make install   (dev machine — NOT on-device)
7. On first run, grant via apps/system/setup (see system-grants.md)
```

## See also

- `docs/system-grants.md` — the grant flows these components require.
- `docs/jni-bridge-extensions.md` — the createProxy/callStaticSync the JS libs use.
- `CLAUDE.md` — the desktop (adb/NDK) vs on-device split; Java needs desktop.
- `Makefile` — apk: target (resource link), dex step.
