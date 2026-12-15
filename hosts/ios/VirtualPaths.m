#import "VirtualPaths.h"
#include "Runtime.h"   // BERRRY_TERMINAL
#include <limits.h>

#if BERRRY_TERMINAL
#include "../../tools/ios/vfs/berrry_vfs.h"

void BerrryVirtualPathsInit(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        berrry_vfs_init(NSHomeDirectory().fileSystemRepresentation, NSBundle.mainBundle.bundlePath.fileSystemRepresentation);
    });
}

BOOL BerrryVirtualPathsActive(void) { return berrry_vfs_active() != 0; }

static NSString *mapped(NSString *path, const char *(*map)(const char *, char *, size_t)) {
    if (!path.length || ![path hasPrefix:@"/"]) return path;
    char buf[PATH_MAX];
    const char *in = path.fileSystemRepresentation;
    const char *out = map(in, buf, sizeof buf);
    if (!out || out == in) return path;
    return [NSFileManager.defaultManager stringWithFileSystemRepresentation:out length:strlen(out)];
}
NSString *BerrryRealPath(NSString *path) { return mapped(path, berrry_vfs_to_real); }
NSString *BerrryVirtualPath(NSString *path) { return mapped(path, berrry_vfs_to_virtual); }

#else
// No terminal, no commands (Runtime.h): nothing runs in the namespace, and the
// vfs core (dlsym, _NSGetExecutablePath) is not linked. Paths stay real.
void BerrryVirtualPathsInit(void) {}
BOOL BerrryVirtualPathsActive(void) { return NO; }
NSString *BerrryRealPath(NSString *path) { return path; }
NSString *BerrryVirtualPath(NSString *path) { return path; }
#define berrry_vfs_active() 0
#endif

NSDictionary<NSString *, NSString *> *BerrryVirtualEnvironment(NSDictionary<NSString *, NSString *> *environment) {
    if (!environment || !berrry_vfs_active()) return environment;
    NSMutableDictionary *result = [environment mutableCopy];
    for (NSString *key in environment) {
        NSString *value = environment[key];
        if (![value containsString:@"/"]) continue;
        NSMutableArray *parts = [[value componentsSeparatedByString:@":"] mutableCopy];
        for (NSUInteger i = 0; i < parts.count; i++) parts[i] = BerrryVirtualPath(parts[i]);
        result[key] = [parts componentsJoinedByString:@":"];
    }
    return result;
}

static NSRegularExpression *containerPath(void) {
    static NSRegularExpression *pattern;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        pattern = [NSRegularExpression regularExpressionWithPattern:
                   @"(?:/private)?/var/mobile/Containers/Data/Application/[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}"
                   @"(?:(/Library/Application Support/home)(?=[/\"]|$)|(?=/))"
                                                           options:0 error:nil];
    });
    return pattern;
}
NSString *BerrryVirtualizeContainerPaths(NSString *text) {
    if (!text.length) return text;
    NSMutableString *out = [NSMutableString string];
    __block NSUInteger at = 0;
    [containerPath() enumerateMatchesInString:text options:0 range:NSMakeRange(0, text.length)
                                   usingBlock:^(NSTextCheckingResult *m, NSMatchingFlags flags, BOOL *stop) {
        [out appendString:[text substringWithRange:NSMakeRange(at, m.range.location - at)]];
        if ([m rangeAtIndex:1].location != NSNotFound) [out appendString:@"/home/berrry"];
        at = NSMaxRange(m.range);
    }];
    if (!at) return text;
    [out appendString:[text substringFromIndex:at]];
    return out;
}

#if !BERRRY_TERMINAL
// CommandJob.m's, for a build without it (Runtime.h): the same rule.
NSString *BerrryUserHome(void) {
    static NSString *home;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSString *inherited = NSProcessInfo.processInfo.environment[@"HOME"] ?: NSHomeDirectory();
        if (!BerrryVirtualPathsActive() && [NSFileManager.defaultManager isWritableFileAtPath:inherited]) { home = inherited; return; }
        NSString *support = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject;
        home = [support stringByAppendingPathComponent:@"home"];
        [NSFileManager.defaultManager createDirectoryAtPath:home withIntermediateDirectories:YES attributes:nil error:nil];
    });
    return home;
}
#endif
