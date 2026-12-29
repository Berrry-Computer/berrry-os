// Registration of the developer commands (CommandDevTools.h) with ios_system,
// and the checksum commands themselves (CommonCrypto).
//
//   sha256sum [-c] [-b] [--quiet] [--status] [FILE...]   also sha1/224/384/512sum, md5sum
//   shasum [-a 1|224|256|384|512] [-c] [FILE...]
#import <Foundation/Foundation.h>
#include <CommonCrypto/CommonDigest.h>
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <unistd.h>
#import "CommandDevTools.h"
#ifndef BERRRY_DEVTOOLS_HARNESS
#import <ios_system/ios_system.h>
#import "CommandJob.h"
#include "../../tools/ios/vfs/berrry_vfs_redirect.h"
#endif

#pragma mark checksums

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations" // CC_MD5: md5sum is for checking, not security

typedef struct {
    int bits; // 128 (md5), 160, 224, 256, 384, 512
    union { CC_MD5_CTX md5; CC_SHA1_CTX sha1; CC_SHA256_CTX sha256; CC_SHA512_CTX sha512; } c;
} Digest;

static size_t digestLength(int bits) { return (size_t)bits / 8; }
static int validBits(int bits) {
    return bits == 128 || bits == 160 || bits == 224 || bits == 256 || bits == 384 || bits == 512;
}
static void digestInit(Digest *d, int bits) {
    d->bits = bits;
    switch (bits) {
    case 128: CC_MD5_Init(&d->c.md5); break;
    case 160: CC_SHA1_Init(&d->c.sha1); break;
    case 224: CC_SHA224_Init(&d->c.sha256); break;
    case 256: CC_SHA256_Init(&d->c.sha256); break;
    case 384: CC_SHA384_Init(&d->c.sha512); break;
    default: CC_SHA512_Init(&d->c.sha512); break;
    }
}
static void digestUpdate(Digest *d, const void *bytes, size_t length) {
    switch (d->bits) {
    case 128: CC_MD5_Update(&d->c.md5, bytes, (CC_LONG)length); break;
    case 160: CC_SHA1_Update(&d->c.sha1, bytes, (CC_LONG)length); break;
    case 224: CC_SHA224_Update(&d->c.sha256, bytes, (CC_LONG)length); break;
    case 256: CC_SHA256_Update(&d->c.sha256, bytes, (CC_LONG)length); break;
    case 384: CC_SHA384_Update(&d->c.sha512, bytes, (CC_LONG)length); break;
    default: CC_SHA512_Update(&d->c.sha512, bytes, (CC_LONG)length); break;
    }
}
static void digestFinal(Digest *d, unsigned char *out) {
    switch (d->bits) {
    case 128: CC_MD5_Final(out, &d->c.md5); break;
    case 160: CC_SHA1_Final(out, &d->c.sha1); break;
    case 224: CC_SHA224_Final(out, &d->c.sha256); break;
    case 256: CC_SHA256_Final(out, &d->c.sha256); break;
    case 384: CC_SHA384_Final(out, &d->c.sha512); break;
    default: CC_SHA512_Final(out, &d->c.sha512); break;
    }
}
#pragma clang diagnostic pop

// Hex digest of a file ("-" = stdin) into hex (2*64+1). 0 ok, else errno.
static int hashFile(const char *name, int bits, char *hex, BerrryToolIO *io) {
    int fd = strcmp(name, "-") ? open(name, O_RDONLY | O_CLOEXEC) : fileno(io->in);
    if (fd < 0) return errno;
    Digest d; digestInit(&d, bits);
    static __thread unsigned char buffer[65536];
    int error = 0;
    for (;;) {
        if (berrry_tool_cancelled(io)) { error = ECANCELED; break; }
        ssize_t n = read(fd, buffer, sizeof buffer);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) { error = errno; break; }
        if (n == 0) break;
        digestUpdate(&d, buffer, (size_t)n);
    }
    if (strcmp(name, "-")) close(fd);
    if (error) return error;
    unsigned char out[64];
    digestFinal(&d, out);
    for (size_t i = 0; i < digestLength(bits); i++) snprintf(hex + 2 * i, 3, "%02x", out[i]);
    return 0;
}

static int bitsForName(const char *name) {
    const char *base = strrchr(name, '/'); base = base ? base + 1 : name;
    if (!strcmp(base, "md5sum")) return 128;
    if (!strcmp(base, "sha1sum") || !strcmp(base, "shasum")) return 160;
    if (!strcmp(base, "sha224sum")) return 224;
    if (!strcmp(base, "sha256sum")) return 256;
    if (!strcmp(base, "sha384sum")) return 384;
    if (!strcmp(base, "sha512sum")) return 512;
    return 256;
}

static void sumUsage(FILE *f, const char *name, int shasum) {
    fprintf(f,
        "usage: %s %s[-c] [-b] [--quiet] [--status] [--strict] [FILE...]\n"
        "Print or check %s checksums. With no FILE, or FILE -, read stdin.\n"
        "%s"
        "  -b, --binary  mark the name with '*' (no other effect)\n"
        "  -t, --text    mark the name with ' ' (default)\n"
        "  -c, --check   read checksum lines (`HASH  NAME` or BSD `ALG (NAME) = HASH`)\n"
        "                and verify them; exit 1 if any fails\n"
        "      --quiet   with -c, do not print OK lines\n"
        "      --status  with -c, print nothing; the exit status tells\n"
        "      --strict  with -c, fail on badly formatted lines\n"
        "  -h, --help    this help\n",
        name, shasum ? "[-a 1|224|256|384|512] " : "", shasum ? "SHA" : name,
        shasum ? "  -a, --algorithm N  SHA-N (default 1; in -c mode guessed from each hash's length)\n" : "");
}

static int hexOnly(const char *s, size_t n) {
    for (size_t i = 0; i < n; i++) {
        char c = s[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return 0;
    }
    return 1;
}

// One checksum line -> hash and name (in place). 1 if it parses.
static int parseCheckLine(char *line, char **hash, char **name) {
    size_t n = strlen(line);
    while (n && (line[n - 1] == '\n' || line[n - 1] == '\r')) line[--n] = 0;
    // BSD: SHA256 (name) = hash
    char *open = strstr(line, " (");
    char *eq = strstr(line, ") = ");
    if (open && eq && eq > open && !hexOnly(line, (size_t)(open - line))) {
        *eq = 0; *name = open + 2; *hash = eq + 4;
        return hexOnly(*hash, strlen(*hash)) && strlen(*hash) > 0;
    }
    char *space = strchr(line, ' ');
    if (!space || space == line) return 0;
    *space = 0;
    char *rest = space + 1;
    if (*rest == ' ' || *rest == '*') rest++;
    *hash = line; *name = rest;
    return hexOnly(*hash, strlen(*hash)) && **name;
}

int berrry_tool_sum(int argc, char **argv, BerrryToolIO *io) {
    const char *name = argv[0];
    const char *base = strrchr(name, '/'); base = base ? base + 1 : name;
    int shasum = !strcmp(base, "shasum");
    int bits = bitsForName(base), explicitBits = 0;
    int check = 0, binary = 0, quiet = 0, status = 0, strict = 0, files = 0, i;
    char **list = calloc((size_t)argc + 1, sizeof *list);
    if (!list) return 2;
    int endOptions = 0;
    for (i = 1; i < argc; i++) {
        char *a = argv[i];
        if (endOptions || a[0] != '-' || !a[1]) { list[files++] = a; continue; }
        if (!strcmp(a, "--")) { endOptions = 1; continue; }
        if (!strcmp(a, "-h") || !strcmp(a, "--help")) { sumUsage(io->out, base, shasum); free(list); return 0; }
        if (!strcmp(a, "-c") || !strcmp(a, "--check")) check = 1;
        else if (!strcmp(a, "-b") || !strcmp(a, "--binary")) binary = 1;
        else if (!strcmp(a, "-t") || !strcmp(a, "--text")) binary = 0;
        else if (!strcmp(a, "--quiet") || !strcmp(a, "-q")) quiet = 1;
        else if (!strcmp(a, "--status") || !strcmp(a, "-s")) status = 1;
        else if (!strcmp(a, "--strict") || !strcmp(a, "-w") || !strcmp(a, "--warn")) strict = 1;
        else if (shasum && (!strcmp(a, "-a") || !strcmp(a, "--algorithm")) && i + 1 < argc) {
            int n = atoi(argv[++i]);
            bits = n == 1 ? 160 : n; explicitBits = 1;
            if (!validBits(bits) || bits == 128) { fprintf(io->err, "shasum: unsupported algorithm %s\n", argv[i]); free(list); return 2; }
        } else if (shasum && !strncmp(a, "-a", 2) && a[2]) {
            int n = atoi(a + 2);
            bits = n == 1 ? 160 : n; explicitBits = 1;
            if (!validBits(bits) || bits == 128) { fprintf(io->err, "shasum: unsupported algorithm %s\n", a + 2); free(list); return 2; }
        } else {
            fprintf(io->err, "%s: unknown option %s\n", base, a);
            sumUsage(io->err, base, shasum); free(list); return 2;
        }
    }
    if (!files) list[files++] = "-";
    char hex[129];
    int result = 0;
    if (!check) {
        for (i = 0; i < files; i++) {
            int error = hashFile(list[i], bits, hex, io);
            if (error == ECANCELED) { free(list); return 130; }
            if (error) { fprintf(io->err, "%s: %s: %s\n", base, list[i], strerror(error)); result = 1; continue; }
            fprintf(io->out, "%s %c%s\n", hex, binary ? '*' : ' ', list[i]);
        }
        fflush(io->out);
        free(list);
        return result;
    }
    long failed = 0, unreadable = 0, malformed = 0, checked = 0;
    for (i = 0; i < files; i++) {
        FILE *f = strcmp(list[i], "-") ? fopen(list[i], "r") : io->in;
        if (!f) { fprintf(io->err, "%s: %s: %s\n", base, list[i], strerror(errno)); result = 1; continue; }
        char *line = NULL; size_t cap = 0;
        while (getline(&line, &cap, f) > 0) {
            if (berrry_tool_cancelled(io)) { free(line); if (f != io->in) fclose(f); free(list); return 130; }
            char *hash, *file;
            if (line[0] == '#' || line[0] == '\n') continue;
            if (!parseCheckLine(line, &hash, &file)) { malformed++; continue; }
            int lineBits = (int)strlen(hash) * 4;
            if (shasum && !explicitBits) {
                if (!validBits(lineBits) || lineBits == 128) { malformed++; continue; }
            } else if (lineBits != bits) { malformed++; continue; }
            int error = hashFile(file, lineBits, hex, io);
            checked++;
            if (error == ECANCELED) { free(line); if (f != io->in) fclose(f); free(list); return 130; }
            if (error) {
                unreadable++;
                if (!status) fprintf(io->out, "%s: FAILED open or read\n", file);
                continue;
            }
            if (strcasecmp(hex, hash)) {
                failed++;
                if (!status) fprintf(io->out, "%s: FAILED\n", file);
            } else if (!status && !quiet) fprintf(io->out, "%s: OK\n", file);
        }
        free(line);
        if (f != io->in) fclose(f);
    }
    fflush(io->out);
    if (!status) {
        if (malformed) fprintf(io->err, "%s: WARNING: %ld line%s improperly formatted\n", base, malformed, malformed == 1 ? " is" : "s are");
        if (unreadable) fprintf(io->err, "%s: WARNING: %ld listed file%s could not be read\n", base, unreadable, unreadable == 1 ? "" : "s");
        if (failed) fprintf(io->err, "%s: WARNING: %ld computed checksum%s did NOT match\n", base, failed, failed == 1 ? "" : "s");
        if (!checked && !malformed) fprintf(io->err, "%s: no checksum lines found\n", base);
    }
    free(list);
    if (failed || unreadable || (strict && malformed) || !checked) return 1;
    return result;
}

#pragma mark registration

#ifndef BERRRY_DEVTOOLS_HARNESS
extern void replaceCommand(NSString *commandName, NSString *functionName, bool allOccurences);

static int jobCancelled(void *context) { (void)context; return BerrryCommandIsCancelled() ? 1 : 0; }

static int runTool(int (*tool)(int, char **, BerrryToolIO *), int argc, char **argv) {
    @autoreleasepool {
        BerrryToolIO io = {
            .in = thread_stdin ?: stdin, .out = thread_stdout ?: stdout, .err = thread_stderr ?: stderr,
            .cancelled = jobCancelled,
        };
        io.interactive = BerrryCurrentCommandJob() ? BerrryCommandStreamIsTerminal(0, fileno(io.in))
                                                    : ios_isatty(0);
        int status = tool(argc, argv, &io);
        fflush(io.out); fflush(io.err);
        return BerrryCommandIsCancelled() ? 130 : status;
    }
}

#define BERRRY_TOOL_ENTRY(symbol, tool) \
    __attribute__((visibility("default"), used)) int symbol(int argc, char **argv) { return runTool(tool, argc, argv); }
BERRRY_TOOL_ENTRY(berrry_sum_main, berrry_tool_sum)
BERRRY_TOOL_ENTRY(berrry_patch_main, berrry_tool_patch)
BERRRY_TOOL_ENTRY(berrry_unzip_main, berrry_tool_unzip)
BERRRY_TOOL_ENTRY(berrry_zip_main, berrry_tool_zip)
BERRRY_TOOL_ENTRY(berrry_sqlite3_main, berrry_tool_sqlite3)
BERRRY_TOOL_ENTRY(berrry_nc_main, berrry_tool_nc)
BERRRY_TOOL_ENTRY(berrry_ping_main, berrry_tool_ping)
BERRRY_TOOL_ENTRY(berrry_dig_main, berrry_tool_dig)

void BerrryRegisterDevToolCommands(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        for (NSString *name in @[@"sha1sum", @"sha224sum", @"sha256sum", @"sha384sum", @"sha512sum", @"md5sum", @"shasum"])
            replaceCommand(name, @"berrry_sum_main", false);
        replaceCommand(@"patch", @"berrry_patch_main", false);
        replaceCommand(@"unzip", @"berrry_unzip_main", false);
        replaceCommand(@"zip", @"berrry_zip_main", false);
        replaceCommand(@"sqlite3", @"berrry_sqlite3_main", false);
        replaceCommand(@"nc", @"berrry_nc_main", false);
        replaceCommand(@"ping", @"berrry_ping_main", false);
        for (NSString *name in @[@"dig", @"nslookup", @"host"])
            replaceCommand(name, @"berrry_dig_main", false);
    });
}
#endif
