// Compiled only with BERRRY_CLAUDE_HOST=1 (project.yml, tools/ios/build-claude-host-mac.sh).
#if BERRRY_CLAUDE_HOST
#import "ClaudeHost.h"
#import <JavaScriptCore/JavaScriptCore.h>
#import <CommonCrypto/CommonDigest.h>
#import <CommonCrypto/CommonHMAC.h>
#import <CommonCrypto/CommonCryptor.h>
#import <CommonCrypto/CommonKeyDerivation.h>
#import <Security/Security.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <pthread.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <sys/utsname.h>
#include <unistd.h>
#include <poll.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <arpa/inet.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <zlib.h>
#include <compression.h>
#include <dlfcn.h>
#include <limits.h>
#include <stdatomic.h>
#include <sys/resource.h>

// JavaScriptCore SPI (JSScript.h, JSContextPrivate.h; macOS 10.15 / iOS 13+):
// a script JSC reads straight from a memory-mapped ASCII file. (Its bytecode
// cache is unusable here: system JSC requires the cache directory to be a
// rootless "data vault", which an app cannot create.)
@interface JSScript : NSObject
+ (nullable instancetype)scriptOfType:(int)type memoryMappedFromASCIIFile:(NSURL *)filePath withSourceURL:(NSURL *)sourceURL
                     andBytecodeCache:(nullable NSURL *)cachePath inVirtualMachine:(JSVirtualMachine *)vm error:(out NSError **)error;
@end
@interface JSContext (BerrryPrivate)
- (JSValue *)evaluateJSScript:(JSScript *)script;
@end
#include <stdatomic.h>
#import "../VirtualPaths.h"
// Claude sees the virtual namespace (tools/ios/vfs): every file call below
// goes through the prefixed stand-ins; Foundation reads map by hand.
#include "../../../tools/ios/vfs/berrry_vfs_redirect.h"

// -fileSystemRepresentation throws (NSInvalidArgumentException) for an empty
// string or one with no file-system form, and an exception escaping a JS
// callback aborts the whole app (Berrry-2026-12-13-175211: unixConnect with
// such a path). Node code hands us whatever path it has, so every syscall
// path goes through here: nil stays NULL, a bad path becomes "" and the call
// fails with ENOENT like it would on Linux.
static const char *FS(NSString *s) {
    if (!s) return NULL;
    if (![s isKindOfClass:[NSString class]] || !s.length) return "";
    @try { return s.fileSystemRepresentation; }
    @catch (NSException *e) { return ""; }
}

// Per-thread working directory (libsystem_pthread; not in the iOS headers).
// A run keeps its cwd on its JS thread, so runs in one process do not move
// each other's.
int pthread_fchdir_np(int fd);
static int threadChdir(const char *path) {
    int fd = open(path, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) return -1;
    int r = pthread_fchdir_np(fd), error = errno;
    close(fd);
    errno = error;
    return r;
}

// JavaScriptCore's unhandled-rejection hook. Exported by the system framework
// (macOS 10.15.4+, iOS 13.4+) but declared only in JSContextRefPrivate.h, so
// look it up at runtime and degrade to silence if it is missing.
typedef void (*BerrrySetRejectionCallback)(JSGlobalContextRef, JSObjectRef, JSValueRef *);

#pragma mark - helpers

static void freeBytes(void *bytes, void *context) { free(bytes); }

static JSValue *arrayBuffer(JSContext *ctx, const void *bytes, size_t length) {
    void *copy = malloc(length ? length : 1);
    if (length) memcpy(copy, bytes, length);
    JSObjectRef o = JSObjectMakeArrayBufferWithBytesNoCopy(ctx.JSGlobalContextRef, copy, length, freeBytes, NULL, NULL);
    return [JSValue valueWithJSValueRef:o inContext:ctx];
}
static JSValue *arrayBufferAdopt(JSContext *ctx, void *bytes, size_t length) {
    JSObjectRef o = JSObjectMakeArrayBufferWithBytesNoCopy(ctx.JSGlobalContextRef, bytes, length, freeBytes, NULL, NULL);
    return [JSValue valueWithJSValueRef:o inContext:ctx];
}

// JSObjectGetTypedArrayBytesPtr returns the start of the backing ArrayBuffer,
// not of the view (a Buffer.subarray() would hand over the wrong bytes), so
// add the view's byte offset ourselves.
static uint8_t *typedArrayPtr(JSContextRef c, JSObjectRef o) {
    JSObjectRef buf = JSObjectGetTypedArrayBuffer(c, o, NULL);
    uint8_t *base = buf ? JSObjectGetArrayBufferBytesPtr(c, buf, NULL) : NULL;
    return base ? base + JSObjectGetTypedArrayByteOffset(c, o, NULL) : NULL;
}

// Borrowed view of a string (copied to UTF-8), ArrayBuffer or typed array.
// Valid only during the native call.
typedef struct { const uint8_t *bytes; size_t length; NSData *owner; } Bytes;
static Bytes bytesOf(JSValue *value) {
    Bytes b = {NULL, 0, nil};
    if (!value || value.isUndefined || value.isNull) return b;
    if (value.isString) {
        b.owner = [value.toString dataUsingEncoding:NSUTF8StringEncoding];
        b.bytes = b.owner.bytes; b.length = b.owner.length;
        return b;
    }
    JSContextRef c = value.context.JSGlobalContextRef;
    JSValueRef r = value.JSValueRef;
    JSTypedArrayType t = JSValueGetTypedArrayType(c, r, NULL);
    if (t == kJSTypedArrayTypeNone) {
        b.owner = [value.toString dataUsingEncoding:NSUTF8StringEncoding];
        b.bytes = b.owner.bytes; b.length = b.owner.length;
        return b;
    }
    JSObjectRef o = JSValueToObject(c, r, NULL);
    if (t == kJSTypedArrayTypeArrayBuffer) {
        b.bytes = JSObjectGetArrayBufferBytesPtr(c, o, NULL);
        b.length = JSObjectGetArrayBufferByteLength(c, o, NULL);
    } else {
        b.bytes = typedArrayPtr(c, o);
        b.length = JSObjectGetTypedArrayByteLength(c, o, NULL);
    }
    return b;
}
// Writable view of a typed array (for fs.readSync into a Buffer).
static uint8_t *mutableBytesOf(JSValue *value, size_t *length) {
    JSContextRef c = value.context.JSGlobalContextRef;
    JSTypedArrayType t = JSValueGetTypedArrayType(c, value.JSValueRef, NULL);
    if (t == kJSTypedArrayTypeNone) { *length = 0; return NULL; }
    JSObjectRef o = JSValueToObject(c, value.JSValueRef, NULL);
    if (t == kJSTypedArrayTypeArrayBuffer) {
        *length = JSObjectGetArrayBufferByteLength(c, o, NULL);
        return JSObjectGetArrayBufferBytesPtr(c, o, NULL);
    }
    *length = JSObjectGetTypedArrayByteLength(c, o, NULL);
    return typedArrayPtr(c, o);
}

static const char *errnoName(int e) {
    switch (e) {
#define E(x) case x: return #x;
        E(EPERM) E(ENOENT) E(ESRCH) E(EINTR) E(EIO) E(ENXIO) E(E2BIG) E(ENOEXEC) E(EBADF) E(ECHILD)
        E(EAGAIN) E(ENOMEM) E(EACCES) E(EFAULT) E(EBUSY) E(EEXIST) E(EXDEV) E(ENODEV) E(ENOTDIR)
        E(EISDIR) E(EINVAL) E(ENFILE) E(EMFILE) E(ENOTTY) E(EFBIG) E(ENOSPC) E(ESPIPE) E(EROFS)
        E(EMLINK) E(EPIPE) E(ERANGE) E(ENAMETOOLONG) E(ENOTEMPTY) E(ELOOP) E(ENOSYS) E(ENOTSUP)
        E(ETIMEDOUT) E(ECONNREFUSED) E(ECONNRESET) E(EADDRINUSE) E(ECANCELED) E(EDQUOT)
#undef E
        default: return "EUNKNOWN";
    }
}

// Throw a Node-style system error built by the JS layer (__hostErrno).
static void throwErrno(int e, NSString *syscall, NSString *path) {
    JSContext *ctx = JSContext.currentContext;
    JSValue *make = ctx[@"__hostErrno"];
    ctx.exception = [make callWithArguments:@[@(e), @(errnoName(e)), @(strerror(e)), syscall ?: @"",
                                              path ?: (id)NSNull.null]];
}

static double nowMs(void) { struct timeval tv; gettimeofday(&tv, NULL); return tv.tv_sec * 1000.0 + tv.tv_usec / 1000.0; }
static double monotonicNs(void) {
    static mach_timebase_info_data_t tb;
    if (!tb.denom) mach_timebase_info(&tb);
    return (double)mach_absolute_time() * tb.numer / tb.denom;
}
static long residentBytes(void) {
    struct mach_task_basic_info info; mach_msg_type_number_t n = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &n) != KERN_SUCCESS) return 0;
    return (long)info.resident_size;
}

static NSArray *statArray(const struct stat *st) {
#if defined(__APPLE__)
    double a = st->st_atimespec.tv_sec * 1e3 + st->st_atimespec.tv_nsec / 1e6;
    double m = st->st_mtimespec.tv_sec * 1e3 + st->st_mtimespec.tv_nsec / 1e6;
    double c = st->st_ctimespec.tv_sec * 1e3 + st->st_ctimespec.tv_nsec / 1e6;
    double b = st->st_birthtimespec.tv_sec * 1e3 + st->st_birthtimespec.tv_nsec / 1e6;
#endif
    return @[@(st->st_dev), @(st->st_ino), @(st->st_mode), @(st->st_nlink), @(st->st_uid), @(st->st_gid),
             @(st->st_rdev), @(st->st_size), @(st->st_blksize), @(st->st_blocks), @(a), @(m), @(c), @(b)];
}

#pragma mark - child processes

@interface BerrryClaudeChild : NSObject
@property(nonatomic) BerrryProcess process;
@property(nonatomic) int number;
@property(atomic) int openStreams;
@property(nonatomic, copy) NSString *label;
@end
@implementation BerrryClaudeChild
@end

#pragma mark - fetch

@class BerrryClaudeHost;
@interface BerrryClaudeFetchDelegate : NSObject <NSURLSessionDataDelegate>
@property(nonatomic, weak) BerrryClaudeHost *host;
@property(nonatomic) NSMutableDictionary<NSNumber *, NSNumber *> *ids; // taskIdentifier -> fetch id
@property(nonatomic) NSMutableDictionary<NSNumber *, NSString *> *redirectModes;
@end

@interface BerrryClaudeHost () {
    NSString *_hostDirectory, *_scriptPath, *_directory;
    NSArray<NSString *> *_arguments;
    NSDictionary<NSString *, NSString *> *_environment;
    int _input, _output, _errors;
    BerrryProcessAPI _processAPI;
    NSCondition *_condition;
    NSMutableArray *_queue;
    NSMutableArray *_compileTimes; // profiling: compileFile phases
    id _bytecodeScript; // the JSScript of a prewrapped bundle (prototype)
    NSMutableArray *_idleLog; // profiling: [start ms since host start, ms] of each wait >= 1 ms
    int _pending; // native operations that keep the loop alive (under _condition)
    BOOL _exiting, _cancelled;
    double _startMs;
    int _exitCode;
    JSContext *_ctx;
    JSValue *_dispatch, *_loop;
    NSMutableDictionary<NSNumber *, BerrryClaudeChild *> *_children;
    NSURLSession *_session;
    BerrryClaudeFetchDelegate *_fetchDelegate;
    NSMutableDictionary<NSNumber *, NSURLSessionDataTask *> *_fetches;
    // Loopback TCP (net.Server for the OAuth callback): id -> fd. Servers and
    // accepted connections share one id space; guarded by @synchronized(_sockets).
    NSMutableDictionary<NSNumber *, NSNumber *> *_sockets;
    // Unix-socket listeners still bound (id -> path), under the same lock.
    // Runs in one app process share a pid, and Claude Code names its inbox
    // <pid>.sock, so a run unlinks what it left bound when it ends.
    NSMutableDictionary<NSNumber *, NSString *> *_unixPaths;
    int _nextSocketId;
    // fs.watch: id -> vnode dispatch source (fd closed by its cancel handler).
    // Created and cancelled on the JS thread only.
    NSMutableDictionary<NSNumber *, dispatch_source_t> *_watches;
    int _nextWatchId;
    BOOL _stdinStarted;
    // process.pid: runs share the app's pid, so each gets its own number
    // (Claude Code names per-process files after it, e.g. cc-socks/<pid>.sock).
    int _pid;
}
- (void)post:(void (^)(void))block;
- (void)retain_;
- (void)release_;
- (void)emit:(NSString *)kind id:(NSNumber *)ident args:(NSArray *)args;
- (void)emitData:(NSString *)kind id:(NSNumber *)ident kind:(NSString *)sub data:(NSData *)data;
- (void)fetchFinished:(NSNumber *)fid;
@end

@implementation BerrryClaudeFetchDelegate
- (NSNumber *)fetchId:(NSURLSessionTask *)task {
    @synchronized (self) { return self.ids[@(task.taskIdentifier)]; }
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task
    didReceiveResponse:(NSURLResponse *)response completionHandler:(void (^)(NSURLSessionResponseDisposition))completion {
    NSNumber *fid = [self fetchId:task];
    NSHTTPURLResponse *http = (NSHTTPURLResponse *)response;
    NSMutableArray *headers = [NSMutableArray array];
    if ([http isKindOfClass:NSHTTPURLResponse.class]) {
        [http.allHeaderFields enumerateKeysAndObjectsUsingBlock:^(id key, id value, BOOL *stop) {
            [headers addObject:[key lowercaseString]]; [headers addObject:[value description]];
        }];
    }
    NSInteger status = [http isKindOfClass:NSHTTPURLResponse.class] ? http.statusCode : 200;
    NSString *url = response.URL.absoluteString ?: @"";
    [self.host post:^{ [self.host emit:@"fetch" id:fid args:@[@"response", @(status), headers, url]]; }];
    completion(NSURLSessionResponseAllow);
}
- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
    NSNumber *fid = [self fetchId:task];
    NSData *copy = [data copy];
    [self.host post:^{ [self.host emitData:@"fetch" id:fid kind:@"data" data:copy]; }];
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
    willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
    completionHandler:(void (^)(NSURLRequest *))completion {
    NSString *mode;
    @synchronized (self) { mode = self.redirectModes[@(task.taskIdentifier)]; }
    completion([mode isEqual:@"follow"] || !mode ? request : nil);
}
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    NSNumber *fid = [self fetchId:task];
    @synchronized (self) { [self.ids removeObjectForKey:@(task.taskIdentifier)]; [self.redirectModes removeObjectForKey:@(task.taskIdentifier)]; }
    NSString *message = error.localizedDescription;
    NSInteger code = error.code;
    [self.host post:^{
        if (message) [self.host emit:@"fetch" id:fid args:@[@"error", message, @(code)]];
        else [self.host emit:@"fetch" id:fid args:@[@"end"]];
        [self.host fetchFinished:fid];
    }];
}
@end

@implementation BerrryClaudeHost

- (instancetype)initWithHostDirectory:(NSString *)hostDirectory script:(NSString *)scriptPath
                            arguments:(NSArray<NSString *> *)arguments
                          environment:(NSDictionary<NSString *, NSString *> *)environment
                            directory:(NSString *)directory
                                input:(int)input output:(int)output errors:(int)errors
                           processAPI:(BerrryProcessAPI)processAPI {
    if ((self = [super init])) {
        _hostDirectory = [hostDirectory copy]; _scriptPath = [scriptPath copy];
        _arguments = [arguments copy]; _environment = [environment copy]; _directory = [directory copy];
        _input = input; _output = output; _errors = errors; _processAPI = processAPI;
        _condition = [NSCondition new]; _queue = [NSMutableArray array];
        _children = [NSMutableDictionary dictionary]; _fetches = [NSMutableDictionary dictionary];
        _sockets = [NSMutableDictionary dictionary];
        _unixPaths = [NSMutableDictionary dictionary];
        static atomic_int runs;
        _pid = 20000 + atomic_fetch_add(&runs, 1) % 10000;
    }
    return self;
}

+ (NSString *)parseNodeArguments:(NSArray<NSString *> *)arguments script:(NSString **)script
                            argv:(NSArray<NSString *> **)argv eval:(NSString **)eval print:(BOOL *)print
                           stdin:(BOOL *)fromStdin {
    *script = nil; *eval = nil; *print = NO; *fromStdin = NO;
    NSMutableArray<NSString *> *rest = [NSMutableArray array];
    NSUInteger i = 1, count = arguments.count;
    for (; i < count; i++) {
        NSString *a = arguments[i];
        if ([a isEqual:@"--"]) { i++; break; }
        if ([a isEqual:@"-"] || ![a hasPrefix:@"-"]) break;
        if ([a isEqual:@"-v"] || [a isEqual:@"--version"]) return @"version";
        if ([a isEqual:@"-h"] || [a isEqual:@"--help"]) return @"help";
        BOOL isEval = [a isEqual:@"-e"] || [a isEqual:@"--eval"], isPrint = [a isEqual:@"-p"] || [a isEqual:@"--print"];
        if (isEval || isPrint || [a hasPrefix:@"--eval="] || [a hasPrefix:@"--print="]) {
            NSRange eq = [a rangeOfString:@"="];
            if (eq.location != NSNotFound) *eval = [a substringFromIndex:eq.location + 1];
            else if (i + 1 < count) *eval = arguments[++i];
            else return [NSString stringWithFormat:@"%@ requires an argument", a];
            *print = isPrint || [a hasPrefix:@"--print"];
            continue;
        }
        if ([a isEqual:@"-pe"]) {
            if (i + 1 >= count) return @"-pe requires an argument";
            *eval = arguments[++i]; *print = YES; continue;
        }
        // Loaders and the REPL are not here; other flags (--no-warnings,
        // --experimental-*, --max-old-space-size=...) change nothing here.
        for (NSString *refused in @[@"-r", @"--require", @"--import", @"--loader", @"--experimental-loader", @"-i", @"--interactive", @"--inspect", @"--inspect-brk", @"--test"])
            if ([a isEqual:refused] || [a hasPrefix:[refused stringByAppendingString:@"="]])
                return [NSString stringWithFormat:@"%@ is not supported by this node", a];
    }
    if (*eval) {
        *argv = [arguments subarrayWithRange:NSMakeRange(i, count - i)];
        return nil;
    }
    if (i < count && ![arguments[i] isEqual:@"-"]) *script = arguments[i];
    else *fromStdin = YES;
    *argv = [arguments subarrayWithRange:NSMakeRange(i, count - i)];
    if (*fromStdin && !(*argv).count) *argv = @[@"-"];
    return nil;
}

#pragma mark loop plumbing

- (void)post:(void (^)(void))block {
    [_condition lock];
    [_queue addObject:[block copy]];
    [_condition signal];
    [_condition unlock];
}
- (void)adoptArguments:(NSArray<NSString *> *)arguments environment:(NSDictionary<NSString *, NSString *> *)environment
                 input:(int)input output:(int)output errors:(int)errors onLoop:(void (^)(void))onLoop {
    arguments = [arguments copy]; environment = [environment copy];
    __weak BerrryClaudeHost *weakSelf = self;
    [self post:^{
        BerrryClaudeHost *s = weakSelf;
        if (!s) return;
        // On the loop thread, so no native read/write sees half the swap.
        s->_arguments = arguments; s->_environment = environment;
        s->_input = input; s->_output = output; s->_errors = errors;
        s->_startMs = nowMs();
        if (onLoop) onLoop();
        JSValue *adopt = s->_ctx[@"__hostAdopt"];
        if (adopt.isObject) [adopt callWithArguments:@[arguments, BerrryVirtualEnvironment(environment), @(s->_startMs)]];
        else { dprintf(errors, "claude: warm context not ready\n"); [s->_condition lock]; s->_exiting = YES; s->_exitCode = 70; [s->_condition unlock]; }
    }];
}
- (void)retain_ { [_condition lock]; _pending++; [_condition unlock]; }
- (void)release_ { [_condition lock]; _pending--; [_condition signal]; [_condition unlock]; }
- (void)cancel {
    [_condition lock]; _cancelled = YES; [_condition signal]; [_condition unlock];
}
- (void)terminalResized {
    __weak BerrryClaudeHost *weakSelf = self;
    [self post:^{ [weakSelf emit:@"tty" id:@0 args:@[@"resize"]]; }];
}
- (void)emit:(NSString *)kind id:(NSNumber *)ident args:(NSArray *)args {
    if (!ident) return;
    NSMutableArray *all = [NSMutableArray arrayWithObjects:kind, ident, nil];
    [all addObjectsFromArray:args];
    [_dispatch callWithArguments:all];
}
- (void)emitData:(NSString *)kind id:(NSNumber *)ident kind:(NSString *)sub data:(NSData *)data {
    if (!ident) return;
    JSValue *ab = data ? arrayBuffer(_ctx, data.bytes, data.length) : [JSValue valueWithNullInContext:_ctx];
    [_dispatch callWithArguments:@[kind, ident, sub, ab]];
}
- (void)fetchFinished:(NSNumber *)fid {
    if ([_fetches objectForKey:fid]) { [_fetches removeObjectForKey:fid]; [self release_]; }
}

- (void)reportException:(JSValue *)exception {
    NSString *stack = [exception[@"stack"] toString];
    NSString *text = [NSString stringWithFormat:@"%@\n%@\n", exception.toString, stack ?: @""];
    NSData *d = [text dataUsingEncoding:NSUTF8StringEncoding];
    write(_errors, d.bytes, d.length);
}

#pragma mark natives

- (NSString *)resolve:(NSString *)path {
    if (!path.length) return path;
    if ([path hasPrefix:@"/"]) return path;
    char buf[PATH_MAX];
    if (!getcwd(buf, sizeof buf)) return path;
    return [@(buf) stringByAppendingPathComponent:path];
}

- (void)installFS:(JSValue *)host {
    __weak BerrryClaudeHost *weakSelf = self;
    JSContext *ctx = _ctx;
    host[@"readFile"] = ^JSValue *(NSString *path) {
        int fd = open(FS(path), O_RDONLY | O_CLOEXEC);
        if (fd < 0) { throwErrno(errno, @"open", path); return nil; }
        struct stat st;
        if (fstat(fd, &st) == 0 && S_ISDIR(st.st_mode)) { close(fd); throwErrno(EISDIR, @"read", path); return nil; }
        size_t cap = st.st_size > 0 ? (size_t)st.st_size + 1 : 65536, len = 0;
        uint8_t *buf = malloc(cap);
        for (;;) {
            if (len == cap) { cap *= 2; buf = realloc(buf, cap); }
            ssize_t n = read(fd, buf + len, cap - len);
            if (n < 0) { if (errno == EINTR) continue; int e = errno; free(buf); close(fd); throwErrno(e, @"read", path); return nil; }
            if (n == 0) break;
            len += n;
        }
        close(fd);
        return arrayBufferAdopt(JSContext.currentContext, buf, len);
    };
    host[@"readFileUtf8"] = ^JSValue *(NSString *path) {
        NSError *error;
        NSData *data = [NSData dataWithContentsOfFile:BerrryRealPath(path) options:0 error:&error];
        if (!data) {
            NSError *u = error.userInfo[NSUnderlyingErrorKey];
            int e = [u.domain isEqual:NSPOSIXErrorDomain] ? (int)u.code : ENOENT;
            struct stat st; if (stat(FS(path), &st) == 0 && S_ISDIR(st.st_mode)) e = EISDIR;
            throwErrno(e, @"open", path); return nil;
        }
        NSString *s = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        if (!s) s = [[NSString alloc] initWithData:data encoding:NSISOLatin1StringEncoding];
        return [JSValue valueWithObject:s inContext:JSContext.currentContext];
    };
    // A pure-ASCII file (a split flat bundle's side files) as an 8-bit JS
    // string: no UTF-16 copy of tens of MB. Non-ASCII -> undefined.
    host[@"readFileAscii"] = ^JSValue *(NSString *path) {
        JSContext *ctx = JSContext.currentContext;
        int fd = open(FS(path), O_RDONLY | O_CLOEXEC);
        if (fd < 0) { throwErrno(errno, @"open", path); return nil; }
        struct stat st;
        if (fstat(fd, &st) || S_ISDIR(st.st_mode)) { close(fd); throwErrno(EISDIR, @"read", path); return nil; }
        size_t len = (size_t)st.st_size, got = 0;
        char *buf = malloc(len + 1);
        if (!buf) { close(fd); throwErrno(ENOMEM, @"read", path); return nil; }
        while (got < len) {
            ssize_t n = read(fd, buf + got, len - got);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            got += n;
        }
        close(fd);
        buf[got] = 0;
        BOOL ascii = got == len;
        for (size_t i = 0; ascii && i < got; i++) if (!buf[i] || (unsigned char)buf[i] > 0x7f) ascii = NO;
        if (!ascii) { free(buf); return [JSValue valueWithUndefinedInContext:ctx]; }
        JSStringRef str = JSStringCreateWithUTF8CString(buf);
        free(buf);
        JSValueRef v = JSValueMakeString(ctx.JSGlobalContextRef, str);
        JSStringRelease(str);
        return [JSValue valueWithJSValueRef:v inContext:ctx];
    };
    // readFileAsciiAsync(path, callback): readFileAscii off the loop thread;
    // callback(text | undefined (not ASCII) | Error) runs on the loop. Does
    // not keep the loop alive: if the run ends first, the callback never runs.
    host[@"readFileAsciiAsync"] = ^(NSString *path, JSValue *callback) {
        BerrryClaudeHost *s = weakSelf;
        if (!s) return;
        NSString *fsPath = [path copy];
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            int err = 0;
            char *buf = NULL;
            size_t got = 0;
            int fd = open(FS(fsPath), O_RDONLY | O_CLOEXEC);
            struct stat st;
            if (fd < 0) err = errno;
            else if (fstat(fd, &st) || S_ISDIR(st.st_mode)) err = EISDIR;
            else if (!(buf = malloc((size_t)st.st_size + 1))) err = ENOMEM;
            else {
                size_t len = (size_t)st.st_size;
                while (got < len) {
                    ssize_t n = read(fd, buf + got, len - got);
                    if (n < 0 && errno == EINTR) continue;
                    if (n <= 0) break;
                    got += n;
                }
                if (got != len) err = EIO;
                buf[got] = 0;
            }
            if (fd >= 0) close(fd);
            BOOL ascii = !err;
            for (size_t i = 0; ascii && i < got; i++) if (!buf[i] || (unsigned char)buf[i] > 0x7f) ascii = NO;
            if (err && buf) { free(buf); buf = NULL; }
            // Freed with the block, so a block the loop never runs frees it too.
            NSData *data = buf ? [NSData dataWithBytesNoCopy:buf length:got + 1 freeWhenDone:YES] : nil;
            BerrryClaudeHost *s2 = weakSelf;
            if (!s2) return;
            [s2 post:^{
                JSContext *ctx = callback.context;
                JSValue *arg;
                if (err) {
                    JSValue *make = ctx[@"__hostErrno"];
                    arg = [make callWithArguments:@[@(err), @(errnoName(err)), @(strerror(err)), @"read", fsPath]];
                } else if (!ascii) arg = [JSValue valueWithUndefinedInContext:ctx];
                else {
                    JSStringRef str = JSStringCreateWithUTF8CString(data.bytes);
                    arg = [JSValue valueWithJSValueRef:JSValueMakeString(ctx.JSGlobalContextRef, str) inContext:ctx];
                    JSStringRelease(str);
                }
                [callback callWithArguments:@[arg]];
            }];
        });
    };
    host[@"writeFile"] = ^(NSString *path, JSValue *data, int flags, int mode) {
        int fd = open(FS(path), flags | O_CLOEXEC, mode ?: 0666);
        if (fd < 0) { throwErrno(errno, @"open", path); return; }
        Bytes b = bytesOf(data);
        size_t off = 0;
        while (off < b.length) {
            ssize_t n = write(fd, b.bytes + off, b.length - off);
            if (n < 0) { if (errno == EINTR) continue; int e = errno; close(fd); throwErrno(e, @"write", path); return; }
            off += n;
        }
        close(fd);
    };
    host[@"stat"] = ^JSValue *(NSString *path, BOOL follow, BOOL throwIfMissing) {
        struct stat st;
        int r = follow ? stat(FS(path), &st) : lstat(FS(path), &st);
        if (r) {
            if (!throwIfMissing && (errno == ENOENT || errno == ENOTDIR)) return [JSValue valueWithUndefinedInContext:JSContext.currentContext];
            throwErrno(errno, follow ? @"stat" : @"lstat", path); return nil;
        }
        return [JSValue valueWithObject:statArray(&st) inContext:JSContext.currentContext];
    };
    host[@"fstat"] = ^JSValue *(int fd) {
        struct stat st;
        if (fstat(fd, &st)) { throwErrno(errno, @"fstat", nil); return nil; }
        return [JSValue valueWithObject:statArray(&st) inContext:JSContext.currentContext];
    };
    host[@"readdir"] = ^JSValue *(NSString *path) {
        DIR *d = opendir(FS(path));
        if (!d) { throwErrno(errno, @"scandir", path); return nil; }
        NSMutableArray *out = [NSMutableArray array];
        struct dirent *e;
        while ((e = readdir(d))) {
            if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
            [out addObject:@[@(e->d_name), @(e->d_type)]];
        }
        closedir(d);
        return [JSValue valueWithObject:out inContext:JSContext.currentContext];
    };
    host[@"mkdir"] = ^(NSString *path, int mode) {
        if (mkdir(FS(path), mode ?: 0777)) throwErrno(errno, @"mkdir", path);
    };
    host[@"rmdir"] = ^(NSString *path) { if (rmdir(FS(path))) throwErrno(errno, @"rmdir", path); };
    host[@"unlink"] = ^(NSString *path) { if (unlink(FS(path))) throwErrno(errno, @"unlink", path); };
    host[@"rename"] = ^(NSString *from, NSString *to) {
        if (rename(FS(from), FS(to))) throwErrno(errno, @"rename", from);
    };
    host[@"realpath"] = ^NSString *(NSString *path) {
        char buf[PATH_MAX];
        if (!realpath(FS(path), buf)) { throwErrno(errno, @"realpath", path); return nil; }
        return @(buf);
    };
    host[@"readlink"] = ^NSString *(NSString *path) {
        char buf[PATH_MAX]; ssize_t n = readlink(FS(path), buf, sizeof buf - 1);
        if (n < 0) { throwErrno(errno, @"readlink", path); return nil; }
        buf[n] = 0; return @(buf);
    };
    host[@"symlink"] = ^(NSString *target, NSString *path) {
        if (symlink(FS(target), FS(path))) throwErrno(errno, @"symlink", path);
    };
    host[@"access"] = ^(NSString *path, int mode) {
        if (access(FS(path), mode)) throwErrno(errno, @"access", path);
    };
    host[@"chmod"] = ^(NSString *path, int mode) { if (chmod(FS(path), mode)) throwErrno(errno, @"chmod", path); };
    host[@"utimes"] = ^(NSString *path, double atime, double mtime) {
        struct timeval tv[2] = {{(time_t)atime, (int)((atime - (time_t)atime) * 1e6)}, {(time_t)mtime, (int)((mtime - (time_t)mtime) * 1e6)}};
        if (utimes(FS(path), tv)) throwErrno(errno, @"utime", path);
    };
    host[@"truncate"] = ^(NSString *path, double len) { if (truncate(FS(path), (off_t)len)) throwErrno(errno, @"truncate", path); };
    host[@"ftruncate"] = ^(int fd, double len) { if (ftruncate(fd, (off_t)len)) throwErrno(errno, @"ftruncate", nil); };
    host[@"fsync"] = ^(int fd) { if (fsync(fd)) throwErrno(errno, @"fsync", nil); };
    host[@"copyFile"] = ^(NSString *from, NSString *to, int flags) {
        NSData *d = [NSData dataWithContentsOfFile:BerrryRealPath(from)];
        if (!d) { throwErrno(ENOENT, @"copyfile", from); return; }
        int fd = open(FS(to), O_WRONLY | O_CREAT | O_TRUNC | ((flags & 1) ? O_EXCL : 0), 0666);
        if (fd < 0) { throwErrno(errno, @"copyfile", to); return; }
        write(fd, d.bytes, d.length); close(fd);
    };
    host[@"mkdtemp"] = ^NSString *(NSString *prefix) {
        char *buf = strdup(FS([prefix stringByAppendingString:@"XXXXXX"]));
        if (!mkdtemp(buf)) { free(buf); throwErrno(errno, @"mkdtemp", prefix); return nil; }
        NSString *s = @(buf); free(buf); return s;
    };
    host[@"open"] = ^JSValue *(NSString *path, int flags, int mode) {
        int fd = open(FS(path), flags | O_CLOEXEC, mode ?: 0666);
        if (fd < 0) { throwErrno(errno, @"open", path); return nil; }
        return [JSValue valueWithInt32:fd inContext:JSContext.currentContext];
    };
    host[@"close"] = ^(int fd) { if (fd > 2 && close(fd)) throwErrno(errno, @"close", nil); };
    // A child's stdio fd outlives the caller's copy (child_process semantics).
    host[@"dup"] = ^JSValue *(int fd) {
        int copy = fcntl(fd, F_DUPFD_CLOEXEC, 3);
        if (copy < 0) { throwErrno(errno, @"dup", nil); return nil; }
        return [JSValue valueWithInt32:copy inContext:JSContext.currentContext];
    };
    host[@"read"] = ^JSValue *(int fd, JSValue *buffer, double offset, double length, double position) {
        // fs.readSync(0) / readFileSync(0): the run's stdin, not the app's fd 0.
        if (fd == 0) { BerrryClaudeHost *s = weakSelf; if (s) fd = s->_input; }
        size_t cap; uint8_t *p = mutableBytesOf(buffer, &cap);
        if (!p || offset < 0 || offset + length > cap) { throwErrno(EINVAL, @"read", nil); return nil; }
        ssize_t n;
        do { n = position >= 0 ? pread(fd, p + (size_t)offset, (size_t)length, (off_t)position)
                               : read(fd, p + (size_t)offset, (size_t)length); } while (n < 0 && errno == EINTR);
        if (n < 0) { throwErrno(errno, @"read", nil); return nil; }
        return [JSValue valueWithDouble:n inContext:JSContext.currentContext];
    };
    host[@"write"] = ^JSValue *(int fd, JSValue *data, double position) {
        BerrryClaudeHost *s = weakSelf;
        if (fd == 1) fd = s->_output; else if (fd == 2) fd = s->_errors;
        Bytes b = bytesOf(data);
        size_t off = 0;
        while (off < b.length) {
            ssize_t n = position >= 0 ? pwrite(fd, b.bytes + off, b.length - off, (off_t)position + off)
                                      : write(fd, b.bytes + off, b.length - off);
            if (n < 0) {
                if (errno == EINTR) continue;
                if (errno == EAGAIN) { usleep(1000); continue; }
                throwErrno(errno, @"write", nil); return nil;
            }
            off += n;
        }
        return [JSValue valueWithDouble:off inContext:JSContext.currentContext];
    };
    (void)ctx;
}

- (void)installProcess:(JSValue *)host {
    __weak BerrryClaudeHost *weakSelf = self;
    host[@"cwd"] = ^NSString *{ char b[PATH_MAX]; return getcwd(b, sizeof b) ? @(b) : @"/"; };
    host[@"chdir"] = ^(NSString *path) { if (threadChdir(FS(path))) throwErrno(errno, @"chdir", path); };
    host[@"now"] = ^double { return nowMs(); };
    host[@"hrtime"] = ^double { return monotonicNs(); };
    host[@"rss"] = ^double { return residentBytes(); };
    host[@"exit"] = ^(int code) {
        BerrryClaudeHost *s = weakSelf;
        [s->_condition lock]; if (!s->_exiting) { s->_exiting = YES; s->_exitCode = code; } [s->_condition unlock];
    };
    host[@"isatty"] = ^BOOL(int fd) {
        BerrryClaudeHost *s = weakSelf;
        return fd >= 0 && fd <= 2 && s.interactive;
    };
    host[@"terminalSize"] = ^NSArray *{
        BerrryClaudeHost *s = weakSelf;
        int c = 80, r = 24;
        if (s.terminalSize) s.terminalSize(&c, &r);
        return @[@(c), @(r)];
    };
    host[@"setRawMode"] = ^(BOOL raw) {
        BerrryClaudeHost *s = weakSelf;
        if (s.setRawMode) s.setRawMode(raw);
    };
    host[@"uname"] = ^NSArray *{
        struct utsname u; uname(&u);
        return @[@(u.sysname), @(u.nodename), @(u.release), @(u.version), @(u.machine)];
    };
    host[@"cpus"] = ^int { return (int)NSProcessInfo.processInfo.activeProcessorCount; };
    host[@"totalmem"] = ^double { return (double)NSProcessInfo.processInfo.physicalMemory; };
    host[@"uptime"] = ^double { return NSProcessInfo.processInfo.systemUptime; };
    host[@"pid"] = ^int { BerrryClaudeHost *s = weakSelf; return s ? s->_pid : getpid(); };
    host[@"uid"] = ^int { return getuid(); };
    host[@"gid"] = ^int { return getgid(); };
    host[@"stdinStart"] = ^{ [weakSelf startStdin]; };
    host[@"ref"] = ^{ [weakSelf retain_]; };
    host[@"unref"] = ^{ [weakSelf release_]; };
}

- (void)startStdin {
    if (_stdinStarted) return;
    _stdinStarted = YES;
    int fd = _input;
    __weak BerrryClaudeHost *weakSelf = self;
    NSThread *t = [[NSThread alloc] initWithBlock:^{
        uint8_t buf[65536];
        for (;;) {
            ssize_t n = read(fd, buf, sizeof buf);
            if (n < 0 && (errno == EINTR)) continue;
            if (n < 0 && errno == EAGAIN) { usleep(10000); continue; }
            BerrryClaudeHost *s = weakSelf;
            if (!s) return;
            NSData *d = n > 0 ? [NSData dataWithBytes:buf length:n] : nil;
            [s post:^{ [s emitData:@"stdin" id:@0 kind:@"data" data:d]; }];
            if (n <= 0) return;
        }
    }];
    t.name = @"claude-stdin";
    [t start];
}

- (void)installCrypto:(JSValue *)host {
    host[@"digest"] = ^JSValue *(NSString *alg, JSValue *data) {
        Bytes b = bytesOf(data);
        uint8_t out[CC_SHA512_DIGEST_LENGTH]; size_t n;
        NSString *a = alg.lowercaseString;
        if ([a isEqual:@"sha256"]) { CC_SHA256(b.bytes, (CC_LONG)b.length, out); n = CC_SHA256_DIGEST_LENGTH; }
        else if ([a isEqual:@"sha1"]) { CC_SHA1(b.bytes, (CC_LONG)b.length, out); n = CC_SHA1_DIGEST_LENGTH; }
        else if ([a isEqual:@"sha512"]) { CC_SHA512(b.bytes, (CC_LONG)b.length, out); n = CC_SHA512_DIGEST_LENGTH; }
        else if ([a isEqual:@"sha384"]) { CC_SHA384(b.bytes, (CC_LONG)b.length, out); n = CC_SHA384_DIGEST_LENGTH; }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        else if ([a isEqual:@"md5"]) { CC_MD5(b.bytes, (CC_LONG)b.length, out); n = CC_MD5_DIGEST_LENGTH; }
#pragma clang diagnostic pop
        else { JSContext.currentContext.exception = [JSValue valueWithNewErrorFromMessage:[@"Digest method not supported: " stringByAppendingString:alg] inContext:JSContext.currentContext]; return nil; }
        return arrayBuffer(JSContext.currentContext, out, n);
    };
    host[@"hmac"] = ^JSValue *(NSString *alg, JSValue *key, JSValue *data) {
        Bytes k = bytesOf(key), b = bytesOf(data);
        NSString *a = alg.lowercaseString;
        CCHmacAlgorithm algorithm; size_t n;
        if ([a isEqual:@"sha256"]) { algorithm = kCCHmacAlgSHA256; n = CC_SHA256_DIGEST_LENGTH; }
        else if ([a isEqual:@"sha1"]) { algorithm = kCCHmacAlgSHA1; n = CC_SHA1_DIGEST_LENGTH; }
        else if ([a isEqual:@"sha512"]) { algorithm = kCCHmacAlgSHA512; n = CC_SHA512_DIGEST_LENGTH; }
        else if ([a isEqual:@"sha384"]) { algorithm = kCCHmacAlgSHA384; n = CC_SHA384_DIGEST_LENGTH; }
        else if ([a isEqual:@"md5"]) { algorithm = kCCHmacAlgMD5; n = CC_MD5_DIGEST_LENGTH; }
        else { JSContext.currentContext.exception = [JSValue valueWithNewErrorFromMessage:@"HMAC method not supported" inContext:JSContext.currentContext]; return nil; }
        uint8_t out[CC_SHA512_DIGEST_LENGTH];
        CCHmac(algorithm, k.bytes, k.length, b.bytes, b.length, out);
        return arrayBuffer(JSContext.currentContext, out, n);
    };
    host[@"randomBytes"] = ^JSValue *(int n) {
        uint8_t *p = malloc(n > 0 ? n : 1);
        arc4random_buf(p, n > 0 ? n : 0);
        return arrayBufferAdopt(JSContext.currentContext, p, n > 0 ? n : 0);
    };
}

// AES for crypto.createCipheriv/createDecipheriv (aes-{128,192,256}-{ecb,cbc,
// ctr,gcm}). CommonCrypto has no public GCM, so CTR and GCM run their own
// counter blocks through AES-ECB and GCM's GHASH is computed here.
static BOOL aesEcb(const uint8_t *key, size_t keyLen, const uint8_t *in, uint8_t *out, size_t len) {
    size_t moved = 0;
    return CCCrypt(kCCEncrypt, kCCAlgorithmAES, kCCOptionECBMode, key, keyLen, NULL, in, len, out, len, &moved) == kCCSuccess && moved == len;
}
// Keystream XOR from counter block ctr. inc32: only the low 32 bits count
// (GCM); otherwise the whole block is one big-endian counter (CTR).
static BOOL aesCounter(const uint8_t *key, size_t keyLen, const uint8_t ctr0[16], BOOL inc32, const uint8_t *in, uint8_t *out, size_t len) {
    if (!len) return YES;
    size_t blocks = (len + 15) / 16;
    uint8_t *ks = malloc(blocks * 16);
    if (!ks) return NO;
    uint8_t ctr[16]; memcpy(ctr, ctr0, 16);
    for (size_t i = 0; i < blocks; i++) {
        memcpy(ks + i * 16, ctr, 16);
        for (int j = 15; j >= (inc32 ? 12 : 0); j--) if (++ctr[j]) break;
    }
    BOOL ok = aesEcb(key, keyLen, ks, ks, blocks * 16);
    if (ok) for (size_t i = 0; i < len; i++) out[i] = in[i] ^ ks[i];
    free(ks);
    return ok;
}
// GF(2^128) multiply, NIST SP 800-38D algorithm 1 (bit-serial; fine for the
// small payloads Claude Code seals).
static void gfMul(uint8_t x[16], const uint8_t h[16]) {
    uint64_t zh = 0, zl = 0, vh = 0, vl = 0;
    for (int i = 0; i < 8; i++) { vh = vh << 8 | h[i]; vl = vl << 8 | h[8 + i]; }
    for (int i = 0; i < 128; i++) {
        if (x[i >> 3] & (0x80 >> (i & 7))) { zh ^= vh; zl ^= vl; }
        BOOL lsb = vl & 1;
        vl = vl >> 1 | vh << 63; vh >>= 1;
        if (lsb) vh ^= 0xe100000000000000ULL;
    }
    for (int i = 0; i < 8; i++) { x[i] = zh >> (56 - 8 * i); x[8 + i] = zl >> (56 - 8 * i); }
}
static void ghashUpdate(uint8_t y[16], const uint8_t h[16], const uint8_t *data, size_t len) {
    for (size_t off = 0; off < len; off += 16) {
        size_t n = MIN((size_t)16, len - off);
        for (size_t i = 0; i < n; i++) y[i] ^= data[off + i];
        gfMul(y, h);
    }
}
static void ghashLengths(uint8_t y[16], const uint8_t h[16], uint64_t aBytes, uint64_t cBytes) {
    uint8_t b[16];
    for (int i = 0; i < 8; i++) { b[i] = (aBytes * 8) >> (56 - 8 * i); b[8 + i] = (cBytes * 8) >> (56 - 8 * i); }
    ghashUpdate(y, h, b, 16);
}
static void throwJS(NSString *message, NSString *code) {
    JSContext *ctx = JSContext.currentContext;
    JSValue *e = [JSValue valueWithNewErrorFromMessage:message inContext:ctx];
    if (code) e[@"code"] = code;
    ctx.exception = e;
}

- (void)installCipher:(JSValue *)host {
    // cipher(mode, encrypt, key, iv, data, padding) -> ArrayBuffer; mode ecb|cbc|ctr.
    host[@"cipher"] = ^JSValue *(NSString *mode, BOOL encrypt, JSValue *keyValue, JSValue *ivValue, JSValue *dataValue, BOOL padding) {
        Bytes key = bytesOf(keyValue), iv = bytesOf(ivValue), data = bytesOf(dataValue);
        if (key.length != 16 && key.length != 24 && key.length != 32) { throwJS(@"Invalid key length", @"ERR_CRYPTO_INVALID_KEYLEN"); return nil; }
        BOOL ecb = [mode isEqual:@"ecb"];
        if (!ecb && iv.length != 16) { throwJS(@"Invalid initialization vector", @"ERR_CRYPTO_INVALID_IV"); return nil; }
        if ([mode isEqual:@"ctr"]) {
            uint8_t *out = malloc(data.length ? data.length : 1);
            if (!aesCounter(key.bytes, key.length, iv.bytes, NO, data.bytes, out, data.length)) { free(out); throwJS(@"AES-CTR failed", nil); return nil; }
            return arrayBufferAdopt(JSContext.currentContext, out, data.length);
        }
        CCOptions options = (ecb ? kCCOptionECBMode : 0) | (padding ? kCCOptionPKCS7Padding : 0);
        size_t cap = data.length + 16, moved = 0;
        uint8_t *out = malloc(cap);
        CCCryptorStatus st = CCCrypt(encrypt ? kCCEncrypt : kCCDecrypt, kCCAlgorithmAES, options, key.bytes, key.length,
                                     ecb ? NULL : iv.bytes, data.bytes, data.length, out, cap, &moved);
        if (st != kCCSuccess) {
            free(out);
            if (st == kCCAlignmentError) throwJS(encrypt || !padding ? @"data not multiple of block length" : @"wrong final block length", @"ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH");
            else throwJS(@"bad decrypt", @"ERR_OSSL_BAD_DECRYPT");
            return nil;
        }
        return arrayBufferAdopt(JSContext.currentContext, out, moved);
    };
    // gcm(encrypt, key, iv, aad, data, tag, tagLength) -> [ArrayBuffer out, ArrayBuffer tag]
    // Decrypt checks tag (constant time) and throws Node's message on mismatch.
    host[@"gcm"] = ^NSArray *(BOOL encrypt, JSValue *keyValue, JSValue *ivValue, JSValue *aadValue, JSValue *dataValue, JSValue *tagValue, int tagLength) {
        JSContext *ctx = JSContext.currentContext;
        Bytes key = bytesOf(keyValue), iv = bytesOf(ivValue), aad = bytesOf(aadValue), data = bytesOf(dataValue), tagIn = bytesOf(tagValue);
        if (key.length != 16 && key.length != 24 && key.length != 32) { throwJS(@"Invalid key length", @"ERR_CRYPTO_INVALID_KEYLEN"); return nil; }
        if (!iv.length) { throwJS(@"Invalid initialization vector", @"ERR_CRYPTO_INVALID_IV"); return nil; }
        if (tagLength < 4 || tagLength > 16) { throwJS(@"Invalid authentication tag length", @"ERR_CRYPTO_INVALID_AUTH_TAG"); return nil; }
        uint8_t zero[16] = {0}, h[16], j0[16], y[16] = {0}, ek[16];
        if (!aesEcb(key.bytes, key.length, zero, h, 16)) { throwJS(@"AES-GCM failed", nil); return nil; }
        if (iv.length == 12) { memcpy(j0, iv.bytes, 12); j0[12] = j0[13] = j0[14] = 0; j0[15] = 1; }
        else { memset(j0, 0, 16); ghashUpdate(j0, h, iv.bytes, iv.length); ghashLengths(j0, h, 0, iv.length); }
        uint8_t c1[16]; memcpy(c1, j0, 16);
        for (int j = 15; j >= 12; j--) if (++c1[j]) break;
        uint8_t *out = malloc(data.length ? data.length : 1);
        if (!aesCounter(key.bytes, key.length, c1, YES, data.bytes, out, data.length) || !aesEcb(key.bytes, key.length, j0, ek, 16)) {
            free(out); throwJS(@"AES-GCM failed", nil); return nil;
        }
        ghashUpdate(y, h, aad.bytes, aad.length);
        ghashUpdate(y, h, encrypt ? out : data.bytes, data.length);
        ghashLengths(y, h, aad.length, data.length);
        for (int i = 0; i < 16; i++) y[i] ^= ek[i];
        if (!encrypt) {
            uint8_t diff = tagIn.length == (size_t)tagLength ? 0 : 1;
            for (int i = 0; i < tagLength && i < (int)tagIn.length; i++) diff |= y[i] ^ tagIn.bytes[i];
            if (diff) { free(out); throwJS(@"Unsupported state or unable to authenticate data", @"ERR_CRYPTO_INVALID_AUTH_TAG"); return nil; }
        }
        return @[arrayBufferAdopt(ctx, out, data.length), arrayBuffer(ctx, y, tagLength)];
    };
}

// Asymmetric keys for crypto.sign/verify, generateKeyPair, X509Certificate
// and WebCrypto (js/crypto.js does the ASN.1/PEM/JWK work). Keys cross the
// bridge in SecKey's external form: RSA as PKCS#1 DER, EC as X9.63
// (04|X|Y[|D]). kind: "rsa" | "ec".
static SecKeyRef secKeyFrom(NSString *kind, BOOL priv, Bytes raw, NSString **why) {
    BOOL ec = [kind isEqual:@"ec"];
    NSMutableDictionary *attrs = [@{(id)kSecAttrKeyType: ec ? (id)kSecAttrKeyTypeECSECPrimeRandom : (id)kSecAttrKeyTypeRSA,
                                    (id)kSecAttrKeyClass: priv ? (id)kSecAttrKeyClassPrivate : (id)kSecAttrKeyClassPublic} mutableCopy];
    if (ec) {
        size_t n = raw.length; // 1 + 2c (public) or 1 + 3c (private)
        size_t c = priv ? (n - 1) / 3 : (n - 1) / 2;
        attrs[(id)kSecAttrKeySizeInBits] = @(c == 66 ? 521 : c * 8);
    }
    CFErrorRef err = NULL;
    SecKeyRef key = SecKeyCreateWithData((__bridge CFDataRef)[NSData dataWithBytes:raw.bytes length:raw.length], (__bridge CFDictionaryRef)attrs, &err);
    if (!key && why) *why = err ? ((__bridge_transfer NSError *)err).localizedDescription : @"invalid key";
    else if (err) CFRelease(err);
    return key;
}
static SecKeyAlgorithm secAlgorithm(NSString *name) {
    static NSDictionary *map;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        map = @{
            @"rsa-pkcs1-sha1": (__bridge id)kSecKeyAlgorithmRSASignatureMessagePKCS1v15SHA1,
            @"rsa-pkcs1-sha224": (__bridge id)kSecKeyAlgorithmRSASignatureMessagePKCS1v15SHA224,
            @"rsa-pkcs1-sha256": (__bridge id)kSecKeyAlgorithmRSASignatureMessagePKCS1v15SHA256,
            @"rsa-pkcs1-sha384": (__bridge id)kSecKeyAlgorithmRSASignatureMessagePKCS1v15SHA384,
            @"rsa-pkcs1-sha512": (__bridge id)kSecKeyAlgorithmRSASignatureMessagePKCS1v15SHA512,
            @"rsa-pss-sha1": (__bridge id)kSecKeyAlgorithmRSASignatureMessagePSSSHA1,
            @"rsa-pss-sha224": (__bridge id)kSecKeyAlgorithmRSASignatureMessagePSSSHA224,
            @"rsa-pss-sha256": (__bridge id)kSecKeyAlgorithmRSASignatureMessagePSSSHA256,
            @"rsa-pss-sha384": (__bridge id)kSecKeyAlgorithmRSASignatureMessagePSSSHA384,
            @"rsa-pss-sha512": (__bridge id)kSecKeyAlgorithmRSASignatureMessagePSSSHA512,
            @"ecdsa-sha1": (__bridge id)kSecKeyAlgorithmECDSASignatureMessageX962SHA1,
            @"ecdsa-sha224": (__bridge id)kSecKeyAlgorithmECDSASignatureMessageX962SHA224,
            @"ecdsa-sha256": (__bridge id)kSecKeyAlgorithmECDSASignatureMessageX962SHA256,
            @"ecdsa-sha384": (__bridge id)kSecKeyAlgorithmECDSASignatureMessageX962SHA384,
            @"ecdsa-sha512": (__bridge id)kSecKeyAlgorithmECDSASignatureMessageX962SHA512,
            @"rsa-oaep-sha1": (__bridge id)kSecKeyAlgorithmRSAEncryptionOAEPSHA1,
            @"rsa-oaep-sha256": (__bridge id)kSecKeyAlgorithmRSAEncryptionOAEPSHA256,
            @"rsa-oaep-sha384": (__bridge id)kSecKeyAlgorithmRSAEncryptionOAEPSHA384,
            @"rsa-oaep-sha512": (__bridge id)kSecKeyAlgorithmRSAEncryptionOAEPSHA512,
            @"rsa-pkcs1-encrypt": (__bridge id)kSecKeyAlgorithmRSAEncryptionPKCS1,
        };
    });
    return (__bridge SecKeyAlgorithm)map[name];
}

- (void)installKeys:(JSValue *)host {
    // pkSign(kind, privRaw, alg, data) -> ArrayBuffer (ECDSA: DER)
    host[@"pkSign"] = ^JSValue *(NSString *kind, JSValue *keyValue, NSString *alg, JSValue *dataValue) {
        Bytes raw = bytesOf(keyValue), data = bytesOf(dataValue);
        SecKeyAlgorithm a = secAlgorithm(alg);
        if (!a) { throwJS([@"Unsupported signature algorithm: " stringByAppendingString:alg], @"ERR_CRYPTO_INVALID_DIGEST"); return nil; }
        NSString *why = nil;
        SecKeyRef key = secKeyFrom(kind, YES, raw, &why);
        if (!key) { throwJS([@"Invalid private key: " stringByAppendingString:why], @"ERR_OSSL_UNSUPPORTED"); return nil; }
        CFErrorRef err = NULL;
        NSData *sig = (__bridge_transfer NSData *)SecKeyCreateSignature(key, a, (__bridge CFDataRef)[NSData dataWithBytes:data.bytes length:data.length], &err);
        CFRelease(key);
        if (!sig) { throwJS(err ? ((__bridge_transfer NSError *)err).localizedDescription : @"sign failed", nil); return nil; }
        return arrayBuffer(JSContext.currentContext, sig.bytes, sig.length);
    };
    // pkVerify(kind, pubRaw, alg, data, sig) -> bool
    host[@"pkVerify"] = ^BOOL(NSString *kind, JSValue *keyValue, NSString *alg, JSValue *dataValue, JSValue *sigValue) {
        Bytes raw = bytesOf(keyValue), data = bytesOf(dataValue), sig = bytesOf(sigValue);
        SecKeyAlgorithm a = secAlgorithm(alg);
        if (!a) { throwJS([@"Unsupported signature algorithm: " stringByAppendingString:alg], @"ERR_CRYPTO_INVALID_DIGEST"); return NO; }
        NSString *why = nil;
        SecKeyRef key = secKeyFrom(kind, NO, raw, &why);
        if (!key) { throwJS([@"Invalid public key: " stringByAppendingString:why], @"ERR_OSSL_UNSUPPORTED"); return NO; }
        CFErrorRef err = NULL;
        BOOL ok = SecKeyVerifySignature(key, a, (__bridge CFDataRef)[NSData dataWithBytes:data.bytes length:data.length],
                                        (__bridge CFDataRef)[NSData dataWithBytes:sig.bytes length:sig.length], &err);
        if (err) CFRelease(err);
        CFRelease(key);
        return ok;
    };
    // pkCrypt(kind, priv, raw, alg, data, encrypt) -> ArrayBuffer (RSA encryption)
    host[@"pkCrypt"] = ^JSValue *(NSString *kind, BOOL priv, JSValue *keyValue, NSString *alg, JSValue *dataValue, BOOL encrypt) {
        Bytes raw = bytesOf(keyValue), data = bytesOf(dataValue);
        SecKeyAlgorithm a = secAlgorithm(alg);
        if (!a) { throwJS([@"Unsupported encryption algorithm: " stringByAppendingString:alg], nil); return nil; }
        NSString *why = nil;
        SecKeyRef key = secKeyFrom(kind, priv, raw, &why);
        if (!key) { throwJS([@"Invalid key: " stringByAppendingString:why], @"ERR_OSSL_UNSUPPORTED"); return nil; }
        CFErrorRef err = NULL;
        NSData *in = [NSData dataWithBytes:data.bytes length:data.length];
        NSData *out = (__bridge_transfer NSData *)(encrypt ? SecKeyCreateEncryptedData(key, a, (__bridge CFDataRef)in, &err)
                                                           : SecKeyCreateDecryptedData(key, a, (__bridge CFDataRef)in, &err));
        CFRelease(key);
        if (!out) { throwJS(err ? ((__bridge_transfer NSError *)err).localizedDescription : @"RSA operation failed", @"ERR_OSSL_RSA_OAEP_DECODING_ERROR"); return nil; }
        return arrayBuffer(JSContext.currentContext, out.bytes, out.length);
    };
    // pkGenerate(kind, bits) -> [privRaw, pubRaw]
    host[@"pkGenerate"] = ^NSArray *(NSString *kind, int bits) {
        JSContext *ctx = JSContext.currentContext;
        BOOL ec = [kind isEqual:@"ec"];
        NSDictionary *attrs = @{(id)kSecAttrKeyType: ec ? (id)kSecAttrKeyTypeECSECPrimeRandom : (id)kSecAttrKeyTypeRSA,
                                (id)kSecAttrKeySizeInBits: @(bits)};
        CFErrorRef err = NULL;
        SecKeyRef key = SecKeyCreateRandomKey((__bridge CFDictionaryRef)attrs, &err);
        if (!key) { throwJS(err ? ((__bridge_transfer NSError *)err).localizedDescription : @"key generation failed", nil); return nil; }
        SecKeyRef pub = SecKeyCopyPublicKey(key);
        NSData *a = (__bridge_transfer NSData *)SecKeyCopyExternalRepresentation(key, NULL);
        NSData *b = pub ? (__bridge_transfer NSData *)SecKeyCopyExternalRepresentation(pub, NULL) : nil;
        if (pub) CFRelease(pub);
        CFRelease(key);
        if (!a || !b) { throwJS(@"key export failed", nil); return nil; }
        return @[arrayBuffer(ctx, a.bytes, a.length), arrayBuffer(ctx, b.bytes, b.length)];
    };
    // ecdh(privRaw, peerPubRaw) -> shared secret (X coordinate)
    host[@"ecdh"] = ^JSValue *(JSValue *privValue, JSValue *pubValue) {
        Bytes priv = bytesOf(privValue), pub = bytesOf(pubValue);
        NSString *why = nil;
        SecKeyRef k = secKeyFrom(@"ec", YES, priv, &why), p = k ? secKeyFrom(@"ec", NO, pub, &why) : NULL;
        if (!k || !p) { if (k) CFRelease(k); throwJS([@"Invalid EC key: " stringByAppendingString:why ?: @""], nil); return nil; }
        CFErrorRef err = NULL;
        NSData *out = (__bridge_transfer NSData *)SecKeyCopyKeyExchangeResult(k, kSecKeyAlgorithmECDHKeyExchangeStandard, p, (__bridge CFDictionaryRef)@{}, &err);
        CFRelease(k); CFRelease(p);
        if (!out) { throwJS(err ? ((__bridge_transfer NSError *)err).localizedDescription : @"ECDH failed", nil); return nil; }
        return arrayBuffer(JSContext.currentContext, out.bytes, out.length);
    };
    // pbkdf2(digest, password, salt, iterations, length) -> ArrayBuffer
    host[@"pbkdf2"] = ^JSValue *(NSString *digest, JSValue *passValue, JSValue *saltValue, double iterations, int length) {
        Bytes pass = bytesOf(passValue), salt = bytesOf(saltValue);
        NSString *d = [digest.lowercaseString stringByReplacingOccurrencesOfString:@"-" withString:@""];
        CCPseudoRandomAlgorithm prf = [d isEqual:@"sha1"] ? kCCPRFHmacAlgSHA1 : [d isEqual:@"sha224"] ? kCCPRFHmacAlgSHA224 :
            [d isEqual:@"sha256"] ? kCCPRFHmacAlgSHA256 : [d isEqual:@"sha384"] ? kCCPRFHmacAlgSHA384 : [d isEqual:@"sha512"] ? kCCPRFHmacAlgSHA512 : 0;
        if (!prf) { throwJS([@"Invalid digest: " stringByAppendingString:digest], @"ERR_CRYPTO_INVALID_DIGEST"); return nil; }
        if (length < 0 || iterations < 1) { throwJS(@"Invalid pbkdf2 parameters", @"ERR_OUT_OF_RANGE"); return nil; }
        uint8_t *out = malloc(length ? length : 1);
        if (CCKeyDerivationPBKDF(kCCPBKDF2, (const char *)pass.bytes, pass.length, salt.bytes, salt.length, prf, (unsigned)iterations, out, length) != kCCSuccess) {
            free(out); throwJS(@"pbkdf2 failed", nil); return nil;
        }
        return arrayBufferAdopt(JSContext.currentContext, out, length);
    };
}

#pragma mark watch

// Every Claude run in the app (the terminal's, an agent in an app's split
// pane, ...) is a host in this one process, and each recursive fs.watch of
// the checkout holds an fd per directory. Two runs over berry-os (~1300
// directories) used up the process's descriptors: EMFILE for every open,
// spawn and dup, the app's own included. So the watches share one cap,
// kept well under the fd limit, and the limit is raised at load.
#define WATCH_FD_CAP 1024
static atomic_int gWatchFds;

__attribute__((constructor)) static void raiseFdLimit(void) {
    struct rlimit rl;
    if (getrlimit(RLIMIT_NOFILE, &rl) != 0) return;
    rlim_t want = rl.rlim_max == RLIM_INFINITY || rl.rlim_max > OPEN_MAX ? OPEN_MAX : rl.rlim_max;
    if (rl.rlim_cur < want) { rl.rlim_cur = want; setrlimit(RLIMIT_NOFILE, &rl); }
}

// fs.watch backend: a vnode dispatch source per watched path (file or
// directory). Events post DISPATCH_VNODE_* flags to the JS loop; the JS side
// (node.js) turns them into Node's 'change'/'rename' events and, for
// directories, diffs the listing to name the entry. Directories report entry
// changes only (kqueue semantics), so node.js also watches the regular files
// inside a watched directory, up to a budget.
- (void)installWatch:(JSValue *)host {
    __weak BerrryClaudeHost *weakSelf = self;
    _watches = [NSMutableDictionary dictionary];
    // -> [0, id] or [errno, 0, code, message]
    host[@"watchStart"] = ^NSArray *(NSString *path) {
        BerrryClaudeHost *s = weakSelf;
        if (atomic_fetch_add(&gWatchFds, 1) >= WATCH_FD_CAP) {
            atomic_fetch_sub(&gWatchFds, 1);
            return @[@(EMFILE), @0, @"EMFILE", @"fs.watch: the app's watch budget is used up"];
        }
        int fd = open(FS(path), O_EVTONLY | O_CLOEXEC);
        if (fd < 0) { int e = errno; atomic_fetch_sub(&gWatchFds, 1); return @[@(e), @0, @(errnoName(e)), @(strerror(e))]; }
        dispatch_source_t src = dispatch_source_create(DISPATCH_SOURCE_TYPE_VNODE, fd,
            DISPATCH_VNODE_DELETE | DISPATCH_VNODE_WRITE | DISPATCH_VNODE_EXTEND | DISPATCH_VNODE_ATTRIB |
            DISPATCH_VNODE_LINK | DISPATCH_VNODE_RENAME | DISPATCH_VNODE_REVOKE,
            dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
        if (!src) { close(fd); atomic_fetch_sub(&gWatchFds, 1); return @[@(ENOMEM), @0, @"ENOMEM", @(strerror(ENOMEM))]; }
        int ident = ++s->_nextWatchId;
        // The handler holds the source; cancelling (watchClose / host exit)
        // releases the handler and so breaks the cycle.
        dispatch_source_t me = src;
        dispatch_source_set_event_handler(src, ^{
            unsigned long flags = dispatch_source_get_data(me);
            BerrryClaudeHost *h = weakSelf;
            if (flags && h) [h post:^{ [h emit:@"watch" id:@(ident) args:@[@(flags)]]; }];
        });
        dispatch_source_set_cancel_handler(src, ^{ close(fd); atomic_fetch_sub(&gWatchFds, 1); });
        s->_watches[@(ident)] = src;
        dispatch_resume(src);
        return @[@0, @(ident)];
    };
    host[@"watchClose"] = ^(int ident) {
        BerrryClaudeHost *s = weakSelf;
        dispatch_source_t src = s->_watches[@(ident)];
        if (!src) return;
        [s->_watches removeObjectForKey:@(ident)];
        dispatch_source_cancel(src);
    };
}

// zlib: one-shot only; the JS layer turns streams into buffered transforms.
// kind: 0 inflate(zlib), 1 deflate(zlib), 2 gunzip, 3 gzip, 4 inflateRaw, 5 deflateRaw, 6 unzip(auto)
// 7 brotli decompress, 8 brotli compress.
static NSData *zlibRun(int kind, const uint8_t *in, size_t len, int *err) {
    *err = 0;
    if (kind == 7 || kind == 8) {
        size_t cap = kind == 7 ? MAX(len * 8, (size_t)65536) : len + 1024;
        for (int attempt = 0; attempt < 8; attempt++, cap *= 4) {
            uint8_t *out = malloc(cap);
            size_t n = kind == 7 ? compression_decode_buffer(out, cap, in, len, NULL, COMPRESSION_BROTLI)
                                 : compression_encode_buffer(out, cap, in, len, NULL, COMPRESSION_BROTLI);
            if (n > 0 && n < cap) return [NSData dataWithBytesNoCopy:out length:n freeWhenDone:YES];
            free(out);
            if (kind == 8 && n == 0) break;
        }
        *err = Z_DATA_ERROR; return nil;
    }
    z_stream z; memset(&z, 0, sizeof z);
    int windowBits = kind <= 1 ? 15 : kind <= 3 ? 31 : kind <= 5 ? -15 : 47;
    int r = (kind == 1 || kind == 3 || kind == 5) ? deflateInit2(&z, Z_DEFAULT_COMPRESSION, Z_DEFLATED, windowBits, 8, Z_DEFAULT_STRATEGY)
                                                   : inflateInit2(&z, windowBits);
    if (r != Z_OK) { *err = r; return nil; }
    BOOL deflating = (kind == 1 || kind == 3 || kind == 5);
    NSMutableData *out = [NSMutableData dataWithLength:MAX(len * 2, (size_t)16384)];
    z.next_in = (Bytef *)in; z.avail_in = (uInt)len;
    for (;;) {
        if (z.total_out >= out.length) out.length *= 2;
        z.next_out = (Bytef *)out.mutableBytes + z.total_out; z.avail_out = (uInt)(out.length - z.total_out);
        r = deflating ? deflate(&z, Z_FINISH) : inflate(&z, Z_FINISH);
        if (r == Z_STREAM_END) break;
        if (r == Z_BUF_ERROR && z.avail_in == 0 && !deflating) { r = Z_DATA_ERROR; break; }
        if (r != Z_OK && r != Z_BUF_ERROR) break;
    }
    out.length = z.total_out;
    if (deflating) deflateEnd(&z); else inflateEnd(&z);
    if (r != Z_STREAM_END) { *err = r; return nil; }
    return out;
}

- (void)installZlib:(JSValue *)host {
    host[@"zlib"] = ^JSValue *(int kind, JSValue *data) {
        Bytes b = bytesOf(data); int err;
        NSData *out = zlibRun(kind, b.bytes, b.length, &err);
        if (!out) {
            JSValue *e = [JSValue valueWithNewErrorFromMessage:[NSString stringWithFormat:@"zlib error %d", err] inContext:JSContext.currentContext];
            e[@"code"] = err == Z_DATA_ERROR ? @"Z_DATA_ERROR" : @"Z_BUF_ERROR"; e[@"errno"] = @(err);
            JSContext.currentContext.exception = e; return nil;
        }
        return arrayBuffer(JSContext.currentContext, out.bytes, out.length);
    };
}

- (void)installFetch:(JSValue *)host {
    __weak BerrryClaudeHost *weakSelf = self;
    host[@"fetchStart"] = ^(int fid, NSString *url, NSString *method, NSArray *headers, JSValue *body, NSString *redirect, double timeoutMs) {
        BerrryClaudeHost *s = weakSelf;
        NSURL *u = [NSURL URLWithString:url];
        if (!u) { [s post:^{ [s emit:@"fetch" id:@(fid) args:@[@"error", [@"Invalid URL: " stringByAppendingString:url], @(-1000)]]; }]; return; }
        NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:u];
        req.HTTPMethod = method;
        req.timeoutInterval = timeoutMs > 0 ? timeoutMs / 1000.0 : 600;
        for (NSUInteger i = 0; i + 1 < headers.count; i += 2) [req addValue:headers[i + 1] forHTTPHeaderField:headers[i]];
        if (body && !body.isUndefined && !body.isNull) {
            Bytes b = bytesOf(body);
            req.HTTPBody = [NSData dataWithBytes:b.bytes length:b.length];
        }
        if (!s->_session) {
            s->_fetchDelegate = [BerrryClaudeFetchDelegate new];
            s->_fetchDelegate.host = s;
            s->_fetchDelegate.ids = [NSMutableDictionary dictionary];
            s->_fetchDelegate.redirectModes = [NSMutableDictionary dictionary];
            NSURLSessionConfiguration *cfg = NSURLSessionConfiguration.ephemeralSessionConfiguration;
            cfg.HTTPCookieStorage = nil; cfg.URLCache = nil;
            cfg.timeoutIntervalForResource = 3600;
            NSOperationQueue *q = [NSOperationQueue new]; q.maxConcurrentOperationCount = 1;
            s->_session = [NSURLSession sessionWithConfiguration:cfg delegate:s->_fetchDelegate delegateQueue:q];
        }
        NSURLSessionDataTask *task = [s->_session dataTaskWithRequest:req];
        @synchronized (s->_fetchDelegate) {
            s->_fetchDelegate.ids[@(task.taskIdentifier)] = @(fid);
            s->_fetchDelegate.redirectModes[@(task.taskIdentifier)] = redirect ?: @"follow";
        }
        s->_fetches[@(fid)] = task;
        [s retain_];
        [task resume];
    };
    host[@"fetchAbort"] = ^(int fid) {
        BerrryClaudeHost *s = weakSelf;
        [s->_fetches[@(fid)] cancel];
    };
}

#pragma mark child processes

- (void)installChildren:(JSValue *)host {
    __weak BerrryClaudeHost *weakSelf = self;
    // Returns 0 or an errno. Events: stdout/stderr data (null = EOF), exit.
    host[@"spawn"] = ^int(int number, NSArray<NSString *> *argv, NSString *cwd, NSArray<NSString *> *env) {
        BerrryClaudeHost *s = weakSelf;
        if (!s->_processAPI.start) return ENOSYS;
        NSUInteger argc = argv.count;
        const char **cargv = calloc(argc + 1, sizeof(char *));
        const char **cenv = calloc(env.count + 1, sizeof(char *));
        for (NSUInteger i = 0; i < argc; i++) cargv[i] = argv[i].UTF8String;
        for (NSUInteger i = 0; i < env.count; i++) cenv[i] = env[i].UTF8String;
        BerrryProcess p;
        int r = s->_processAPI.start((int)argc, cargv, cenv, FS(cwd), &p);
        free(cargv); free(cenv);
        if (r) return r;
        BerrryClaudeChild *child = [BerrryClaudeChild new];
        child.process = p; child.number = number; child.openStreams = 2;
        child.label = [argv componentsJoinedByString:@" "];
        s->_children[@(number)] = child;
        [s retain_];
        [s readChild:child fd:p.output_fd stream:@"stdout"];
        [s readChild:child fd:p.error_fd stream:@"stderr"];
        return 0;
    };
    host[@"childWrite"] = ^int(int number, JSValue *data) {
        BerrryClaudeHost *s = weakSelf;
        BerrryClaudeChild *c = s->_children[@(number)];
        if (!c || c.process.input_fd < 0) return EPIPE;
        Bytes b = bytesOf(data);
        size_t off = 0;
        while (off < b.length) {
            ssize_t n = write(c.process.input_fd, b.bytes + off, b.length - off);
            if (n < 0) { if (errno == EINTR) continue; return errno; }
            off += n;
        }
        return 0;
    };
    host[@"childCloseStdin"] = ^(int number) {
        BerrryClaudeHost *s = weakSelf;
        BerrryClaudeChild *c = s->_children[@(number)];
        if (c && c.process.input_fd >= 0) { BerrryProcess p = c.process; close(p.input_fd); p.input_fd = -1; c.process = p; }
    };
    host[@"childKill"] = ^(int number) {
        BerrryClaudeHost *s = weakSelf;
        BerrryClaudeChild *c = s->_children[@(number)];
        if (c && s->_processAPI.cancel) s->_processAPI.cancel(c.process.id);
    };
    // Synchronous run: [status, stdoutAB, stderrAB] or errno number.
    host[@"spawnSync"] = ^JSValue *(NSArray<NSString *> *argv, NSString *cwd, NSArray<NSString *> *env, JSValue *input, double timeoutMs) {
        BerrryClaudeHost *s = weakSelf;
        JSContext *ctx = JSContext.currentContext;
        if (!s->_processAPI.start) return [JSValue valueWithInt32:ENOSYS inContext:ctx];
        NSUInteger argc = argv.count;
        const char **cargv = calloc(argc + 1, sizeof(char *));
        const char **cenv = calloc(env.count + 1, sizeof(char *));
        for (NSUInteger i = 0; i < argc; i++) cargv[i] = argv[i].UTF8String;
        for (NSUInteger i = 0; i < env.count; i++) cenv[i] = env[i].UTF8String;
        BerrryProcess p;
        int r = s->_processAPI.start((int)argc, cargv, cenv, FS(cwd), &p);
        free(cargv); free(cenv);
        if (r) return [JSValue valueWithInt32:r inContext:ctx];
        Bytes in = bytesOf(input);
        NSData *inputData = in.length ? [NSData dataWithBytes:in.bytes length:in.length] : nil;
        int inFd = p.input_fd;
        dispatch_group_t g = dispatch_group_create();
        dispatch_group_async(g, dispatch_get_global_queue(0, 0), ^{
            if (inputData) { size_t off = 0; while (off < inputData.length) { ssize_t n = write(inFd, (const uint8_t *)inputData.bytes + off, inputData.length - off); if (n <= 0) { if (n < 0 && errno == EINTR) continue; break; } off += n; } }
            close(inFd);
        });
        __block NSMutableData *outData = [NSMutableData data], *errData = [NSMutableData data];
        int outFd = p.output_fd, errFd = p.error_fd;
        dispatch_group_async(g, dispatch_get_global_queue(0, 0), ^{
            uint8_t buf[16384]; ssize_t n;
            while ((n = read(outFd, buf, sizeof buf)) != 0) { if (n < 0) { if (errno == EINTR) continue; break; } [outData appendBytes:buf length:n]; }
            close(outFd);
        });
        dispatch_group_async(g, dispatch_get_global_queue(0, 0), ^{
            uint8_t buf[16384]; ssize_t n;
            while ((n = read(errFd, buf, sizeof buf)) != 0) { if (n < 0) { if (errno == EINTR) continue; break; } [errData appendBytes:buf length:n]; }
            close(errFd);
        });
        // The timeout covers the streams and the exit, like node. Cancel ends
        // the streams, but a command can be stuck where it never checks for
        // it: give it 1 s more, then return like node (ETIMEDOUT, SIGTERM) and
        // leave the job to be reaped in the background.
        __block int status = 0;
        uint64_t jobId = p.id;
        BerrryProcessAPI api = s->_processAPI;
        dispatch_semaphore_t reaped = dispatch_semaphore_create(0);
        dispatch_async(dispatch_get_global_queue(0, 0), ^{
            dispatch_group_wait(g, DISPATCH_TIME_FOREVER);
            int st = 0; api.wait(jobId, &st); status = st;
            dispatch_semaphore_signal(reaped);
        });
        BOOL timedOut = dispatch_semaphore_wait(reaped, timeoutMs > 0 ? dispatch_time(DISPATCH_TIME_NOW, (int64_t)(timeoutMs * NSEC_PER_MSEC))
                                                                       : DISPATCH_TIME_FOREVER) != 0;
        if (timedOut) {
            if (api.cancel) api.cancel(jobId);
            if (dispatch_semaphore_wait(reaped, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)))
                return [JSValue valueWithObject:@[@(-1), arrayBuffer(ctx, NULL, 0), arrayBuffer(ctx, NULL, 0), @"abandoned"] inContext:ctx];
        }
        return [JSValue valueWithObject:@[@(status), arrayBuffer(ctx, outData.bytes, outData.length), arrayBuffer(ctx, errData.bytes, errData.length),
                                          timedOut ? @"timeout" : @""] inContext:ctx];
    };
}

// When Claude exits its children are cancelled, with 1 s to stop. A command
// still running after that keeps its resources (with ios_system's
// file coordinator, every later file command in the app waited for it), so
// CLAUDE_HOST_TRACE names it.
- (void)cancelChildren {
    NSArray<BerrryClaudeChild *> *children = _children.allValues;
    if (!children.count || !_processAPI.cancel) return;
    dispatch_group_t stopped = dispatch_group_create();
    NSMutableSet<NSNumber *> *done = [NSMutableSet set];
    BerrryProcessAPI api = _processAPI;
    for (BerrryClaudeChild *c in children) {
        api.cancel(c.process.id);
        dispatch_group_async(stopped, dispatch_get_global_queue(0, 0), ^{
            int status = 0;
            if (api.wait) api.wait(c.process.id, &status);
            @synchronized (done) { [done addObject:@(c.number)]; }
        });
    }
    if (dispatch_group_wait(stopped, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) && _environment[@"CLAUDE_HOST_TRACE"].length)
        for (BerrryClaudeChild *c in children) {
            BOOL finished;
            @synchronized (done) { finished = [done containsObject:@(c.number)]; }
            if (!finished) dprintf(_errors, "[claude-host] child still running 1 s after cancel: %.200s\n", c.label.UTF8String);
        }
}

- (void)readChild:(BerrryClaudeChild *)child fd:(int)fd stream:(NSString *)stream {
    __weak BerrryClaudeHost *weakSelf = self;
    NSThread *t = [[NSThread alloc] initWithBlock:^{
        uint8_t buf[65536];
        for (;;) {
            ssize_t n = read(fd, buf, sizeof buf);
            if (n < 0 && errno == EINTR) continue;
            BerrryClaudeHost *s = weakSelf;
            if (!s) break;
            NSData *d = n > 0 ? [NSData dataWithBytes:buf length:n] : nil;
            [s post:^{ [s emitData:@"child" id:@(child.number) kind:stream data:d]; }];
            if (n <= 0) break;
        }
        close(fd);
        BerrryClaudeHost *s = weakSelf;
        BOOL last;
        @synchronized (child) { child.openStreams--; last = child.openStreams == 0; }
        if (last && s) {
            int status = 0;
            if (s->_processAPI.wait) s->_processAPI.wait(child.process.id, &status);
            [s post:^{
                BerrryProcess p = child.process;
                if (p.input_fd >= 0) close(p.input_fd);
                [s->_children removeObjectForKey:@(child.number)];
                [s emit:@"child" id:@(child.number) args:@[@"exit", @(status)]];
                [s release_];
            }];
        }
    }];
    t.name = @"claude-child-reader";
    [t start];
}

#pragma mark loopback TCP

// Just enough of net.Server for local callbacks (Claude Code's OAuth login
// listens on 127.0.0.1:<random> for the browser redirect). Loopback only:
// a request for any other address is refused with EADDRNOTAVAIL, so the app
// never opens a port on the network. Unix-domain sockets listen and connect;
// TCP client sockets stay unsupported.
// Events (kind "net"): server id: ("connection", connId, address, port) and
// ("error", errno); connection id: ("data", ArrayBuffer | null at EOF).
// The accept/read thread that owns an fd is the only one that closes it,
// after taking the id out of _sockets under the lock; everyone else uses the
// fd only under that lock while it is still registered, so a closed fd
// number is never reused by mistake.
- (int)registerSocket:(int)fd {
    @synchronized (_sockets) { int ident = ++_nextSocketId; _sockets[@(ident)] = @(fd); return ident; }
}
- (BOOL)socket:(int)ident is:(int)fd {
    @synchronized (_sockets) { return [_sockets[@(ident)] isEqual:@(fd)]; }
}
- (void)forgetSocket:(int)ident fd:(int)fd {
    @synchronized (_sockets) { if ([_sockets[@(ident)] isEqual:@(fd)]) [_sockets removeObjectForKey:@(ident)]; }
}
- (void)closeAllSockets {
    @synchronized (_sockets) {
        for (NSNumber *fd in _sockets.allValues) shutdown(fd.intValue, SHUT_RDWR);
        [_sockets removeAllObjects];
        for (NSString *path in _unixPaths.allValues) unlink(FS(path));
        [_unixPaths removeAllObjects];
    }
}

static BOOL unixAddress(NSString *path, struct sockaddr_un *a, socklen_t *len) {
    memset(a, 0, sizeof *a);
    const char *p = FS(BerrryRealPath(path));
    size_t n = p ? strlen(p) : 0;
    if (!n || n >= sizeof a->sun_path) return NO;
    a->sun_family = AF_UNIX;
    memcpy(a->sun_path, p, n);
    *len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + n + 1);
    a->sun_len = (uint8_t)*len;
    return YES;
}

- (void)installNet:(JSValue *)host {
    __weak BerrryClaudeHost *weakSelf = self;
    // -> [errno, id, port]
    host[@"tcpListen"] = ^NSArray *(NSString *address, int port, int backlog) {
        BerrryClaudeHost *s = weakSelf;
        BOOL six = [address isEqual:@"::1"];
        BOOL loopback = !address.length || six || [address isEqual:@"127.0.0.1"] || [address isEqual:@"localhost"];
        if (!loopback || port < 0 || port > 65535) return @[@(EADDRNOTAVAIL), @0, @0];
        int fd = socket(six ? AF_INET6 : AF_INET, SOCK_STREAM, 0);
        if (fd < 0) return @[@(errno), @0, @0];
        fcntl(fd, F_SETFD, FD_CLOEXEC);
        int one = 1;
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
        struct sockaddr_storage ss; memset(&ss, 0, sizeof ss);
        socklen_t len;
        if (six) {
            struct sockaddr_in6 *a = (struct sockaddr_in6 *)&ss;
            a->sin6_family = AF_INET6; a->sin6_port = htons(port); a->sin6_addr = in6addr_loopback; len = sizeof *a;
        } else {
            struct sockaddr_in *a = (struct sockaddr_in *)&ss;
            a->sin_family = AF_INET; a->sin_port = htons(port); a->sin_addr.s_addr = htonl(INADDR_LOOPBACK); len = sizeof *a;
        }
        if (bind(fd, (struct sockaddr *)&ss, len) || listen(fd, backlog > 0 ? backlog : 16)) { int e = errno; close(fd); return @[@(e), @0, @0]; }
        len = sizeof ss;
        getsockname(fd, (struct sockaddr *)&ss, &len);
        int bound = six ? ntohs(((struct sockaddr_in6 *)&ss)->sin6_port) : ntohs(((struct sockaddr_in *)&ss)->sin_port);
        int ident = [s registerSocket:fd];
        [s acceptOn:ident fd:fd];
        return @[@0, @(ident), @(bound)];
    };
    // Unix-domain sockets (Claude Code's uds-messaging inbox, and peers
    // connecting to it). A path, so nothing reaches the network.
    // -> [errno, id]
    host[@"unixListen"] = ^NSArray *(NSString *path, int backlog) {
        BerrryClaudeHost *s = weakSelf;
        struct sockaddr_un a; socklen_t len;
        if (!unixAddress(path, &a, &len)) return @[@(ENAMETOOLONG), @0];
        int fd = socket(AF_UNIX, SOCK_STREAM, 0);
        if (fd < 0) return @[@(errno), @0];
        fcntl(fd, F_SETFD, FD_CLOEXEC);
        if (bind(fd, (struct sockaddr *)&a, len) || listen(fd, backlog > 0 ? backlog : 16)) { int e = errno; close(fd); return @[@(e), @0]; }
        int ident = [s registerSocket:fd];
        @synchronized (s->_sockets) { s->_unixPaths[@(ident)] = path; }
        [s acceptOn:ident fd:fd];
        return @[@0, @(ident)];
    };
    // Connecting to a local socket does not wait on anything remote: done
    // synchronously, then read like an accepted connection.
    host[@"unixConnect"] = ^NSArray *(NSString *path) {
        BerrryClaudeHost *s = weakSelf;
        struct sockaddr_un a; socklen_t len;
        if (!unixAddress(path, &a, &len)) return @[@(ENAMETOOLONG), @0];
        int fd = socket(AF_UNIX, SOCK_STREAM, 0);
        if (fd < 0) return @[@(errno), @0];
        fcntl(fd, F_SETFD, FD_CLOEXEC);
        int one = 1;
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
        int r;
        do r = connect(fd, (struct sockaddr *)&a, len); while (r && errno == EINTR);
        if (r) { int e = errno; close(fd); return @[@(e), @0]; }
        int ident = [s registerSocket:fd];
        [s readSocket:ident fd:fd];
        return @[@0, @(ident)];
    };
    host[@"tcpWrite"] = ^int(int ident, JSValue *data) {
        BerrryClaudeHost *s = weakSelf;
        Bytes b = bytesOf(data);
        @synchronized (s->_sockets) {
            NSNumber *n = s->_sockets[@(ident)];
            if (!n) return EBADF;
            int fd = n.intValue;
            size_t off = 0;
            while (off < b.length) {
                ssize_t w = write(fd, b.bytes + off, b.length - off);
                if (w < 0) {
                    if (errno == EINTR) continue;
                    if (errno == EAGAIN) { struct pollfd p = {fd, POLLOUT, 0}; poll(&p, 1, 1000); continue; }
                    return errno;
                }
                off += w;
            }
        }
        return 0;
    };
    host[@"tcpShutdown"] = ^(int ident) {
        BerrryClaudeHost *s = weakSelf;
        @synchronized (s->_sockets) { NSNumber *n = s->_sockets[@(ident)]; if (n) shutdown(n.intValue, SHUT_WR); }
    };
    // Unregister and wake the owning thread (a reader sees EOF; the accept
    // loop notices on its next poll tick), which then closes the fd.
    host[@"tcpClose"] = ^(int ident) {
        BerrryClaudeHost *s = weakSelf;
        @synchronized (s->_sockets) {
            NSNumber *n = s->_sockets[@(ident)];
            if (n) { shutdown(n.intValue, SHUT_RDWR); [s->_sockets removeObjectForKey:@(ident)]; }
            [s->_unixPaths removeObjectForKey:@(ident)];  // JS unlinks a closed server's path
        }
    };
}

- (void)acceptOn:(int)ident fd:(int)fd {
    __weak BerrryClaudeHost *weakSelf = self;
    NSThread *t = [[NSThread alloc] initWithBlock:^{
        for (;;) {
            BerrryClaudeHost *s = weakSelf;
            if (!s || ![s socket:ident is:fd]) break;
            s = nil;
            struct pollfd p = {fd, POLLIN, 0};
            int r = poll(&p, 1, 200);
            if (r < 0 && errno != EINTR) break;
            if (r <= 0) continue;
            struct sockaddr_storage ss; socklen_t len = sizeof ss;
            int c = accept(fd, (struct sockaddr *)&ss, &len);
            if (c < 0) { if (errno == EINTR || errno == EAGAIN || errno == ECONNABORTED) continue; break; }
            fcntl(c, F_SETFD, FD_CLOEXEC);
            int one = 1;
            setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
            char addr[INET6_ADDRSTRLEN] = "127.0.0.1"; int rport = 0;
            if (ss.ss_family == AF_UNIX) addr[0] = 0;
            else if (ss.ss_family == AF_INET6) { inet_ntop(AF_INET6, &((struct sockaddr_in6 *)&ss)->sin6_addr, addr, sizeof addr); rport = ntohs(((struct sockaddr_in6 *)&ss)->sin6_port); }
            else { inet_ntop(AF_INET, &((struct sockaddr_in *)&ss)->sin_addr, addr, sizeof addr); rport = ntohs(((struct sockaddr_in *)&ss)->sin_port); }
            s = weakSelf;
            if (!s) { close(c); break; }
            // Closed while this connection waited: refuse it rather than hand
            // it to a server that is gone (the client would hang).
            if (![s socket:ident is:fd]) { close(c); break; }
            int conn = [s registerSocket:c];
            NSString *address = @(addr);
            [s post:^{ [s emit:@"net" id:@(ident) args:@[@"connection", @(conn), address, @(rport)]]; }];
            [s readSocket:conn fd:c];
        }
        [weakSelf forgetSocket:ident fd:fd];
        close(fd);
    }];
    t.name = @"claude-net-accept";
    [t start];
}

- (void)readSocket:(int)ident fd:(int)fd {
    __weak BerrryClaudeHost *weakSelf = self;
    NSThread *t = [[NSThread alloc] initWithBlock:^{
        uint8_t buf[65536];
        for (;;) {
            ssize_t n = read(fd, buf, sizeof buf);
            if (n < 0 && errno == EINTR) continue;
            BerrryClaudeHost *s = weakSelf;
            if (!s) break;
            NSData *d = n > 0 ? [NSData dataWithBytes:buf length:n] : nil;
            [s post:^{ [s emitData:@"net" id:@(ident) kind:@"data" data:d]; }];
            if (n <= 0) break;
        }
        // EOF from the peer only ends its half (allowHalfOpen: the reply is
        // still written). Keep the fd until JS closes it; a peer that went
        // away makes those writes fail with EPIPE.
        for (BOOL open = YES; open; ) {
            BerrryClaudeHost *s = weakSelf;
            open = s && [s socket:ident is:fd];
            s = nil;
            if (open) usleep(200000);
        }
        [weakSelf forgetSocket:ident fd:fd];
        close(fd);
    }];
    t.name = @"claude-net-read";
    [t start];
}

#pragma mark module loading

- (void)installLoader:(JSValue *)host {
    __weak BerrryClaudeHost *weakSelf = self;
    // Compile a CommonJS module body into a function (exports, require, module, __filename, __dirname).
    host[@"compile"] = ^JSValue *(NSString *source, NSString *filename) {
        JSContext *ctx = JSContext.currentContext;
        NSString *wrapped = [NSString stringWithFormat:@"(function (exports, require, module, __filename, __dirname) {%@\n})", source];
        JSValue *fn = [ctx evaluateScript:wrapped withSourceURL:[NSURL fileURLWithPath:filename]];
        return fn;
    };
    // Same, straight from a file. For the 50+ MB flattened bundle: the bytes
    // go to JSC as one UTF-8 C string, so pure-ASCII source stays an 8-bit
    // JSC string (an NSString round trip makes a UTF-16 copy, ~2x the RSS).
    // compileFile(path, true): the file is a program (flatten --program): it
    // is evaluated (run) as is, and its completion value is returned.
    host[@"compileFile"] = ^JSValue *(NSString *path, JSValue *asProgram) {
        JSContext *ctx = JSContext.currentContext;
        BerrryClaudeHost *s = weakSelf;
        double t0 = nowMs();
        BOOL program = asProgram.isBoolean && asProgram.toBool;
        static const char prefix[] = "(function (exports, require, module, __filename, __dirname) {";
        static const char suffix[] = "\n})";
        // A bundle whose second line opens the wrapper is already `(function (...) {...})`.
        BOOL prewrapped = NO;
        {
            char head[512] = {0};
            int hfd = open(FS(path), O_RDONLY | O_CLOEXEC);
            ssize_t hn = hfd >= 0 ? pread(hfd, head, sizeof head - 1, 0) : -1;
            if (hfd >= 0) close(hfd);
            char *nl = hn > 0 ? strchr(head, '\n') : NULL;
            prewrapped = nl && !strncmp(nl + 1, prefix, sizeof prefix - 1);
        }
        if (program) prewrapped = YES; // no wrapper to add
        if (prewrapped && NSClassFromString(@"JSScript") && [ctx respondsToSelector:@selector(evaluateJSScript:)]) {
            // Prototype: the file already is `(function (...) {...})`; JSC maps it, no copy.
            NSError *error = nil;
            JSScript *script = [NSClassFromString(@"JSScript") scriptOfType:0 memoryMappedFromASCIIFile:[NSURL fileURLWithPath:BerrryRealPath(path)] withSourceURL:[NSURL fileURLWithPath:path]
                                                         andBytecodeCache:nil inVirtualMachine:ctx.virtualMachine error:&error];
            double t2 = nowMs();
            if (!script) { throwErrno(EIO, [NSString stringWithFormat:@"%@", error.userInfo], path); return nil; }
            JSValue *fn = [ctx evaluateJSScript:script];
            s->_bytecodeScript = script;
            s->_compileTimes = [@[@0, @(t2 - t0), @(nowMs() - t2), @NO] mutableCopy];
            return fn;
        }
        int fd = open(FS(path), O_RDONLY | O_CLOEXEC);
        if (fd < 0) { throwErrno(errno, @"open", path); return nil; }
        struct stat st;
        if (fstat(fd, &st) || st.st_size <= 0) { close(fd); throwErrno(EINVAL, @"read", path); return nil; }
        // A prewrapped bundle already carries the wrapper (no JSScript: evaluate it as is).
        size_t len = (size_t)st.st_size, pre = prewrapped ? 0 : sizeof prefix - 1, suf = prewrapped ? 0 : sizeof suffix - 1;
        char *buf = malloc(pre + len + suf + 1);
        if (!buf) { close(fd); throwErrno(ENOMEM, @"read", path); return nil; }
        memcpy(buf, prefix, pre);
        size_t got = 0;
        while (got < len) {
            ssize_t n = read(fd, buf + pre + got, len - got);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            got += n;
        }
        close(fd);
        double t1 = nowMs();
        if (got != len || memchr(buf + pre, 0, len)) { free(buf); throwErrno(EIO, @"read", path); return nil; }
        if (suf) memcpy(buf + pre + len, suffix, suf + 1); else buf[pre + len] = 0;
        JSStringRef source = JSStringCreateWithUTF8CString(buf);
        free(buf);
        double t2 = nowMs();
        JSStringRef url = JSStringCreateWithCFString((__bridge CFStringRef)[NSURL fileURLWithPath:path].absoluteString);
        JSValueRef exception = NULL;
        JSValueRef fn = JSEvaluateScript(ctx.JSGlobalContextRef, source, NULL, url, 1, &exception);
        JSStringRelease(source); JSStringRelease(url);
        s->_compileTimes = [@[@(t1 - t0), @(t2 - t1), @(nowMs() - t2), @NO] mutableCopy];
        if (exception) { ctx.exception = [JSValue valueWithJSValueRef:exception inContext:ctx]; return nil; }
        return [JSValue valueWithJSValueRef:fn inContext:ctx];
    };
    // Profiling: [read ms, string ms, evaluate ms, used bytecode cache] of the last compileFile.
    host[@"compileTimes"] = ^NSArray *{ BerrryClaudeHost *s = weakSelf; return s && s->_compileTimes ? s->_compileTimes : @[]; };
    host[@"hostDirectory"] = BerrryVirtualPath(_hostDirectory);
    host[@"scriptPath"] = BerrryVirtualPath(_scriptPath);
    host[@"report"] = ^(NSString *line) {
        BerrryClaudeHost *s = weakSelf;
        if (!s.reportTiming) return;
        NSString *text = [NSString stringWithFormat:@"[claude-host] %@ t=%.0fms rss=%ldMB\n", line, nowMs() - s->_startMs,residentBytes() >> 20];
        NSData *d = [text dataUsingEncoding:NSUTF8StringEncoding];
        write(s->_errors, d.bytes, d.length);
    };
}

#pragma mark run

- (int)run {
    @autoreleasepool {
        if (_directory.length) threadChdir(FS(_directory));
        _startMs = nowMs();
        _ctx = [JSContext new];
        _ctx.name = @"claude";
        __weak BerrryClaudeHost *weakSelf = self;
        // The JS layer catches errors in its own entry points (__hostEvent,
        // __hostLoop.tick) and routes them to process 'uncaughtException'; an
        // exception reaching native code is fatal.
        _ctx.exceptionHandler = ^(JSContext *ctx, JSValue *exception) {
            BerrryClaudeHost *s = weakSelf;
            // process.exit()'s unwind marker: the status is already set, and
            // it refuses to become a string.
            JSValue *marker = ctx[@"__hostProcessExit"];
            if (marker.isObject && [exception isInstanceOf:marker]) return;
            [s reportException:exception];
            [s->_condition lock]; if (!s->_exiting) { s->_exiting = YES; s->_exitCode = 1; } [s->_condition unlock];
        };
        JSValue *host = [JSValue valueWithNewObjectInContext:_ctx];
        [self installFS:host];
        [self installProcess:host];
        [self installCrypto:host];
        [self installCipher:host];
        [self installKeys:host];
        [self installZlib:host];
        [self installFetch:host];
        [self installChildren:host];
        [self installNet:host];
        [self installWatch:host];
        [self installLoader:host];
        host[@"argv"] = _arguments;
        host[@"startMs"] = @(_startMs);
        if (_environment[@"CLAUDE_HOST_PROFILE"].length) {
            _idleLog = [NSMutableArray array];
            host[@"idleLog"] = ^NSArray *{ BerrryClaudeHost *s = weakSelf; @synchronized (s->_idleLog) { return [s->_idleLog copy]; } };
        }
        if (_nodeMode) {
            // `node`: a plain script, process.argv = [execPath].concat(argv).
            host[@"nodeMode"] = @YES;
            host[@"execPath"] = _execPath ?: @"/usr/local/bin/node";
            if (_evalSource) {
                host[@"evalSource"] = _evalSource;
                host[@"evalName"] = _evalName ?: @"[eval]";
                host[@"evalPrint"] = @(_evalPrint);
            }
        }
        if (_warm) {
            host[@"warm"] = @YES;
            host[@"warmReady"] = ^{ BerrryClaudeHost *s = weakSelf; if (s.warmReady) s.warmReady(); };
        }
        host[@"env"] = BerrryVirtualEnvironment(_environment);
        _ctx[@"__host"] = host;
        NSString *bootPath = [_hostDirectory stringByAppendingPathComponent:@"js/bootstrap.js"];
        NSString *boot = [NSString stringWithContentsOfFile:bootPath encoding:NSUTF8StringEncoding error:nil];
        if (!boot) {
            dprintf(_errors, "claude: host files missing at %s\n", _hostDirectory.UTF8String);
            return 127;
        }
        [_ctx evaluateScript:boot withSourceURL:[NSURL fileURLWithPath:bootPath]];
        BerrrySetRejectionCallback setRejection = (BerrrySetRejectionCallback)dlsym(RTLD_DEFAULT, "JSGlobalContextSetUnhandledRejectionCallback");
        JSValue *onRejection = _ctx[@"__hostUnhandledRejection"];
        if (setRejection && onRejection.isObject)
            setRejection(_ctx.JSGlobalContextRef, (JSObjectRef)onRejection.JSValueRef, NULL);
        _dispatch = _ctx[@"__hostEvent"];
        _loop = _ctx[@"__hostLoop"];
        if (!_loop.isObject) { dprintf(_errors, "claude: bootstrap failed\n"); return 70; }
        [_loop invokeMethod:@"main" withArguments:@[]];
        [self loop];
        int code;
        [_condition lock]; code = _cancelled ? 130 : _exitCode; [_condition unlock];
        if (!_cancelled) {
            JSValue *final = [_loop invokeMethod:@"exit" withArguments:@[@(code)]];
            if (final.isNumber) code = final.toInt32;
        }
        [self cancelChildren];
        [self closeAllSockets];
        for (dispatch_source_t w in _watches.allValues) dispatch_source_cancel(w);
        [_watches removeAllObjects];
        [_session invalidateAndCancel];
        _session = nil; _dispatch = nil; _loop = nil;
        _ctx[@"__host"] = nil;
        _ctx = nil;
        pthread_fchdir_np(-1); // back to the process directory
        return code;
    }
}

- (void)loop {
    for (;;) {
        @autoreleasepool {
            // Run due timers / immediates; returns {delay, alive}.
            [_loop invokeMethod:@"tick" withArguments:@[]];
            JSValue *state = [_loop invokeMethod:@"state" withArguments:@[]];
            double delay = [state[@"delay"] toDouble];
            BOOL alive = [state[@"alive"] toBool];
            NSArray *batch = nil;
            [_condition lock];
            if (_exiting || _cancelled) { [_condition unlock]; return; }
            if (!_queue.count) {
                if (!alive && _pending <= 0) { _exiting = YES; [_condition unlock]; return; }
                double w0 = _idleLog ? nowMs() : 0;
                if (delay < 0) [_condition wait];
                else if (delay > 0) [_condition waitUntilDate:[NSDate dateWithTimeIntervalSinceNow:delay / 1000.0]];
                if (_idleLog && nowMs() - w0 >= 1) @synchronized (_idleLog) { [_idleLog addObject:@[@(round((w0 - _startMs) * 10) / 10), @(round((nowMs() - w0) * 10) / 10)]]; }
            }
            if (_queue.count) { batch = [_queue copy]; [_queue removeAllObjects]; }
            BOOL stop = _exiting || _cancelled;
            [_condition unlock];
            if (stop) return;
            for (void (^block)(void) in batch) {
                block();
                [_condition lock]; BOOL s = _exiting || _cancelled; [_condition unlock];
                if (s) return;
            }
        }
    }
}

@end
#endif // BERRRY_CLAUDE_HOST
