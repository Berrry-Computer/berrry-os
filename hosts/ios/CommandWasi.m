#import "CommandWasi.h"
#import "CommandJob.h"
#import "VirtualPaths.h"
#import <CommonCrypto/CommonDigest.h>
#import <ios_system/ios_system.h>
#include <dlfcn.h>
#include <errno.h>
#include <string.h>
#include <sys/stat.h>

extern void replaceCommand(NSString *commandName, NSString *functionName, bool allOccurences);

static const unsigned long long maxDownload = 256ull * 1024 * 1024;

NSString *BerrryWasiUserDirectory(void) {
    static NSString *directory;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSString *documents = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
        directory = [documents stringByAppendingPathComponent:@"bin"];
    });
    return directory;
}

NSString *BerrryWasiBundledDirectory(void) {
    static NSString *directory;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ directory = [NSBundle.mainBundle pathForResource:@"wasi-bin" ofType:nil]; });
    return directory;
}

static BOOL validToolName(const char *name) {
    size_t length = name ? strlen(name) : 0;
    return length && length < 200 && name[0] != '.' && name[0] != '-' &&
        strspn(name, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.+-") == length;
}

static BOOL candidate(const char *directory, size_t length, const char *name, char *path, size_t size) {
    if (!length || directory[0] != '/') return NO;
    int written = snprintf(path, size, "%.*s/%s.wasm", (int)length, directory, name);
    struct stat info;
    return written > 0 && (size_t)written < size && stat(path, &info) == 0 && S_ISREG(info.st_mode);
}

__attribute__((visibility("default"), used))
int berrry_wasi_resolve(const char *name, char *path, size_t size) {
    if (!validToolName(name) || !path || !size) return 0;
    @autoreleasepool {
        const char *search = ios_getenv("PATH");
        while (search && *search) {
            const char *end = strchr(search, ':');
            size_t length = end ? (size_t)(end - search) : strlen(search);
            if (candidate(search, length, name, path, size)) return 1;
            search = end ? end + 1 : NULL;
        }
        // Job environments from agents may carry no PATH; these always apply.
        for (NSString *directory in @[BerrryWasiUserDirectory() ?: @"", BerrryWasiBundledDirectory() ?: @""]) {
            const char *text = directory.fileSystemRepresentation;
            if (candidate(text, strlen(text), name, path, size)) return 1;
        }
    }
    path[0] = 0;
    return 0;
}

static BOOL registeredCommand(NSString *name) {
    return [commandsAsArray() containsObject:name];
}

// `which name...`: a native command prints its name (like `command -v` for a
// builtin), a WASI tool prints its .wasm path. Status 1 if any is missing.
__attribute__((visibility("default"), used))
int berrry_which_main(int argc, char **argv) {
    @autoreleasepool {
        int status = 0, first = 1;
        if (argc > 1 && !strcmp(argv[1], "-s")) first = 2; // silent: status only
        if (argc <= first) { fprintf(thread_stderr, "usage: which [-s] name...\n"); return 2; }
        NSSet *agents = [NSSet setWithArray:@[@"fx", @"codex", @"claude"]]; // terminal-level commands
        for (int i = first; i < argc; i++) {
            NSString *name = @(argv[i]);
            char path[MAXPATHLEN];
            NSString *found = nil;
            if (name && (registeredCommand(name) || [agents containsObject:name])) found = name;
            else if (berrry_wasi_resolve(argv[i], path, sizeof(path))) found = @(path);
            if (!found) { status = 1; continue; }
            if (first == 1) fprintf(thread_stdout, "%s\n", BerrryVirtualPath(found).UTF8String);
        }
        return status;
    }
}

static NSDictionary *packageManifest(void) {
    NSString *path = [BerrryWasiBundledDirectory() stringByAppendingPathComponent:@"packages.json"];
    NSData *data = path ? [NSData dataWithContentsOfFile:path] : nil;
    NSDictionary *root = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    NSDictionary *packages = [root isKindOfClass:NSDictionary.class] ? root[@"packages"] : nil;
    return [packages isKindOfClass:NSDictionary.class] ? packages : @{};
}

static NSString *hexSHA256(NSData *data) {
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
    NSMutableString *hex = [NSMutableString string];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) [hex appendFormat:@"%02x", digest[i]];
    return hex;
}

// Blocking download on the command thread; Ctrl-C cancels the transfer.
static NSData *download(NSURL *url, NSString **failure) {
    NSURLSessionConfiguration *configuration = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    configuration.timeoutIntervalForRequest = 60;
    NSURLSession *session = [NSURLSession sessionWithConfiguration:configuration];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block NSData *result = nil;
    __block NSString *problem = nil;
    NSURLSessionDataTask *task = [session dataTaskWithURL:url completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger code = [response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)response).statusCode : 200;
        if (error) problem = error.localizedDescription;
        else if (code != 200) problem = [NSString stringWithFormat:@"HTTP %ld", (long)code];
        else if (data.length > maxDownload) problem = @"download exceeds 256 MiB";
        else result = data;
        dispatch_semaphore_signal(done);
    }];
    [task resume];
    while (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC))) {
        if (BerrryCommandIsCancelled()) { [task cancel]; dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER); problem = @"cancelled"; result = nil; break; }
    }
    [session finishTasksAndInvalidate];
    if (failure) *failure = problem;
    return result;
}

// gzip -> raw deflate payload (RFC 1952 header and trailer stripped), which
// NSData's zlib algorithm (raw DEFLATE) inflates without linking libz.
static NSData *gunzip(NSData *data) {
    const uint8_t *bytes = data.bytes;
    NSUInteger length = data.length, at = 10;
    if (length < 18 || bytes[0] != 0x1f || bytes[1] != 0x8b || bytes[2] != 8) return nil;
    uint8_t flags = bytes[3];
    if (flags & 4) { if (at + 2 > length) return nil; at += 2 + (bytes[at] | bytes[at + 1] << 8); }   // FEXTRA
    for (int bit = 8; bit <= 16; bit <<= 1) if (flags & bit) {                                        // FNAME, FCOMMENT
        while (at < length && bytes[at]) at++;
        at++;
    }
    if (flags & 2) at += 2;                                                                           // FHCRC
    if (at + 8 > length) return nil;
    NSData *deflated = [data subdataWithRange:NSMakeRange(at, length - at - 8)];
    NSData *inflated = [deflated decompressedDataUsingAlgorithm:NSDataCompressionAlgorithmZlib error:nil];
    return inflated.length <= maxDownload * 4 ? inflated : nil;
}

// The regular files of a ustar archive, by path ("./" stripped).
static NSDictionary<NSString *, NSData *> *untar(NSData *tar) {
    NSMutableDictionary *files = [NSMutableDictionary dictionary];
    const uint8_t *bytes = tar.bytes;
    NSUInteger at = 0;
    while (at + 512 <= tar.length && bytes[at]) {
        const char *header = (const char *)bytes + at;
        unsigned long long size = strtoull([[NSString alloc] initWithBytes:header + 124 length:12 encoding:NSASCIIStringEncoding].UTF8String, NULL, 8);
        NSString *path = [[NSString alloc] initWithBytes:header length:strnlen(header, 100) encoding:NSUTF8StringEncoding];
        if (!memcmp(header + 257, "ustar", 5) && header[345]) {
            NSString *prefix = [[NSString alloc] initWithBytes:header + 345 length:strnlen(header + 345, 155) encoding:NSUTF8StringEncoding];
            path = [prefix stringByAppendingPathComponent:path];
        }
        if ([path hasPrefix:@"./"]) path = [path substringFromIndex:2];
        if (size > tar.length - at - 512) return nil;
        if ((header[156] == '0' || header[156] == 0) && path) files[path] = [tar subdataWithRange:NSMakeRange(at + 512, (NSUInteger)size)];
        at += 512 + (NSUInteger)((size + 511) / 512 * 512);
    }
    return files;
}

static BOOL writeFile(NSData *data, NSString *path, NSString **failure) {
    NSError *error;
    if (![NSFileManager.defaultManager createDirectoryAtPath:path.stringByDeletingLastPathComponent withIntermediateDirectories:YES attributes:nil error:&error] ||
        ![data writeToFile:path options:NSDataWritingAtomic error:&error]) {
        *failure = [NSString stringWithFormat:@"cannot write %@: %@", path, error.localizedDescription];
        return NO;
    }
    return YES;
}

// A manifest package shipped as a .tar.gz (Wasmer registry packages):
// "archive": {"format": "tar.gz", "wasm": member, "wasm_sha256": hex,
// "files": {"<path under Documents>": member}}. The archive's own sha256 is
// checked first; the module's is checked again after extraction.
static NSData *unpackArchive(NSString *name, NSDictionary *archive, NSData *data, NSString **failure) {
    if (![archive isKindOfClass:NSDictionary.class] || ![archive[@"format"] isEqual:@"tar.gz"]) { *failure = @"unsupported archive format"; return nil; }
    NSData *tar = gunzip(data);
    NSDictionary *files = tar ? untar(tar) : nil;
    if (!files) { *failure = @"cannot unpack the archive"; return nil; }
    NSData *wasm = files[archive[@"wasm"]];
    if (!wasm) { *failure = [NSString stringWithFormat:@"%@ is not in the archive", archive[@"wasm"]]; return nil; }
    if (![hexSHA256(wasm) isEqualToString:[archive[@"wasm_sha256"] lowercaseString]]) { *failure = @"SHA256 mismatch for the extracted module"; return nil; }
    NSString *documents = BerrryWasiUserDirectory().stringByDeletingLastPathComponent;
    NSDictionary *extra = [archive[@"files"] isKindOfClass:NSDictionary.class] ? archive[@"files"] : @{};
    for (NSString *destination in extra) {
        NSData *member = files[extra[destination]];
        if (!member || destination.isAbsolutePath || [destination.pathComponents containsObject:@".."]) { *failure = [NSString stringWithFormat:@"bad archive file %@", destination]; return nil; }
        NSString *path = [documents stringByAppendingPathComponent:destination];
        if (!writeFile(member, path, failure)) return nil;
        fprintf(thread_stdout, "  %s\n", BerrryVirtualPath(path).UTF8String);
    }
    return wasm;
}

static int install(NSString *name, NSString *urlText, NSString *expected) {
    NSDictionary *package = packageManifest()[name];
    NSString *bundled = [BerrryWasiBundledDirectory() stringByAppendingPathComponent:[name stringByAppendingString:@".wasm"]];
    NSDictionary *archive = nil;
    if (!urlText) {
        if (![package isKindOfClass:NSDictionary.class]) {
            fprintf(thread_stderr, "pkg: %s is not in the package list; use: pkg install %s URL [SHA256]\n", name.UTF8String, name.UTF8String);
            return 1;
        }
        urlText = package[@"url"];
        expected = package[@"sha256"];
        archive = package[@"archive"];
        if (![urlText isKindOfClass:NSString.class]) {
            if (bundled && [NSFileManager.defaultManager fileExistsAtPath:bundled]) {
                fprintf(thread_stdout, "%s is bundled with Berrry: %s\n", name.UTF8String, BerrryVirtualPath(bundled).UTF8String);
                return 0;
            }
            fprintf(thread_stderr, "pkg: %s has no download URL and is not bundled in this build\n", name.UTF8String);
            return 1;
        }
    }
    NSURL *url = [NSURL URLWithString:urlText];
    if (!url || !([url.scheme isEqual:@"https"] || [url.scheme isEqual:@"http"] || [url.scheme isEqual:@"file"])) {
        fprintf(thread_stderr, "pkg: invalid URL %s\n", urlText.UTF8String);
        return 2;
    }
    if (expected && (expected.length != 64 || [expected.lowercaseString stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"]].length)) {
        fprintf(thread_stderr, "pkg: SHA256 must be 64 hex digits\n");
        return 2;
    }
    fprintf(thread_stdout, "Downloading %s\n", urlText.UTF8String);
    NSString *failure;
    NSData *data = download(url, &failure);
    if (!data) { fprintf(thread_stderr, "pkg: download failed: %s\n", (failure ?: @"unknown error").UTF8String); return 1; }
    NSString *actual = hexSHA256(data);
    if (expected && ![actual isEqualToString:expected.lowercaseString]) {
        fprintf(thread_stderr, "pkg: SHA256 mismatch for %s\n  expected %s\n  got      %s\n", name.UTF8String, expected.lowercaseString.UTF8String, actual.UTF8String);
        return 1;
    }
    if (archive) {
        data = unpackArchive(name, archive, data, &failure);
        if (!data) { fprintf(thread_stderr, "pkg: %s: %s\n", name.UTF8String, failure.UTF8String); return 1; }
    }
    if (data.length < 8 || memcmp(data.bytes, "\0asm", 4)) {
        fprintf(thread_stderr, "pkg: %s is not a WebAssembly module\n", urlText.UTF8String);
        return 1;
    }
    NSString *directory = BerrryWasiUserDirectory();
    NSError *error;
    if (![NSFileManager.defaultManager createDirectoryAtPath:directory withIntermediateDirectories:YES attributes:nil error:&error] ||
        ![data writeToFile:[directory stringByAppendingPathComponent:[name stringByAppendingString:@".wasm"]] options:NSDataWritingAtomic error:&error]) {
        fprintf(thread_stderr, "pkg: cannot write %s: %s\n", BerrryVirtualPath(directory).UTF8String, error.localizedDescription.UTF8String);
        return 1;
    }
    fprintf(thread_stdout, "Installed %s (%lu bytes, sha256 %s)%s\n", name.UTF8String, (unsigned long)data.length,
            actual.UTF8String, expected ? "" : " - unverified, no SHA256 given");
    if ([package[@"note"] isKindOfClass:NSString.class] && archive) {
        NSString *documents = BerrryWasiUserDirectory().stringByDeletingLastPathComponent;
        fprintf(thread_stdout, "%s\n", [package[@"note"] stringByReplacingOccurrencesOfString:@"$DOCUMENTS" withString:BerrryVirtualPath(documents)].UTF8String);
    }
    return 0;
}

static void list(void) {
    NSDictionary *packages = packageManifest();
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *user = BerrryWasiUserDirectory(), *bundled = BerrryWasiBundledDirectory();
    NSMutableSet *names = [NSMutableSet setWithArray:packages.allKeys];
    for (NSString *file in [files contentsOfDirectoryAtPath:user error:nil])
        if ([file.pathExtension isEqual:@"wasm"]) [names addObject:file.stringByDeletingPathExtension];
    for (NSString *name in [names.allObjects sortedArrayUsingSelector:@selector(compare:)]) {
        NSString *file = [name stringByAppendingString:@".wasm"];
        NSString *state = [files fileExistsAtPath:[user stringByAppendingPathComponent:file]] ? @"installed"
            : bundled && [files fileExistsAtPath:[bundled stringByAppendingPathComponent:file]] ? @"bundled" : @"available";
        NSString *description = [packages[name] isKindOfClass:NSDictionary.class] ? packages[name][@"description"] : @"user-installed";
        fprintf(thread_stdout, "%-10s %-9s %s\n", name.UTF8String, state.UTF8String, [description description].UTF8String);
    }
}

// pkg list | pkg install NAME... | pkg install NAME URL [SHA256] | pkg remove NAME...
__attribute__((visibility("default"), used))
int berrry_pkg_main(int argc, char **argv) {
    @autoreleasepool {
        NSString *verb = argc > 1 ? @(argv[1]) : @"";
        if ([verb isEqual:@"list"] && argc == 2) { list(); return 0; }
        if (([verb isEqual:@"install"] || [verb isEqual:@"remove"]) && argc > 2) {
            // `install NAME URL [SHA256]`: a second argument with "://" is a URL.
            BOOL fromURL = [verb isEqual:@"install"] && argc >= 4 && argc <= 5 && strstr(argv[3], "://");
            for (int i = 2; i < (fromURL ? 3 : argc); i++) if (!validToolName(argv[i])) {
                fprintf(thread_stderr, "pkg: invalid name %s\n", argv[i]); return 2;
            }
            if (fromURL) return install(@(argv[2]), @(argv[3]), argc == 5 ? @(argv[4]) : nil);
            if ([verb isEqual:@"install"]) {
                int status = 0;
                for (int i = 2; i < argc && !BerrryCommandIsCancelled(); i++) status |= install(@(argv[i]), nil, nil);
                return status;
            }
            int status = 0;
            for (int i = 2; i < argc; i++) {
                NSString *path = [BerrryWasiUserDirectory() stringByAppendingPathComponent:[@(argv[i]) stringByAppendingString:@".wasm"]];
                NSDictionary *archive = packageManifest()[@(argv[i])][@"archive"];
                if ([archive isKindOfClass:NSDictionary.class] && [archive[@"files"] isKindOfClass:NSDictionary.class] &&
                    [NSFileManager.defaultManager fileExistsAtPath:path])
                    for (NSString *extra in archive[@"files"])
                        if (!extra.isAbsolutePath && ![extra.pathComponents containsObject:@".."])
                            [NSFileManager.defaultManager removeItemAtPath:[BerrryWasiUserDirectory().stringByDeletingLastPathComponent stringByAppendingPathComponent:extra] error:nil];
                if ([NSFileManager.defaultManager removeItemAtPath:path error:nil]) fprintf(thread_stdout, "Removed %s\n", argv[i]);
                else { fprintf(thread_stderr, "pkg: %s is not installed in %s\n", argv[i], BerrryVirtualPath(BerrryWasiUserDirectory()).UTF8String); status = 1; }
            }
            return status;
        }
        fprintf(thread_stderr,
            "usage: pkg list\n"
            "       pkg install NAME...            from the bundled package list\n"
            "       pkg install NAME URL [SHA256]  any wasm32-wasip1 module\n"
            "       pkg remove NAME...\n"
            "Tools install to %s and run as ordinary commands.\n", BerrryWasiUserDirectory().UTF8String);
        return 2;
    }
}

// Native curl (curl_ios.framework, tools/ios/build-curl-native-framework.sh;
// the default build embeds it with openssl and libssh2): 7-14x faster than
// the WASIX curl on HTTPS. Loaded on first use, registered as `curl-native`.
static BOOL nativeCurlLoaded(void) {
    static BOOL loaded;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSString *path = [NSBundle.mainBundle.privateFrameworksPath
                          stringByAppendingPathComponent:@"curl_ios.framework/curl_ios"];
        if (!path || ![NSFileManager.defaultManager fileExistsAtPath:path]) return;
        // RTLD_GLOBAL: ios_system looks the command function up by name.
        if (!dlopen(path.fileSystemRepresentation, RTLD_NOW | RTLD_GLOBAL)) {
            NSLog(@"berrry: curl_ios.framework: %s", dlerror());
            return;
        }
        replaceCommand(@"curl-native", @"curl_main", false);
        loaded = YES;
    });
    return loaded;
}

// Does the command line choose its own trust (or none)?
static BOOL curlChoosesTrust(int argc, char **argv) {
    for (int i = 1; i < argc; i++) {
        const char *arg = argv[i];
        if (!strcmp(arg, "--")) break;
        if (!strcmp(arg, "--cacert") || !strcmp(arg, "--capath") || !strcmp(arg, "--insecure") ||
            !strcmp(arg, "-k")) return YES;
        if (arg[0] == '-' && arg[1] && arg[1] != '-') {
            // A short-option cluster (-sSk): flags up to the first one that
            // takes an argument; -k among them means insecure.
            for (const char *c = arg + 1; *c; c++) {
                if (*c == 'k') return YES;
                if (strchr("AbcCdDeEFHKmoPQrtTuUwxXyYz", *c)) break;
            }
        }
    }
    return NO;
}

// The CA file for native curl, as a real path: its TLS code opens it
// directly, and the job's CURL_CA_BUNDLE (virtual, CommandJob.m) never reaches
// it because curl reads the process environment, not the job's.
// A bundle the job names but that does not exist is passed anyway (curl then
// fails, as the WASIX curl does), except the default `pkg install curl` path
// CommandJob.m sets when nothing is installed.
static NSString *nativeCurlCABundle(void) {
    NSFileManager *files = NSFileManager.defaultManager;
    const char *fromJob = ios_getenv("CURL_CA_BUNDLE");
    if (fromJob && *fromJob) {
        NSString *real = BerrryRealPath(@(fromJob)) ?: @(fromJob);
        if ([files fileExistsAtPath:real] || ![real hasSuffix:@"/Documents/share/curl/ca-certificates.crt"]) return real;
    }
    NSString *bundled = [BerrryWasiBundledDirectory() stringByAppendingPathComponent:@"share/curl/ca-certificates.crt"];
    return bundled && [files fileExistsAtPath:bundled] ? bundled : nil;
}

// `curl`: native curl when the app embeds it, else the WASIX curl from the
// package list. BERRRY_CURL=wasm in the job's environment picks the WASIX one.
// The app bundles that (wasi-bin/curl.wasm, tools/ios/fetch-bundled-wasi.sh);
// a `pkg install curl` copy in Documents/bin wins. A build without the bundled
// copy falls back to installing it on first use: agents reach for curl first
// and read "command not found" as "no network". Install progress goes to
// stderr: stdout belongs to curl (`curl url > f`).
__attribute__((visibility("default"), used))
int berrry_curl_main(int argc, char **argv) {
    @autoreleasepool {
        const char *choice = ios_getenv("BERRRY_CURL");
        if (!(choice && !strcmp(choice, "wasm")) && nativeCurlLoaded()) {
            NSString *cacert = curlChoosesTrust(argc, argv) ? nil : nativeCurlCABundle();
            const char **args = calloc(argc + 3, sizeof(char *));
            if (!args) return 1;
            int n = 0;
            args[n++] = "curl-native";
            if (cacert) { args[n++] = "--cacert"; args[n++] = cacert.fileSystemRepresentation; }
            for (int i = 1; i < argc; i++) args[n++] = argv[i];
            int status = ios_run_argv_nested(n, args, thread_stdin, thread_stdout, thread_stderr);
            free(args);
            return status;
        }
        NSString *wasm = [BerrryWasiUserDirectory() stringByAppendingPathComponent:@"curl.wasm"];
        NSString *bundled = [BerrryWasiBundledDirectory() stringByAppendingPathComponent:@"curl.wasm"];
        if (![NSFileManager.defaultManager fileExistsAtPath:wasm] && bundled &&
            [NSFileManager.defaultManager fileExistsAtPath:bundled]) wasm = bundled;
        if (![NSFileManager.defaultManager fileExistsAtPath:wasm]) {
            fprintf(thread_stderr, "curl: not installed yet, running `pkg install curl`\n");
            FILE *output = thread_stdout;
            thread_stdout = thread_stderr;
            int status = install(@"curl", nil, nil);
            thread_stdout = output;
            if (status) return 127;
        }
        const char **args = calloc(argc + 2, sizeof(char *));
        if (!args) return 1;
        args[0] = "wasm3"; args[1] = wasm.fileSystemRepresentation;
        for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
        int status = ios_run_argv_nested(argc + 1, args, thread_stdin, thread_stdout, thread_stderr);
        free(args);
        return status;
    }
}

void BerrryRegisterWasiCommands(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        replaceCommand(@"which", @"berrry_which_main", false);
        replaceCommand(@"pkg", @"berrry_pkg_main", false);
        replaceCommand(@"curl", @"berrry_curl_main", false);
    });
}
