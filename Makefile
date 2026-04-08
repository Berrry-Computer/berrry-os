SDK      := $(HOME)/Library/Android/sdk
NDK      := $(SDK)/ndk/28.0.13004108
BUILD_TOOLS := $(SDK)/build-tools/35.0.1
PLATFORM := $(SDK)/platforms/android-34/android.jar

NDK_BUILD := $(NDK)/ndk-build
AAPT2     := $(BUILD_TOOLS)/aapt2
ZIPALIGN  := $(BUILD_TOOLS)/zipalign
APKSIGNER := $(BUILD_TOOLS)/apksigner

D8        := $(BUILD_TOOLS)/d8
JAVAC     := javac

OUT       := build
APK_NAME  := vibe-os.apk
KEYSTORE  := $(OUT)/debug.keystore

LOADER_APK := vibe-os-loader.apk

.PHONY: all ndk apk install push clean loader-apk loader-install loader-push-so loader-run loader-template

all: apk

# Step 1: Build native .so files
ndk:
	$(NDK_BUILD) \
		NDK_PROJECT_PATH=$(CURDIR)/app \
		NDK_OUT=$(CURDIR)/$(OUT)/obj \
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
	# Compile resources (minimal - just manifest)
	$(AAPT2) link \
		-o $(OUT)/apk/base.apk \
		--manifest app/src/main/AndroidManifest.xml \
		-I $(PLATFORM) \
		--min-sdk-version 28 \
		--target-sdk-version 28 \
		--version-code 1 \
		--version-name 1.0 \
		-v
	# Add native libs to APK
	rm -rf $(OUT)/apk_contents
	cd $(OUT) && mkdir -p apk_contents/lib/arm64-v8a
	cp $(OUT)/libs/arm64-v8a/libvibe.so $(OUT)/apk_contents/lib/arm64-v8a/
	cp $(OUT)/libs/arm64-v8a/libvibe_subprocess.so $(OUT)/apk_contents/lib/arm64-v8a/ 2>/dev/null || true
	cp $(OUT)/libs/arm64-v8a/libvibe_egltrace.so $(OUT)/apk_contents/lib/arm64-v8a/ 2>/dev/null || true
	cp third_party/jsc/lib/arm64-v8a/libjsc.so $(OUT)/apk_contents/lib/arm64-v8a/
	cp $(NDK)/toolchains/llvm/prebuilt/darwin-x86_64/sysroot/usr/lib/aarch64-linux-android/libc++_shared.so $(OUT)/apk_contents/lib/arm64-v8a/
	cp $(OUT)/bootstrap/flat/lib/libicudata.so $(OUT)/apk_contents/lib/arm64-v8a/ 2>/dev/null || true
	cp $(OUT)/bootstrap/flat/lib/libicui18n.so $(OUT)/apk_contents/lib/arm64-v8a/ 2>/dev/null || true
	cp $(OUT)/bootstrap/flat/lib/libicuuc.so $(OUT)/apk_contents/lib/arm64-v8a/ 2>/dev/null || true
	@if [ -d third_party/wpe/lib/arm64-v8a ]; then \
		cp third_party/wpe/lib/arm64-v8a/*.so $(OUT)/apk_contents/lib/arm64-v8a/ 2>/dev/null || true; \
		if [ -f $(OUT)/libs/arm64-v8a/libWPEWebKit-2.0.so ]; then \
			cp $(OUT)/libs/arm64-v8a/libWPEWebKit-2.0.so $(OUT)/apk_contents/lib/arm64-v8a/; \
		fi; \
		if [ -f $(OUT)/libs/arm64-v8a/libWPEWebProcess.so ]; then \
			cp $(OUT)/libs/arm64-v8a/libWPEWebProcess.so $(OUT)/apk_contents/lib/arm64-v8a/; \
		fi; \
		if [ -f $(OUT)/libs/arm64-v8a/libWPENetworkProcess.so ]; then \
			cp $(OUT)/libs/arm64-v8a/libWPENetworkProcess.so $(OUT)/apk_contents/lib/arm64-v8a/; \
		fi; \
		echo "  WPE libs bundled in APK"; \
	fi
	cp $(OUT)/apk_contents/lib/arm64-v8a/libexpat.so $(OUT)/apk_contents/lib/arm64-v8a/libexpat.so.1 2>/dev/null || true
	cp $(OUT)/apk_contents/lib/arm64-v8a/libicudata.so $(OUT)/apk_contents/lib/arm64-v8a/libicudata.so.70 2>/dev/null || true
	cp $(OUT)/apk_contents/lib/arm64-v8a/libicui18n.so $(OUT)/apk_contents/lib/arm64-v8a/libicui18n.so.70 2>/dev/null || true
	cp $(OUT)/apk_contents/lib/arm64-v8a/libicuuc.so $(OUT)/apk_contents/lib/arm64-v8a/libicuuc.so.70 2>/dev/null || true
	cp $(OUT)/classes.dex $(OUT)/apk_contents/
	cd $(OUT)/apk_contents && zip -r ../apk/base.apk lib/ classes.dex
	# Align
	$(ZIPALIGN) -f 4 $(OUT)/apk/base.apk $(OUT)/apk/aligned.apk
	# Create debug keystore if needed
	@if [ ! -f $(KEYSTORE) ]; then \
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
		--ks $(KEYSTORE) \
		--ks-pass pass:android \
		--ks-key-alias androiddebugkey \
		--key-pass pass:android \
		--out $(OUT)/$(APK_NAME) \
		$(OUT)/apk/aligned.apk
	@echo "\n✓ Built $(OUT)/$(APK_NAME)"

# Step 3: Install on device
install: apk
	adb install -r $(OUT)/$(APK_NAME)
	@echo "\n✓ Installed"

# Push widget JS files to device
push:
	adb shell mkdir -p /sdcard/berry-os/vibe/apps /sdcard/berry-os/vibe/state /sdcard/berry-os/vibe/data /sdcard/berry-os/vibe/fonts
	@for f in vibe/apps/*.js; do adb push "$$f" "/sdcard/berry-os/vibe/apps/$$(basename $$f)"; done
	@for f in vibe/fonts/*; do [ -f "$$f" ] && adb push "$$f" "/sdcard/berry-os/vibe/fonts/$$(basename $$f)" || true; done
	@for f in vibe/*.css; do [ -f "$$f" ] && adb push "$$f" "/sdcard/berry-os/vibe/$$(basename $$f)" || true; done
	@echo "\n✓ Widgets pushed"

# Install + push + launch
run: install push
	adb shell am start -n com.vibe.os/android.app.NativeActivity
	@echo "\n✓ Launched"

# --- Loader APK (for on-device hot .so reload) ---
# Builds a minimal APK with libvibe_loader.so + libjsc.so + libc++_shared.so.
# The loader dlopen()s libvibe_real.so from the app's data dir at startup.

loader-apk: ndk
	@mkdir -p $(OUT)/loader
	$(AAPT2) link \
		-o $(OUT)/loader/base.apk \
		--manifest app/src/main/AndroidManifest-loader.xml \
		-I $(PLATFORM) \
		--min-sdk-version 28 \
		--target-sdk-version 28 \
		--version-code 1 \
		--version-name 1.0 \
		-v
	cd $(OUT) && mkdir -p loader_contents/lib/arm64-v8a
	cp $(OUT)/libs/arm64-v8a/libvibe_loader.so $(OUT)/loader_contents/lib/arm64-v8a/
	cp third_party/jsc/lib/arm64-v8a/libjsc.so $(OUT)/loader_contents/lib/arm64-v8a/
	cp $(NDK)/toolchains/llvm/prebuilt/darwin-x86_64/sysroot/usr/lib/aarch64-linux-android/libc++_shared.so $(OUT)/loader_contents/lib/arm64-v8a/
	@if [ -d third_party/wpe/lib/arm64-v8a ]; then \
		cp third_party/wpe/lib/arm64-v8a/*.so* $(OUT)/loader_contents/lib/arm64-v8a/ 2>/dev/null || true; \
		echo "  WPE libs bundled in APK"; \
	fi
	cd $(OUT)/loader_contents && zip -r ../loader/base.apk lib/
	$(ZIPALIGN) -f 4 $(OUT)/loader/base.apk $(OUT)/loader/aligned.apk
	@if [ ! -f $(KEYSTORE) ]; then \
		keytool -genkey -v \
			-keystore $(KEYSTORE) \
			-storepass android \
			-alias androiddebugkey \
			-keypass android \
			-keyalg RSA -keysize 2048 -validity 10000 \
			-dname "CN=Debug,O=Debug,C=US"; \
	fi
	$(APKSIGNER) sign \
		--ks $(KEYSTORE) \
		--ks-pass pass:android \
		--ks-key-alias androiddebugkey \
		--key-pass pass:android \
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
	adb shell am start -n com.vibe.os/android.app.NativeActivity
	@echo "\n✓ Launched (loader mode)"

# --- Template APK (for on-device APK builds) ---
# Builds a loader APK without libvibe_real.so — just the loader + JSC + libc++.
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
		NDK_OUT=$(CURDIR)/$(OUT)/obj \
		NDK_LIBS_OUT=$(CURDIR)/$(OUT)/libs \
		APP_BUILD_SCRIPT=app/jni/Android.mk \
		NDK_APPLICATION_MK=app/jni/Application.mk \
		clean 2>/dev/null || true
