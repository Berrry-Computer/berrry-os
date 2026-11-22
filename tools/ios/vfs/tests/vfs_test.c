// Host test for the virtual path core: sh tools/ios/vfs/tests/run.sh
#include "../berrry_vfs.h"
#include <limits.h>
#include <stdio.h>
#include <string.h>

static int failures;
#define C "/var/mobile/Containers/Data/Application/241C3311-55C6-44CC-B20B-445AFC489B68"
#define OLD "/private/var/mobile/Containers/Data/Application/B43A200D-03B1-4931-9A6F-59A5D2D6E084"
#define B "/var/containers/Bundle/Application/0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0/Berrry.app"
#define OLDB "/private/var/containers/Bundle/Application/11111111-2222-3333-4444-555555555555/Berrry.app"

static void check(const char *what, const char *in, const char *got, const char *want) {
    if (got == want || (got && want && !strcmp(got, want))) return;
    printf("FAIL %s(%s): got %s want %s\n", what, in, got ? got : "(null)", want ? want : "(null)");
    failures++;
}
static void real(const char *in, const char *want) {
    char buf[PATH_MAX];
    check("to_real", in, berrry_vfs_to_real(in, buf, sizeof buf), want);
}
static void virt(const char *in, const char *want) {
    char buf[PATH_MAX];
    check("to_virtual", in, berrry_vfs_to_virtual(in, buf, sizeof buf), want);
}

int main(void) {
    real("/Documents/berry-os", "/Documents/berry-os"); // inactive: untouched
    berrry_vfs_init("/private" C "/", B);

    real("/Documents/berry-os/x.js", C "/Documents/berry-os/x.js");
    real("/Documents", C "/Documents");
    real("/home/berrry", C "/Library/Application Support/home");
    real("/home/berrry/.codex/state_5.sqlite", C "/Library/Application Support/home/.codex/state_5.sqlite");
    real("/tmp/x", C "/tmp/x");
    real("/Library/Caches", C "/Library/Caches");
    real("/opt/berrry/app/wasi-bin/a.wasm", B "/wasi-bin/a.wasm");
    real("/home/berrry/../berrry/a", C "/Library/Application Support/home/a");
    real("//Documents/./berry-os//a/", C "/Documents/berry-os/a");
    real("/Documents/../usr/lib", "/usr/lib");
    // Passthrough.
    real("/dev/null", "/dev/null");
    real("/usr/share/x", "/usr/share/x");
    real("/home/other", "/home/other");
    real("/Documentsx", "/Documentsx");
    real("relative/x", "relative/x");
    real(C "/Documents/a", C "/Documents/a");
    real("/private" C "/Documents/a", "/private" C "/Documents/a");
    // A stale container or bundle moves to the current one.
    real(OLD "/Library/Application Support/home/.codex/r.jsonl", C "/Library/Application Support/home/.codex/r.jsonl");
    real(OLDB "/claude-host/x.js", B "/claude-host/x.js");
    real("/private/var/containers/Bundle/Application/11111111-2222-3333-4444-555555555555/Other.app/x",
         "/private/var/containers/Bundle/Application/11111111-2222-3333-4444-555555555555/Other.app/x");
    real("/var/mobile/Containers/Data/Application/not-a-uuid/x", "/var/mobile/Containers/Data/Application/not-a-uuid/x");

    virt("/private" C "/Documents/berry-os", "/Documents/berry-os");
    virt(C "/Documents/berry-os/a", "/Documents/berry-os/a");
    virt(C "/Library/Application Support/home", "/home/berrry");
    virt(C "/Library/Application Support/home/.claude", "/home/berrry/.claude");
    virt(C "/Library/Application Support/homework", "/Library/Application Support/homework");
    virt(C "/tmp/", "/tmp/");
    virt(C, "/");
    virt(OLD "/Documents/x", "/Documents/x");
    virt(B "/claude-host", "/opt/berrry/app/claude-host");
    virt(OLDB, "/opt/berrry/app");
    virt("/dev/null", "/dev/null");
    virt("x/y", "x/y");

    // Round trip for every virtual root.
    const char *roots[] = {"/Documents/berry-os/a b", "/home/berrry/.ssh/id", "/tmp/z", "/opt/berrry/app/x", "/Library/Caches/q"};
    for (size_t i = 0; i < sizeof roots / sizeof *roots; i++) {
        char r[PATH_MAX], v[PATH_MAX];
        virt(berrry_vfs_to_real(roots[i], r, sizeof r), roots[i]);
        (void)v;
    }

    char tiny[8];
    check("to_real", "tiny", berrry_vfs_to_real("/Documents/x", tiny, sizeof tiny), NULL);

    // A simulator container: no /var/mobile prefix, still a UUID.
    berrry_vfs_init("/Users/me/Library/Developer/CoreSimulator/Devices/D/data/Containers/Data/Application/AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", NULL);
    real("/home/berrry", "/Users/me/Library/Developer/CoreSimulator/Devices/D/data/Containers/Data/Application/AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE/Library/Application Support/home");
    real("/opt/berrry/app/x", "/opt/berrry/app/x");

    printf(failures ? "%d failures\n" : "vfs ok\n", failures);
    return failures != 0;
}
