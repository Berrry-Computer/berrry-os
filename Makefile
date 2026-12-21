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
VERSION_NAME  ?= dev-$(shell git rev-parse --short=9 HEAD 2>/dev/null || echo 0)
# The shipped code tree, assets/payload.tar in the APK: the commit's
# os/ (committed files only; the pax header names the commit).
# Normal mode installs from it on first launch and Rescue resets to it
# (docs/security-modes.md). ~6 MB tar, ~1.7 MB zipped.
PAYLOAD_REF   ?= HEAD
# Project instructions belong at the agent working directory, outside os/.
AGENT_GUIDES := CLAUDE.md AGENTS.md .agents/skills/berrry-app/SKILL.md
define package_payload
mkdir -p $(1)/.agents/skills/berrry-app
git archive --format=tar -o $(1)/payload.tar $(PAYLOAD_REF) os
set -e; for f in $(AGENT_GUIDES); do git show "$(PAYLOAD_REF):$$f" > "$(1)/$$f"; done
endef
RELEASE_APK   := vibe-os-$(VERSION_CODE).apk
MANIFEST_URL_BASE ?= https://example.invalid

LOADER_APK := vibe-os-loader.apk

# libvibe.so is the shared engine (engine/*.c, also the Kindle and iOS core)
# on QuickJS, hosted by hosts/android/jni/host_android.c. See docs/architecture.md.
QJS_VERSION := 2026-06-04
QJS_ARTIFACTS := hosts/kindle/artifacts
QJS_DIR := $(QJS_ARTIFACTS)/quickjs-$(QJS_VERSION)

# Which phone the device targets talk to: DEV=mp01 (MP01_SERIAL from the
# environment or tools/devices.env, see tools/devices.sh), else
# $ANDROID_SERIAL, else the only attached device. With two or more attached
# and none chosen, every device target stops and lists them.
DEV ?=
# Each device recipe line starts with $(PICK): it sets $$S (the serial) and
# $$A ("adb -s $$S"), or exits with the reason.
PICK = S=$$(. ./tools/devices.sh && berrry_adb_serial '$(DEV)') || exit 1; A="adb -s $$S";
VIBE_DATA = node scripts/vibe-data --adb --udid "$$S"
APP_ACTIVITY := com.vibe.os/com.vibe.os.VibeNativeActivity
STAGED_SO := /sdcard/berry-os/vibe/lib/libvibe_real.so
# sync-device: the device repo (empty = the app's home, terminal.run's
# default cwd: /sdcard/berry-os in Dev mode) and DRY=1 for checks only.
DEVICE_REPO ?=
DRY ?=

.PHONY: all doctor ndk apk apk-release install push clean loader-manifest loader-apk loader-install loader-push-so loader-run loader-template sync-device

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
# WINE_SPLIT: the guest's C as N files compiled in parallel (1 = one wa.c;
# docs/wine-split-build.md).
WINE_SPLIT ?= 8

ndk: $(NDK_DEPS)
	sh hosts/kindle/patch-quickjs.sh $(QJS_DIR)
	rm -f $(OUT)/libs/arm64-v8a/libvibe.so $(NDK_OBJ)/local/arm64-v8a/objs/vibe/__/__/__/engine/boot.o
	@if [ "$(BERRRY_WINE)" = "1" ]; then QJS_DIR=$(CURDIR)/$(QJS_DIR) WINE_SPLIT=$(WINE_SPLIT) WINE_GEN_ONLY=1 tools/wine/build-wine.sh >/dev/null; fi
	$(NDK_BUILD) BERRRY_WINE=$(BERRRY_WINE) BERRRY_GIT_SHA=$$(sh scripts/git-sha.sh) \
		NDK_PROJECT_PATH=$(CURDIR)/hosts/android \
		NDK_OUT=$(CURDIR)/$(NDK_OBJ) \
		NDK_LIBS_OUT=$(CURDIR)/$(OUT)/libs \
		APP_BUILD_SCRIPT=$(CURDIR)/hosts/android/jni/Android.mk \
		NDK_APPLICATION_MK=$(CURDIR)/hosts/android/jni/Application.mk \
		-j$$(nproc 2>/dev/null || sysctl -n hw.ncpu)

# Step 2: Compile Java → DEX
dex:
	@mkdir -p $(OUT)/java
	$(JAVAC) -source 11 -target 11 -classpath $(PLATFORM) \
		-d $(OUT)/java \
		hosts/android/java/com/vibe/os/*.java
	$(D8) --min-api 27 --output $(OUT) $(OUT)/java/com/vibe/os/*.class

# Step 3: Package APK
apk: ndk dex
	@mkdir -p $(OUT)/apk
	# Compile resources (the launcher icon; regenerate with
	# tools/android/make-launcher-icon.sh)
	$(AAPT2) compile --dir hosts/android/res -o $(OUT)/res.zip
	$(AAPT2) link \
		-o $(OUT)/apk/base.apk \
		--manifest hosts/android/src/main/AndroidManifest.xml \
		$(OUT)/res.zip \
		-I $(PLATFORM) \
		--min-sdk-version 27 \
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
	$(call package_payload,$(OUT)/apk_contents/assets)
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
	@$(PICK) set -x; $$A install -r $(OUT)/$(APK_NAME)
	@echo "\n✓ Installed"

# Push the code tree to a Dev-mode device: os/ -> /sdcard/berry-os/os (the
# layout paths.h reads; vibe/ beside it holds state, data and fonts). Push to
# the PARENT dir, not /sdcard/berry-os/os — adb push copies LOCAL into an
# existing REMOTE dir, so an /os suffix double-nests to os/os. A Normal-mode
# phone keeps its tree in app-private storage, which adb cannot write.
push:
	@$(PICK) set -x; \
	$$A shell mkdir -p /sdcard/berry-os/vibe/state /sdcard/berry-os/vibe/data /sdcard/berry-os/vibe/fonts && \
	$$A push os /sdcard/berry-os
	@$(PICK) for f in vibe/fonts/*; do [ -f "$$f" ] && $$A push "$$f" "/sdcard/berry-os/vibe/fonts/$$(basename $$f)" || true; done
	@$(PICK) for f in vibe/*.css; do [ -f "$$f" ] && $$A push "$$f" "/sdcard/berry-os/vibe/$$(basename $$f)" || true; done
	@echo "\n✓ Widgets pushed"
	@echo "note: adb push leaves the device repo dirty (git status there shows the copies); 'make sync-device' is the git way"

# Install + push + launch
run: install push
	@$(PICK) set -x; $$A shell am start -n $(APP_ACTIVITY)
	@echo "\n✓ Launched"

# Git-based widget sync: the device repo fast-forwards to origin/main (what
# this Mac pushed), through terminal.run (Dev mode only). Refuses when this
# checkout's HEAD is not on origin/main (it says what to push; it never
# pushes) or the device repo has local modifications (e.g. from make push).
# DRY=1 runs every check and stops before the pull.
sync-device:
	@$(PICK) \
	if [ -n "$(DEVICE_REPO)" ]; then CWD="--cwd $(DEVICE_REPO)"; else CWD=""; fi; \
	git fetch -q origin main || { echo "sync-device: git fetch origin main failed"; exit 1; }; \
	if ! git merge-base --is-ancestor HEAD origin/main; then \
		echo "sync-device: this checkout's HEAD ($$(git rev-parse --short=9 HEAD)) is not on origin/main. Push it first (not done for you):"; \
		git log --oneline origin/main..HEAD | sed 's/^/  /'; \
		exit 1; \
	fi; \
	$(VIBE_DATA) --quiet wait --timeout 20 || exit 1; \
	DIRTY=$$($(VIBE_DATA) --wait 0 run $$CWD -- 'git status --porcelain --untracked-files=no'); rc=$$?; \
	if [ $$rc -ne 0 ]; then \
		echo "sync-device: git status on the device failed (exit $$rc)."; \
		echo "  terminal.run is Dev-mode only: a Normal-mode device refuses it; update it from inside the app."; \
		exit 1; \
	fi; \
	if [ -n "$$DIRTY" ]; then \
		echo "sync-device: the device repo has local modifications (make push leaves these):"; \
		echo "$$DIRTY" | sed 's/^/  /'; \
		echo "  commit or discard them on the device (vibe-data --adb run -- git checkout -- PATH), then retry"; \
		exit 1; \
	fi; \
	BR=$$($(VIBE_DATA) --wait 0 run $$CWD -- git rev-parse --abbrev-ref HEAD) || exit 1; \
	if [ "$$BR" != main ]; then echo "sync-device: the device repo is on '$$BR', not main"; exit 1; fi; \
	OLD=$$($(VIBE_DATA) --wait 0 run $$CWD -- git rev-parse --short=9 HEAD) || exit 1; \
	if [ "$(DRY)" = 1 ]; then \
		T=$$(git rev-parse --short=9 origin/main); \
		if [ "$$OLD" = "$$T" ]; then echo "sync-device (dry run): device $$S already at origin/main ($$OLD), clean"; \
		else echo "sync-device (dry run): device $$S at $$OLD, clean, on main; would run git pull --ff-only origin main (origin/main is $$T)"; fi; \
		exit 0; \
	fi; \
	$(VIBE_DATA) --wait 0 run $$CWD --timeout 300 -- git pull --ff-only origin main || { echo "sync-device: git pull --ff-only failed on the device"; exit 1; }; \
	NEW=$$($(VIBE_DATA) --wait 0 run $$CWD -- git rev-parse --short=9 HEAD) || exit 1; \
	echo "sync-device: $$S $$OLD -> $$NEW"; \
	if [ "$$NEW" != "$$(git rev-parse --short=9 HEAD)" ]; then echo "  (this checkout is at $$(git rev-parse --short=9 HEAD); origin/main is $$(git rev-parse --short=9 origin/main))"; fi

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
		hosts/android/src/main/AndroidManifest.xml > $(OUT)/AndroidManifest-loader.xml
	@grep -q 'vibe_loader' $(OUT)/AndroidManifest-loader.xml

loader-apk: ndk dex loader-manifest
	@rm -rf $(OUT)/loader $(OUT)/loader_contents
	@mkdir -p $(OUT)/loader
	$(AAPT2) compile --dir hosts/android/res -o $(OUT)/res.zip
	$(AAPT2) link \
		-o $(OUT)/loader/base.apk \
		--manifest $(OUT)/AndroidManifest-loader.xml \
		$(OUT)/res.zip \
		-I $(PLATFORM) \
		--min-sdk-version 27 \
		--target-sdk-version 28 \
		--version-code $(VERSION_CODE) \
		--version-name $(VERSION_NAME) \
		-v
	cd $(OUT) && mkdir -p loader_contents/lib/arm64-v8a
	cp $(OUT)/libs/arm64-v8a/libvibe_loader.so $(OUT)/loader_contents/lib/arm64-v8a/
	cp $(OUT)/classes.dex $(OUT)/loader_contents/
	$(call package_payload,$(OUT)/loader_contents/assets)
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
	@$(PICK) set -x; $$A install -r $(OUT)/$(LOADER_APK)
	@echo "\n✓ Installed loader APK"

# Build libvibe.so and make the device run it: stop the app, push it to the
# staging path, touch it (adb push keeps the Mac's mtime and the loader copies
# only a NEWER staged file), start the app, then wait for the loader's
# "Copy succeeded" (logcat cleared first; up to 30 s) and for the control
# socket to answer (vibe-data wait). Stopping before the push keeps the
# running loader's staging watcher from racing the restart. Fails loudly when
# the loader never copies: a plain (release) APK ignores the staged .so.
loader-push-so: ndk
	@$(PICK) \
	echo "device $$S: stop, push $(STAGED_SO), start"; \
	$$A shell mkdir -p $(dir $(STAGED_SO)) || exit 1; \
	$$A shell am force-stop com.vibe.os; \
	$$A logcat -c 2>/dev/null || true; \
	$$A push $(OUT)/libs/arm64-v8a/libvibe.so $(STAGED_SO) || exit 1; \
	$$A shell touch $(STAGED_SO) || exit 1; \
	$$A shell am start -n $(APP_ACTIVITY) >/dev/null || exit 1; \
	i=0; ok=; \
	while [ $$i -lt 120 ]; do \
		L=$$($$A logcat -d -s VibeLoader:I 2>/dev/null); \
		case "$$L" in \
		*"Copy succeeded"*) ok=1; break ;; \
		*"Copy failed"*) echo "loader-push-so: the loader could not copy $(STAGED_SO) (see adb logcat -s VibeLoader)"; exit 1 ;; \
		*"Normal mode: ignoring"*) echo "loader-push-so: the device is in Normal mode, which never loads a staged .so (docs/security-modes.md)"; exit 1 ;; \
		esac; \
		i=$$((i+1)); sleep 0.25; \
	done; \
	if [ -z "$$ok" ]; then \
		echo "loader-push-so: no 'VibeLoader: Copy succeeded' in logcat after 30 s."; \
		echo "  Is the LOADER APK installed? A release/plain APK ships libvibe.so and ignores the staged file:"; \
		echo "    $$A shell 'ls \$$(dirname \$$(pm path com.vibe.os | cut -d: -f2))/lib/arm64/'   # want libvibe_loader.so"; \
		echo "  Install it with: make loader-install (VERSION_CODE=<above the installed one> over a release build)"; \
		exit 1; \
	fi; \
	echo "loader copied the new .so; waiting for the control socket"; \
	$(VIBE_DATA) --quiet wait --timeout 30 || exit 1
	@echo "\n✓ Running the new libvibe_real.so"

# Full loader workflow: install loader APK, push .so (starts the app), push widgets
loader-run: loader-install loader-push-so push
	@$(PICK) set -x; $$A shell am start -n $(APP_ACTIVITY)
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
	$(NDK_BUILD) -C hosts/android/jni \
		NDK_PROJECT_PATH=hosts/android \
		NDK_OUT=$(CURDIR)/$(NDK_OBJ) \
		NDK_LIBS_OUT=$(CURDIR)/$(OUT)/libs \
		APP_BUILD_SCRIPT=hosts/android/jni/Android.mk \
		NDK_APPLICATION_MK=hosts/android/jni/Application.mk \
		clean 2>/dev/null || true
