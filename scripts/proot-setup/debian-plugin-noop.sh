# Replacement for $PREFIX/etc/proot-distro/debian.sh that skips the locale
# dpkg-reconfigure step (which fails inside our proot setup and triggers
# proot-distro's EXIT trap to delete the rootfs).
DISTRO_NAME="Debian (trixie)"
DISTRO_COMMENT="Stable release."
TARBALL_URL['aarch64']="https://easycli.sh/proot-distro/debian-trixie-aarch64-pd-v4.37.0.tar.xz"
TARBALL_SHA256['aarch64']="9bd3b19ff7cd300c7c7bf33124b726eb199f4bab9a3b1472f34749c6d12c9195"
distro_setup() { return 0; }
