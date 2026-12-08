#import <Foundation/Foundation.h>

// `linux` and `agy`: an AArch64 Linux guest (ios-linuxkit, GPL) inside the
// app. Only the GPL build flavor has it (BERRRY_LINUXKIT=1 embeds
// LinuxkitEmbedded.framework, tools/ios/build-linuxkit-framework.sh); this
// file is MIT and only dlopens that framework, so the default build has no
// linuxkit code and registers neither command.
//
//   linux                 a login shell in the guest
//   linux CMD [ARGS...]   CMD on the guest PATH
//   agy [ARGS...]         Google's Antigravity CLI (/usr/local/bin/agy)
//
// The guest root is a fakefs in Documents/linux/alpine (data/ + meta.db,
// tools/ios/prepare-linuxkit-rootfs.sh). docs/ios-berrry-os.md, "Linux guest
// (GPL flavor)".

#ifdef __cplusplus
extern "C" {
#endif
int berrry_linux_main(int argc, char **argv);
#ifdef __cplusplus
}
#endif

void BerrryRegisterLinuxCommands(void);
BOOL BerrryLinuxkitAvailable(void);
// Documents/linux/alpine: the fakefs root the guest boots.
NSString *BerrryLinuxRoot(void);
