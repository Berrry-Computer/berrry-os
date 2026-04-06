# WPE Source Overrides

The repo no longer tracks `app/jni/wpe-ref/wpe-source/`.

Instead, it tracks only the modified upstream source files under:

`app/jni/wpe-source-overrides/`

This keeps the main repo small while still preserving the exact modified file
versions we care about.

## Layout

- External checkout: `app/jni/wpe-ref/wpe-source/`
- Tracked overrides: `app/jni/wpe-source-overrides/`
- File list: `app/jni/wpe-source-overrides/MANIFEST.txt`

## Apply tracked overrides into a local checkout

```sh
scripts/apply-wpe-source-overrides.sh
```

This copies the tracked override files into `app/jni/wpe-ref/wpe-source/`.

## Refresh tracked overrides from a local checkout

```sh
scripts/import-wpe-source-overrides.sh
```

This copies the files listed in `MANIFEST.txt` from the local external checkout
back into `app/jni/wpe-source-overrides/`.

## Notes

- The Android app build does not compile `wpe-source` directly; it links against
  prebuilt WPE libraries in `third_party/wpe/lib/`.
- The external `wpe-source` checkout is still useful for engine work,
  rebuilding WPE, and keeping local context while debugging.
