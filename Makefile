# SDK location, in order: an explicit SDK=..., $ANDROID_HOME,
# $ANDROID_SDK_ROOT, then the platform default. Component versions are
# overridable too:  make apk NDK_VERSION=28.1.13356709
#
# Host OS for the NDK prebuilt path: macOS = darwin-x86_64, Linux = linux-x86_64.
# Override with NDK_HOST=... if cross-building from somewhere else.
UNAME_S := $(shell uname -s)
ifeq ($(UNAME_S),Darwin)
SDK_DEFAULT := $(HOME)/Library/Android/sdk
NDK_HOST := darwin-x86_64
else
SDK_DEFAULT := $(HOME)/Android/Sdk
NDK_HOST := linux-x86_64
endif

SDK ?= $(firstword $(ANDROID_HOME) $(ANDROID_SDK_ROOT) $(SDK_DEFAULT))
NDK_VERSION ?= 28.0.13004108
BUILD_TOOLS_VERSION ?= 35.0.1
ANDROID_PLATFORM ?= android-34

NDK ?= $(SDK)/ndk/$(NDK_VERSION)
BUILD_TOOLS := $(SDK)/build-tools/$(BUILD_TOOLS_VERSION)
PLATFORM := $(SDK)/platforms/$(ANDROID_PLATFORM)/android.jar
NDK_SYSROOT_LIB := $(NDK)/toolchains/llvm/prebuilt/$(NDK_HOST)/sysroot/usr/lib/aarch64-linux-android

NDK_BUILD := $(NDK)/ndk-build
AAPT2     := $(BUILD_TOOLS)/aapt2
ZIPALIGN  := $(BUILD_TOOLS)/zipalign
APKSIGNER := $(BUILD_TOOLS)/apksigner

D8        := $(BUILD_TOOLS)/d8
JAVAC     := javac

OUT       := build
APK_NAME  := vibe-os.apk
KEYSTORE  := $(OUT)/debug.keystore

# Release signing — scripts/release.sh passes KEYSTORE_PATH / KEYSTORE_PASS / KEY_ALIAS
# (or box-rebuild.sh, from REMOTE_KEYSTORE). Defaults fall back to the debug keystore.
KEYSTORE_PATH ?= $(KEYSTORE)
KEYSTORE_PASS ?= android
KEY_ALIAS     ?= androiddebugkey
KEY_PASS      ?= $(KEYSTORE_PASS)
VERSION_CODE  ?= 1
VERSION_NAME  ?= dev-$(shell git rev-parse --short HEAD 2>/dev/null || echo 0)
# The shipped code tree, assets/payload.tar in the APK: the commit's
# vibe/android (committed files only; the pax header names the commit).
# Normal mode installs from it on first launch and Rescue resets to it
# (docs/security-modes.md). ~6 MB tar, ~1.7 MB zipped.
PAYLOAD_REF   ?= HEAD
RELEASE_APK   := vibe-os-$(VERSION_CODE).apk
MANIFEST_URL_BASE ?= https://example.invalid

LOADER_APK := vibe-os-loader.apk

# libvibe.so is the shared engine (engine/*.c, also the Kindle and iOS core)
# on QuickJS, hosted by app/jni/host_android.c. See docs/architecture.md.
QJS_VERSION := 2026-06-04
QJS_ARTIFACTS := tools/kindle/artifacts
QJS_DIR := $(QJS_ARTIFACTS)/quickjs-$(QJS_VERSION)

.PHONY: all doctor ndk apk apk-release install push clean loader-manifest loader-apk loader-install loader-push-so loader-run loader-template

all: apk

# Preflight: report every build prerequisite before you hit a cryptic failure.
# Never fails a build — it prints and exits non-zero only if something is missing.
doctor:
	@echo "SDK            $(SDK)"
	@echo "NDK            $(NDK)"
	@echo "build-tools    $(BUILD_TOOLS)"
	@echo "platform jar   $(PLATFORM)"
	@echo "ndk host       $(NDK_HOST)"
	@echo
	@miss=0; \
	for f in "$(NDK_BUILD)" "$(AAPT2)" "$(ZIPALIGN)" "$(APKSIGNER)" "$(D8)" "$(PLATFORM)"; do \
		if [ -e "$$f" ]; then echo "  ok      $$f"; \
		else echo "  MISSING $$f"; miss=1; fi; \
	done; \
	for c in javac adb; do \
		if command -v $$c >/dev/null 2>&1; then echo "  ok      $$c ($$(command -v $$c))"; \
		else echo "  MISSING $$c (not on PATH)"; miss=1; fi; \
	done; \
	if [ -f vibe/fonts/default.ttf ]; then echo "  ok      vibe/fonts/default.ttf"; \
	else echo "  MISSING vibe/fonts/default.ttf — run: bash scripts/fetch-fonts.sh"; miss=1; fi; \
	if [ -f vibe/fonts/Inter-Regular.ttf ]; then echo "  ok      vibe/fonts/Inter-Regular.ttf"; \
	else echo "  MISSING vibe/fonts/Inter-Regular.ttf (UI font) — run: bash scripts/fetch-fonts.sh"; miss=1; fi; \
	echo; \
	if [ $$miss -eq 0 ]; then echo "all good — 'make run' should work"; \
	else echo "set SDK=/path/to/android-sdk (or \$$ANDROID_HOME), or install the missing pieces"; exit 1; fi

# QuickJS sources (same tarball the Kindle runner builds from), fetched once.
$(QJS_DIR)/quickjs.c:
	@mkdir -p $(QJS_ARTIFACTS)
	@if [ ! -f $(QJS_ARTIFACTS)/quickjs-$(QJS_VERSION).tar.xz ]; then \
		curl -fL https://bellard.org/quickjs/quickjs-$(QJS_VERSION).tar.xz \
			-o $(QJS_ARTIFACTS)/quickjs-$(QJS_VERSION).tar.xz.part && \
		mv $(QJS_ARTIFACTS)/quickjs-$(QJS_VERSION).tar.xz.part \
			$(QJS_ARTIFACTS)/quickjs-$(QJS_VERSION).tar.xz; \
	fi
	tar -xf $(QJS_ARTIFACTS)/quickjs-$(QJS_VERSION).tar.xz -C $(QJS_ARTIFACTS)

# obj-quickjs, not obj: build/obj may still hold objects from the removed
# JavaScriptCore build.
NDK_DEPS := $(QJS_DIR)/quickjs.c
NDK_OBJ := $(OUT)/obj-quickjs

# Step 1: Build native .so files
# BERRRY_WINE=1 links berrry.wine's Windows guest into libvibe.so
# (docs/berrry-wine.md; guest pinned in tools/wine/wine-assembly.lock). Off by
# default: the default build is unchanged.
BERRRY_WINE ?= 0

ndk: $(NDK_DEPS)
	sh tools/kindle/patch-quickjs.sh $(QJS_DIR)
	rm -f $(OUT)/libs/arm64-v8a/libvibe.so $(NDK_OBJ)/local/arm64-v8a/objs/vibe/__/__/engine/boot.o
	@if [ "$(BERRRY_WINE)" = "1" ]; then QJS_DIR=$(CURDIR)/$(QJS_DIR) WINE_GEN_ONLY=1 tools/wine/build-wine.sh >/dev/null; fi
	$(NDK_BUILD) BERRRY_WINE=$(BERRRY_WINE) BERRRY_GIT_SHA=$$(sh scripts/git-sha.sh) \
		NDK_PROJECT_PATH=$(CURDIR)/app \
		NDK_OUT=$(CURDIR)/$(NDK_OBJ) \
		NDK_LIBS_OUT=$(CURDIR)/$(OUT)/libs \
		APP_BUILD_SCRIPT=$(CURDIR)/app/jni/Android.mk \
		NDK_APPLICATION_MK=$(CURDIR)/app/jni/Application.mk \
		-j$$(nproc 2>/dev/null || sysctl -n hw.ncpu)

# Step 2: Compile Java → DEX
dex:
	@mkdir -p $(OUT)/java
	$(JAVAC) -source 11 -target 11 -classpath $(PLATFORM) \
		-d $(OUT)/java \
		app/java/com/vibe/os/*.java
	$(D8) --min-api 28 --output $(OUT) $(OUT)/java/com/vibe/os/*.class

# Step 3: Package APK
apk: ndk dex
	@mkdir -p $(OUT)/apk
	# Compile resources (the launcher icon; regenerate with
	# tools/android/make-launcher-icon.sh)
	$(AAPT2) compile --dir app/res -o $(OUT)/res.zip
	$(AAPT2) link \
		-o $(OUT)/apk/base.apk \
		--manifest app/src/main/AndroidManifest.xml \
		$(OUT)/res.zip \
		-I $(PLATFORM) \
		--min-sdk-version 28 \
		--target-sdk-version 28 \
		--version-code $(VERSION_CODE) \
		--version-name $(VERSION_NAME) \
		-v
	# Add native libs to APK
	rm -rf $(OUT)/apk_contents
	cd $(OUT) && mkdir -p apk_contents/lib/arm64-v8a
	cp $(OUT)/libs/arm64-v8a/libvibe.so $(OUT)/apk_contents/lib/arm64-v8a/
	# libvibe.so is the only native lib. Do not copy bootstrap libs (ICU,
	# expat) in here: they were WPE leftovers, ~75 MB nothing loaded. Bootstrap
	# programs find their libs in $$PREFIX/lib via LD_LIBRARY_PATH (pty_android.c).
	cp $(OUT)/classes.dex $(OUT)/apk_contents/
	mkdir -p $(OUT)/apk_contents/assets
	git archive --format=tar -o $(OUT)/apk_contents/assets/payload.tar $(PAYLOAD_REF) vibe/android
	cd $(OUT)/apk_contents && zip -r ../apk/base.apk lib/ classes.dex assets/
	# Align
	$(ZIPALIGN) -f 4 $(OUT)/apk/base.apk $(OUT)/apk/aligned.apk
	# Create debug keystore if needed
	@if [ ! -f $(KEYSTORE_PATH) ] && [ "$(KEYSTORE_PATH)" = "$(KEYSTORE)" ]; then \
		keytool -genkey -v \
			-keystore $(KEYSTORE) \
			-storepass android \
			-alias androiddebugkey \
			-keypass android \
			-keyalg RSA -keysize 2048 -validity 10000 \
			-dname "CN=Debug,O=Debug,C=US"; \
	fi
	# Sign
	$(APKSIGNER) sign \
		--ks $(KEYSTORE_PATH) \
		--ks-pass pass:$(KEYSTORE_PASS) \
		--ks-key-alias $(KEY_ALIAS) \
		--key-pass pass:$(KEY_PASS) \
		--out $(OUT)/$(APK_NAME) \
		$(OUT)/apk/aligned.apk
	@echo "\n✓ Built $(OUT)/$(APK_NAME)"

# Release build: produces $(OUT)/$(RELEASE_APK) + $(OUT)/vibe-latest.json.
# Driven by scripts/release.sh — overrides VERSION_CODE/NAME, KEYSTORE_*, MANIFEST_URL_BASE.
apk-release: apk
	cp $(OUT)/$(APK_NAME) $(OUT)/$(RELEASE_APK)
	@SHA=$$( (sha256sum $(OUT)/$(RELEASE_APK) 2>/dev/null || shasum -a 256 $(OUT)/$(RELEASE_APK)) | cut -d" " -f1); \
	printf '{\n  "versionCode": %s,\n  "versionName": "%s",\n  "url": "%s/%s",\n  "sha256": "%s",\n  "minSupportedVersionCode": 1,\n  "rolloutPercent": 100\n}\n' \
	  "$(VERSION_CODE)" "$(VERSION_NAME)" "$(MANIFEST_URL_BASE)" "$(RELEASE_APK)" "$$SHA" \
	  > $(OUT)/vibe-latest.json
	@echo "\n✓ Release: $(OUT)/$(RELEASE_APK)"
	@cat $(OUT)/vibe-latest.json

# Step 3: Install on device
install: apk
	adb install -r $(OUT)/$(APK_NAME)
	@echo "\n✓ Installed"

# Push widget files to device (new tree structure)
push:
	adb shell mkdir -p /sdcard/berry-os/vibe/state /sdcard/berry-os/vibe/data /sdcard/berry-os/vibe/fonts
	# Push to the PARENT dir, not /vibe/android — adb push copies LOCAL into an
	# existing REMOTE dir, so a /android suffix double-nests to android/android.
	adb push vibe/android /sdcard/berry-os/vibe
	@for f in vibe/fonts/*; do [ -f "$$f" ] && adb push "$$f" "/sdcard/berry-os/vibe/fonts/$$(basename $$f)" || true; done
	@for f in vibe/*.css; do [ -f "$$f" ] && adb push "$$f" "/sdcard/berry-os/vibe/$$(basename $$f)" || true; done
	@echo "\n✓ Widgets pushed"

# Install + push + launch
run: install push
	adb shell am start -n com.vibe.os/com.vibe.os.VibeNativeActivity
	@echo "\n✓ Launched"

# --- Loader APK (for on-device hot .so reload) ---
# Builds a minimal APK with just libvibe_loader.so.
# The loader dlopen()s libvibe_real.so from the app's data dir at startup.

# The loader manifest is DERIVED from the real one, swapping only the native
# lib name — a hand-maintained copy drifted badly (it was missing 24 of the 31
# permissions, every service/receiver, and the whole Java side, so the loader
# had no IME, no SMS, no camera).
loader-manifest:
	@mkdir -p $(OUT)
	sed 's|android:value="vibe"|android:value="vibe_loader"|' \
		app/src/main/AndroidManifest.xml > $(OUT)/AndroidManifest-loader.xml
	@grep -q 'vibe_loader' $(OUT)/AndroidManifest-loader.xml

loader-apk: ndk dex loader-manifest
	@rm -rf $(OUT)/loader $(OUT)/loader_contents
	@mkdir -p $(OUT)/loader
	$(AAPT2) compile --dir app/res -o $(OUT)/res.zip
	$(AAPT2) link \
		-o $(OUT)/loader/base.apk \
		--manifest $(OUT)/AndroidManifest-loader.xml \
		$(OUT)/res.zip \
		-I $(PLATFORM) \
		--min-sdk-version 28 \
		--target-sdk-version 28 \
		--version-code $(VERSION_CODE) \
		--version-name $(VERSION_NAME) \
		-v
	cd $(OUT) && mkdir -p loader_contents/lib/arm64-v8a
	cp $(OUT)/libs/arm64-v8a/libvibe_loader.so $(OUT)/loader_contents/lib/arm64-v8a/
	cp $(OUT)/classes.dex $(OUT)/loader_contents/
	mkdir -p $(OUT)/loader_contents/assets
	git archive --format=tar -o $(OUT)/loader_contents/assets/payload.tar $(PAYLOAD_REF) vibe/android
	cd $(OUT)/loader_contents && zip -r ../loader/base.apk lib/ classes.dex assets/
	$(ZIPALIGN) -f 4 $(OUT)/loader/base.apk $(OUT)/loader/aligned.apk
	# Same key as `apk` (KEYSTORE_PATH), or the loader can't install over it.
	@if [ ! -f $(KEYSTORE_PATH) ] && [ "$(KEYSTORE_PATH)" = "$(KEYSTORE)" ]; then \
		keytool -genkey -v \
			-keystore $(KEYSTORE) \
			-storepass android \
			-alias androiddebugkey \
			-keypass android \
			-keyalg RSA -keysize 2048 -validity 10000 \
			-dname "CN=Debug,O=Debug,C=US"; \
	fi
	$(APKSIGNER) sign \
		--ks $(KEYSTORE_PATH) \
		--ks-pass pass:$(KEYSTORE_PASS) \
		--ks-key-alias $(KEY_ALIAS) \
		--key-pass pass:$(KEY_PASS) \
		--out $(OUT)/$(LOADER_APK) \
		$(OUT)/loader/aligned.apk
	@echo "\n✓ Built $(OUT)/$(LOADER_APK)"

loader-install: loader-apk
	adb install -r $(OUT)/$(LOADER_APK)
	@echo "\n✓ Installed loader APK"

# Push libvibe_real.so to sdcard staging area (loader copies to app data dir on start)
loader-push-so: ndk
	adb shell mkdir -p /sdcard/berry-os/vibe/lib
	adb push $(OUT)/libs/arm64-v8a/libvibe.so /sdcard/berry-os/vibe/lib/libvibe_real.so
	@echo "\n✓ Pushed libvibe_real.so to staging"

# Full loader workflow: install loader APK, push .so, push widgets, launch
loader-run: loader-install loader-push-so push
	adb shell am start -n com.vibe.os/com.vibe.os.VibeNativeActivity
	@echo "\n✓ Launched (loader mode)"

# --- Template APK (for on-device APK builds) ---
# Builds a loader APK without libvibe_real.so — just the loader.
# On-device build-apk.sh replaces the .so inside this template.
loader-template: loader-apk
	@mkdir -p $(OUT)
	cp $(OUT)/$(LOADER_APK) $(OUT)/vibe-os-template.apk
	@echo "\n✓ Template APK: $(OUT)/vibe-os-template.apk"
	@echo "Push to device: adb push $(OUT)/vibe-os-template.apk /sdcard/berry-os/vibe/template.apk"

clean:
	rm -rf $(OUT)
	$(NDK_BUILD) -C app/jni \
		NDK_PROJECT_PATH=app \
		NDK_OUT=$(CURDIR)/$(NDK_OBJ) \
		NDK_LIBS_OUT=$(CURDIR)/$(OUT)/libs \
		APP_BUILD_SCRIPT=app/jni/Android.mk \
		NDK_APPLICATION_MK=app/jni/Application.mk \
		clean 2>/dev/null || true
