# MP01 Minimal Phone — Hardware & Software Research

## Device Specs

- **Display:** 600x800 e-ink, 234 dpi, MIPI DSI
- **CPU:** MediaTek MT6789, ARM64 (arm64-v8a)
- **RAM:** ~6GB
- **Android:** 14 (SDK 34)
- **Keyboard:** aw9523b-key, physical QWERTY, I2C on `i2c-6/6-005b`
- **Touch:** fts_ts capacitive touch
- **USB Vendor:** 0x0e8d (MediaTek), product 0x2008 (ALONG MP01)

## E-Ink Panel

- **Panel driver:** `panel-z10-eink-vdo` (MIPI DSI)
- **CPLD:** `eink_cpld` (I2C @ 0x4b on i2c bus `11f00000`)
- **Kernel modules:**
  - `panel_z10_eink_vdo`
  - `panel_z10_eink_i2c` (CPLD control)

## E-Ink Refresh Control

### MinimalRefreshServiceManager

System shared library: `com.minimalcompany.minimalrefreshservice`

Declared in `/system/etc/permissions/com.minimalcompany.minimalrefreshservice.xml` as a shared Java library. The actual `.jar` file was NOT found on the filesystem — it may be compiled into the framework or loaded via a hidden mechanism. The MiniEink APK uses it via `usesOptionalLibraries`.

**API (from decompiled usage in QuickSettingsRepositoryImpl):**

```java
MinimalRefreshServiceManager manager = new MinimalRefreshServiceManager(context);

// Query
manager.getCurrentRefreshMode()       // → int
manager.getSystemRefreshMode()        // → int
manager.getSystemModeType()           // → int
manager.isVideoModeActive()           // → boolean

// Control
manager.setSystemRefreshMode(int mode)
manager.setAppSpecificMode(String packageName, int mode)
manager.removeAppSpecificMode(String packageName)
manager.forceFullRefresh()
```

### Refresh Modes

```
RefreshModeType enum:
  SLOW    = 0  (mapped to mode int 1 for setAppSpecificMode)
  HYBRID  = 1  (mapped to mode int 2)
  ULTRA   = 2  (mapped to mode int 3)
  DEFAULT = 3
```

- **SLOW:** HD quality, slowest refresh. Best for reading.
- **HYBRID:** Balanced quality/speed. Default.
- **ULTRA:** Fastest refresh, lowest quality. For video/gaming. Auto-suggested for camera and YouTube apps.

### Display Settings (via DisplayManager reflection)

```java
DisplayManager dm = context.getSystemService("display");

// Custom MediaTek/Minimal methods (via reflection):
dm.setKeyboardBrightness(int value)    // 0-255
dm.setColourBrightness(int value)      // color temperature
```

### SharedPreferences Keys

Stored in `app_refresh_settings` pref file:

| Key | Type | Description |
|-----|------|-------------|
| `refresh_mode` | int | System-wide refresh mode (1=SLOW, 2=HYBRID, 3=ULTRA) |
| `screen_brightness` | int/float | Screen brightness |
| `keyboard_brightness` | int | Keyboard backlight brightness |
| `display_temperature` | int | Color temperature |
| `contrast` | int | Display contrast |
| `intensity` | int | Display intensity |
| `selected_preset` | string | "NONE", "WARM", "COOL", "NIGHT", "PERSONAL" |
| `auto_brightness_disabled` | bool | |
| `personal_display_brightness` | float | Personal preset brightness |
| `personal_display_temp` | int | Personal preset temperature |
| `personal_keyboard_brightness` | int | Personal preset keyboard brightness |
| `brightness_slider_ui` | int | UI slider position |
| `temperature_slider_ui` | int | UI slider position |
| `keyboard_brightness_slider_ui` | int | UI slider position |

Per-app refresh settings are stored as `packageName → RefreshModeType.name()` in the same pref file.

### Display Presets

```
DisplayPreset enum:
  NONE, WARM, COOL, NIGHT, PERSONAL
```

## Physical Keyboard

- **Device:** aw9523b-key (GPIO expander-based key matrix)
- **Input path:** `/dev/input/event2`
- **Key layout:** `/system/usr/keylayout/Generic.kl`
- **Key char map:** `/system/usr/keychars/Generic.kcm`
- **IDC file:** `/system/usr/idc/aw9523b-key.idc`
- **I2C path:** `/sys/devices/platform/soc/1101a000.i2c/i2c-6/6-005b`
- **Type:** ALPHAKEY, full QWERTY with KEYBOARD class + LIGHT class (backlight)

## Installed Minimal Company Apps

| Package | Location | Description |
|---------|----------|-------------|
| `com.minimalcompany.quicksettings` | `/system/app/MiniEink` | E-ink refresh control, brightness, keyboard backlight, display presets |
| `com.example.minimallauncher` | `/system/app/MiniLauncher` | Stock launcher |
| `com.example.minimalkeyboard` | `/system/app/MiniInput` | Custom keyboard input method |

## Community Resources

- [MP01Experiments/MP01-LineageGSI](https://github.com/MP01Experiments/MP01-LineageGSI) — LineageOS GSI for the phone
- No official SDK or developer documentation found

## Browser / GPU Findings

- The device uses a Mali-G57 / MT6789 graphics stack that appears sensitive to accelerated browser image rendering paths.
- In WPE WebKit on Android, direct accelerated Skia image drawing can produce black image regions even when the decoded source image pixels are valid.
- A temporary raster `SkSurface` fallback inside `GraphicsContextSkia::drawNativeImage()` makes most reCAPTCHA image tiles visible again, which strongly suggests a Mali-specific accelerated image-draw bug rather than a decode or compositor-copy bug.
- Remaining broken pieces are smaller image/content paths that likely need the same fallback policy broadened beyond the current large-image heuristic.

## Open Questions

1. Where is `com.minimalcompany.minimalrefreshservice.jar` actually located? May be compiled into `framework.jar` or `services.jar`.
2. Can we control refresh mode from pure C (without JNI into the Java refresh service)?
3. What ioctls does the `panel-z10-eink-vdo` driver accept? Would need root or kernel source to find out.
4. Can we read the keyboard layout files to understand the key mapping?

## Implications for Vibe OS

- **Refresh control:** We likely need a thin JNI bridge to call `MinimalRefreshServiceManager`, OR we can just let Android handle refresh modes and not worry about it — the system already does per-app refresh mode assignment.
- **Keyboard:** Standard Android input events via AInputQueue, uses Generic.kl layout. Should work fine with NativeActivity.
- **Display:** Standard ANativeWindow API for rendering. 600x800 pixel buffer, grayscale optimized.
- **Our app can register itself for ULTRA refresh mode** via the per-app settings system, which would give us the fastest e-ink refresh for interactive use.
