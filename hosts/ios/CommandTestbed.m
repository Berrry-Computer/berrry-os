#import "CommandTestbed.h"
#import "CommandJob.h"
#import "VirtualPaths.h"
#import "ThreadDirectory.h"
#import <ios_system/ios_system.h>
#include <pthread.h>
#include <stdio.h>
#include <sys/param.h>
#include <unistd.h>

extern void replaceCommand(NSString *commandName, NSString *functionName, bool allOccurences);
// hosts/kindle/kindle.c, compiled into the app with -DBERRRY_RUNNER_LIBRARY.
extern int berrry_runner_library_main(int argc, char **argv, FILE *out, FILE *err, int (*cancelled)(void));

void BerrryRegisterTestbedCommand(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{ replaceCommand(@"vibe-testbed", @"berrry_vibe_testbed_main", false); });
}

// The runner keeps file-level globals: one render at a time, app-wide.
static pthread_mutex_t renderLock = PTHREAD_MUTEX_INITIALIZER;
static BerrryCommandJob *renderJob;   // under renderLock
static int renderCancelled(void) { return renderJob.cancelled ? 1 : 0; }

static NSString *documentsDirectory(void) {
    return NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject;
}

// Same tree the live app runs (Runtime.m): the workdir checkout, else the bundle.
static NSString *widgetRoot(NSString **vibe) {
    NSString *documents = documentsDirectory();
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *checkout = [documents stringByAppendingPathComponent:@"berry-os/os"];
    if (![files isReadableFileAtPath:[checkout stringByAppendingPathComponent:@"lib/_stdlib.js"]])
        checkout = [documents stringByAppendingPathComponent:@"berry-os/vibe/android/eink/minimal_phone"];
    if (!getenv("BERRRY_BUNDLED_WIDGETS") &&
        [files isReadableFileAtPath:[checkout stringByAppendingPathComponent:@"lib/_stdlib.js"]]) {
        *vibe = [documents stringByAppendingPathComponent:@"berry-os/vibe"];
        return checkout;
    }
    *vibe = documents;
    return [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"widgets"];
}

// find DIR... -maxdepth DEPTH -type d -name PATTERN | head -1, exact name@size
// before a prefix match (scripts/vibe-testbed find_dir).
static NSString *findDirectory(NSString *name, int depth, NSArray<NSString *> *roots) {
    NSFileManager *files = NSFileManager.defaultManager;
    for (int pass = 0; pass < 2; pass++) {
        NSString *prefix = pass == 0 ? [name stringByAppendingString:@"@"] : name;
        for (NSString *root in roots) {
            NSMutableArray<NSString *> *level = [NSMutableArray arrayWithObject:root];
            for (int d = 1; d <= depth && level.count; d++) {
                NSMutableArray<NSString *> *next = [NSMutableArray array];
                for (NSString *dir in level) {
                    NSArray *names = [[files contentsOfDirectoryAtPath:dir error:NULL] sortedArrayUsingSelector:@selector(compare:)];
                    for (NSString *entry in names) {
                        NSString *path = [dir stringByAppendingPathComponent:entry];
                        BOOL isDir = NO;
                        if (![files fileExistsAtPath:path isDirectory:&isDir] || !isDir) continue;
                        if ([entry hasPrefix:prefix]) return path;
                        [next addObject:path];
                    }
                }
                level = next;
            }
        }
    }
    return nil;
}

static NSString *resolveSpec(NSString *spec, NSString *root) {
    NSString *bare = [spec componentsSeparatedByString:@"("].firstObject;
    NSString *found = nil;
    if ([bare hasPrefix:@"app."]) {
        NSString *dir = [[bare substringFromIndex:4] stringByReplacingOccurrencesOfString:@"." withString:@"_"];
        found = findDirectory(dir, 3, @[[root stringByAppendingPathComponent:@"apps"]]);
        if (!found) found = findDirectory(dir, 2, @[[root stringByAppendingPathComponent:@"dev"]]);
    } else {
        NSRange dot = [bare rangeOfString:@"."];
        if (dot.location == NSNotFound) return nil;
        NSString *dir = [[bare substringFromIndex:dot.location + 1] stringByReplacingOccurrencesOfString:@"." withString:@"_"];
        found = findDirectory(dir, 3, @[[root stringByAppendingPathComponent:@"widgets"],
                                        [root stringByAppendingPathComponent:@"controls"],
                                        [root stringByAppendingPathComponent:@"dev"]]);
    }
    NSString *index = [found stringByAppendingPathComponent:@"index.js"];
    return index && [NSFileManager.defaultManager isReadableFileAtPath:index] ? index : nil;
}

// A path argument as the app's own libc sees it: virtual -> container,
// relative -> against the command's cwd.
static NSString *hostPath(NSString *path, NSString *cwd) {
    if (!path.length) return path;
    if (!path.isAbsolutePath) path = [cwd stringByAppendingPathComponent:path];
    return BerrryRealPath(path.stringByStandardizingPath);
}

typedef struct {
    int argc; char **argv; FILE *out, *err; const char *cwd; int status;
} RunnerCall;

static void *runnerThread(void *arg) {
    RunnerCall *call = arg;
    if (call->cwd) pthread_chdir_np(call->cwd);
    call->status = berrry_runner_library_main(call->argc, call->argv, call->out, call->err, renderCancelled);
    pthread_fchdir_np(-1);
    return NULL;
}

// The runner on an 8 MiB thread (QuickJS recursion; the command thread's
// stack is small), like the Kindle runner's own runner thread.
static int runRunner(NSArray<NSString *> *arguments, NSString *logPath, NSString *errPath, NSString *cwd) {
    FILE *out = fopen(logPath.fileSystemRepresentation, "w");
    FILE *err = fopen(errPath.fileSystemRepresentation, "w");
    if (!out || !err) { if (out) fclose(out); if (err) fclose(err); return 1; }
    setvbuf(out, NULL, _IOLBF, 0);
    char **argv = calloc(arguments.count + 1, sizeof(char *));
    for (NSUInteger i = 0; i < arguments.count; i++) argv[i] = strdup(arguments[i].UTF8String);
    RunnerCall call = {(int)arguments.count, argv, out, err, cwd.fileSystemRepresentation, 1};
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, 8 << 20);
    pthread_t thread;
    if (pthread_create(&thread, &attr, runnerThread, &call) == 0) pthread_join(thread, NULL);
    else fprintf(err, "vibe-testbed: cannot start the runner thread\n");
    pthread_attr_destroy(&attr);
    for (NSUInteger i = 0; i < arguments.count; i++) free(argv[i]);
    free(argv);
    fclose(out); fclose(err);
    return call.status;
}

static BOOL banner(NSString *line) {
    static NSRegularExpression *pattern;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        pattern = [NSRegularExpression regularExpressionWithPattern:
            @"^(berrry-js-runner$|widget=|stdlib=|module_root=|surface=|screen_geometry=|refresh=|hot_reload=|render_profile=|font=|mono_font=|bold_font=|state=|fakes=|kernel=|route=|required |pgm=|png=)"
            options:0 error:nil];
    });
    return [pattern firstMatchInString:line options:0 range:NSMakeRange(0, line.length)] != nil;
}

typedef struct {
    NSString *spec, *name, *widget, *jsRoot, *sandbox, *data, *fonts, *state, *cwd;
    NSArray<NSString *> *extra;
    BOOL dpiSet;
} Render;

static int renderOne(const Render *job, int w, int h, NSString *png) {
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *box = [job->sandbox stringByAppendingPathComponent:[NSString stringWithFormat:@"%@-%dx%d", job->name, w, h]];
    [files removeItemAtPath:box error:NULL];
    if (![files createDirectoryAtPath:box withIntermediateDirectories:YES attributes:nil error:NULL] ||
        ![files createDirectoryAtPath:png.stringByDeletingLastPathComponent withIntermediateDirectories:YES attributes:nil error:NULL]) {
        fprintf(thread_stderr, "vibe-testbed: cannot create %s\n", BerrryVirtualPath(box).UTF8String);
        return 1;
    }
    NSString *state = [box stringByAppendingPathComponent:[job->name stringByAppendingString:@".json"]];
    if (job->state) [files copyItemAtPath:job->state toPath:state error:NULL];
    NSString *log = [box stringByAppendingPathComponent:@"runner.log"], *err = [box stringByAppendingPathComponent:@"runner.err"];
    [files removeItemAtPath:png error:NULL];
    NSMutableArray<NSString *> *args = [NSMutableArray arrayWithObject:@"vibe-testbed"];
    if (job->data && [files fileExistsAtPath:job->data]) [args addObjectsFromArray:@[@"--data-root", job->data]];
    if (!job->dpiSet && w == 1084 && h == 2412) [args addObjectsFromArray:@[@"--dpi", @"420"]];
    NSString *font = [job->fonts stringByAppendingPathComponent:@"Inter-Regular.ttf"];
    if ([files fileExistsAtPath:font]) [args addObjectsFromArray:@[@"--font", font]];
    [args addObjectsFromArray:@[@"--stdlib", [job->jsRoot stringByAppendingPathComponent:@"lib/_stdlib.js"],
                                @"--module-root", job->jsRoot,
                                @"--w", @(w).stringValue, @"--h", @(h).stringValue,
                                @"--state", state, @"--no-restore", @"--out-png", png]];
    [args addObjectsFromArray:job->extra];
    [args addObject:job->widget];
    int rc = runRunner(args, log, err, job->cwd);
    if (renderJob.cancelled) return 130;

    NSString *logText = [NSString stringWithContentsOfFile:log encoding:NSUTF8StringEncoding error:NULL] ?: @"";
    for (NSString *line in [logText componentsSeparatedByString:@"\n"])
        if (line.length && !banner(line)) fprintf(thread_stdout, "%s\n", line.UTF8String);
    NSString *errText = [NSString stringWithContentsOfFile:err encoding:NSUTF8StringEncoding error:NULL] ?: @"";
    // The engine's own warnings name container paths; show the virtual ones.
    errText = BerrryVirtualizeContainerPaths(errText) ?: errText;
    fputs(errText.UTF8String, thread_stderr);
    NSString *vlog = BerrryVirtualPath(log), *vpng = BerrryVirtualPath(png);
    if (rc != 0) {
        fprintf(thread_stderr, "vibe-testbed: FAIL %s %dx%d (runner exit %d; log=%s)\n", job->spec.UTF8String, w, h, rc, vlog.UTF8String);
        return 1;
    }
    if ([errText containsString:@"JS exception"]) {
        fprintf(thread_stderr, "vibe-testbed: FAIL %s %dx%d: the widget threw (the PNG is not a pass)\n", job->spec.UTF8String, w, h);
        fprintf(thread_stdout, "png=%s\n", vpng.UTF8String);
        return 1;
    }
    NSDictionary *attributes = [files attributesOfItemAtPath:png error:NULL];
    if (!attributes.fileSize) {
        fprintf(thread_stderr, "vibe-testbed: FAIL no PNG written: %s\n", vpng.UTF8String);
        return 1;
    }
    fprintf(thread_stdout, "png=%s\n", vpng.UTF8String);
    fprintf(thread_stdout, "log=%s\n", vlog.UTF8String);
    return 0;
}

static int usage(void) {
    fprintf(thread_stderr, "usage: vibe-testbed SPEC [--out F.png] [--w W --h H] [--all-sizes] [--params JSON] [--state F] [--fakes F] [--hit ID]... [runner flags]\n");
    return 2;
}

__attribute__((visibility("default"), used))
int berrry_vibe_testbed_main(int argc, char **argv) {
    @autoreleasepool {
        if (argc < 2 || !strcmp(argv[1], "-h") || !strcmp(argv[1], "--help")) return usage();
        char cwdBuffer[MAXPATHLEN];
        NSString *cwd = getcwd(cwdBuffer, sizeof cwdBuffer) ? @(cwdBuffer) : documentsDirectory();
        cwd = BerrryRealPath(cwd);
        NSString *vibe = nil;
        NSString *jsRoot = widgetRoot(&vibe);
        Render job = {0};
        job.spec = @(argv[1]);
        job.jsRoot = jsRoot;
        job.cwd = cwd;
        job.sandbox = [vibe stringByAppendingPathComponent:@"state-testbed"];
        job.data = [documentsDirectory() stringByAppendingPathComponent:@"data"];
        job.fonts = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"fonts"];
        if ([job.spec containsString:@"/"]) {
            job.widget = hostPath(job.spec, cwd);
            if (![NSFileManager.defaultManager isReadableFileAtPath:job.widget]) {
                fprintf(thread_stderr, "vibe-testbed: no such file: %s\n", argv[1]);
                return 2;
            }
        } else if (!(job.widget = resolveSpec(job.spec, jsRoot))) {
            fprintf(thread_stderr, "vibe-testbed: cannot resolve spec: %s\n", argv[1]);
            return 2;
        }

        NSString *out = [vibe stringByAppendingPathComponent:@"testbed-output.png"];
        int w = 600, h = 800;
        BOOL all = NO;
        NSMutableArray<NSString *> *hits = [NSMutableArray array];
        NSMutableArray<NSString *> *extra = [NSMutableArray array];
        // Runner flags that take a file: map their virtual/relative paths.
        NSSet *pathFlags = [NSSet setWithArray:@[@"--fakes", @"--caps", @"--out-pgm", @"--out-ppm", @"--font",
                                                 @"--data-root", @"--stdlib", @"--module-root", @"--cache-shared"]];
        // Modes that would take over the app process (a service loop, evdev,
        // the virtual clock every runner in the process shares).
        NSSet *refused = [NSSet setWithArray:@[@"--interactive", @"--input", @"--timeline", @"--hot-reload-poll", @"--hot-reload-ms"]];
        for (int i = 2; i < argc; i++) {
            NSString *a = @(argv[i]);
            if ([@[@"--out", @"--state", @"--w", @"--h", @"--hit"] containsObject:a]) {
                if (i + 1 >= argc) { fprintf(thread_stderr, "vibe-testbed: %s needs a value\n", argv[i]); return 2; }
                NSString *v = @(argv[++i]);
                if ([a isEqual:@"--out"]) out = hostPath(v, cwd);
                else if ([a isEqual:@"--state"]) {
                    job.state = hostPath(v, cwd);
                    if (![NSFileManager.defaultManager isReadableFileAtPath:job.state]) {
                        fprintf(thread_stderr, "vibe-testbed: no such state file: %s\n", v.UTF8String);
                        return 2;
                    }
                } else if ([a isEqual:@"--w"]) w = v.intValue;
                else if ([a isEqual:@"--h"]) h = v.intValue;
                else [hits addObject:v];
            } else if ([a isEqual:@"--all-sizes"]) all = YES;
            else if ([refused containsObject:a]) {
                fprintf(thread_stderr, "vibe-testbed: %s is not available inside the app\n", argv[i]);
                return 2;
            } else {
                if ([a isEqual:@"--dpi"] || [a isEqual:@"--scale"]) job.dpiSet = YES;
                [extra addObject:a];
                if ([pathFlags containsObject:a] && i + 1 < argc) {
                    NSString *v = @(argv[++i]);
                    BOOL inlineJSON = [a isEqual:@"--cache-shared"] && ([v hasPrefix:@"{"] || [v hasPrefix:@"["]);
                    [extra addObject:inlineJSON ? v : hostPath(v, cwd)];
                }
            }
        }
        if (w <= 0 || h <= 0) return usage();
        // One --hit is a tap; several are a sequence (--hit-seq a,b,c).
        if (hits.count == 1) [extra addObjectsFromArray:@[@"--hit", hits[0]]];
        else if (hits.count > 1) [extra addObjectsFromArray:@[@"--hit-seq", [hits componentsJoinedByString:@","]]];
        job.extra = extra;

        NSString *name = [job.spec containsString:@"/"] ? job.widget.stringByDeletingLastPathComponent.lastPathComponent : job.spec;
        if ([name hasSuffix:@"()"]) name = [name substringToIndex:name.length - 2];
        NSMutableString *safe = [NSMutableString string];
        NSCharacterSet *allowed = [NSCharacterSet characterSetWithCharactersInString:
            @"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._@+-"];
        for (NSUInteger i = 0; i < name.length; i++) {
            unichar c = [name characterAtIndex:i];
            [safe appendString:[allowed characterIsMember:c] ? [NSString stringWithCharacters:&c length:1] : @"_"];
        }
        job.name = safe;

        // The runner finds the fallback chain and mono face through these
        // (Kindle-only names; the live iOS host passes its fonts directly).
        static dispatch_once_t fontsOnce;
        dispatch_once(&fontsOnce, ^{
            setenv("BERRRY_KINDLE_FONTS_DIR", job.fonts.fileSystemRepresentation, 0);
            NSString *mono = [job.fonts stringByAppendingPathComponent:@"DroidSansMono.ttf"];
            if ([NSFileManager.defaultManager fileExistsAtPath:mono]) setenv("BERRRY_KINDLE_MONO_FONT", mono.fileSystemRepresentation, 0);
        });

        if (thread_stdout) fflush(thread_stdout);
        pthread_mutex_lock(&renderLock);
        renderJob = BerrryCurrentCommandJob();
        int status = 0;
        if (all) {
            NSString *base = [out.pathExtension isEqual:@"png"] ? out.stringByDeletingPathExtension : out;
            int sizes[3][2] = {{600, 800}, {1084, 2412}, {1236, 1648}};
            for (int i = 0; i < 3 && status != 130; i++) {
                NSString *png = [base stringByAppendingFormat:@"-%dx%d.png", sizes[i][0], sizes[i][1]];
                int rc = renderOne(&job, sizes[i][0], sizes[i][1], png);
                if (rc) status = rc == 130 ? 130 : 1;
            }
        } else {
            status = renderOne(&job, w, h, out);
        }
        renderJob = nil;
        pthread_mutex_unlock(&renderLock);
        return status;
    }
}

// One offscreen render for the Home Screen widget surface (WidgetSurface.m):
// SPEC at w x h pixels and `scale`, LCD colors, the app's own state for SPEC
// copied in (never written back), zones dumped to the log. No terminal: the
// runner's banner and errors stay in the log files under `box`.
int BerrrySurfaceRenderSpec(NSString *spec, int w, int h, double scale, NSString *png, NSString *box) {
    @autoreleasepool {
        NSString *vibe = nil;
        NSString *jsRoot = widgetRoot(&vibe);
        NSString *widget = resolveSpec(spec, jsRoot);
        if (!widget) {
            // A checkout older than the app (no such widget yet): the bundled tree.
            vibe = documentsDirectory();
            jsRoot = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"widgets"];
            widget = resolveSpec(spec, jsRoot);
        }
        if (!widget) return 2;
        NSFileManager *files = NSFileManager.defaultManager;
        NSString *fonts = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"fonts"];
        static dispatch_once_t fontsOnce;
        dispatch_once(&fontsOnce, ^{
            setenv("BERRRY_KINDLE_FONTS_DIR", fonts.fileSystemRepresentation, 0);
            NSString *mono = [fonts stringByAppendingPathComponent:@"DroidSansMono.ttf"];
            if ([files fileExistsAtPath:mono]) setenv("BERRRY_KINDLE_MONO_FONT", mono.fileSystemRepresentation, 0);
        });
        [files removeItemAtPath:box error:NULL];
        if (![files createDirectoryAtPath:box withIntermediateDirectories:YES attributes:nil error:NULL]) return 1;
        [files createDirectoryAtPath:png.stringByDeletingLastPathComponent withIntermediateDirectories:YES attributes:nil error:NULL];
        NSString *name = [spec hasSuffix:@"()"] ? [spec substringToIndex:spec.length - 2] : spec;
        NSString *state = [box stringByAppendingPathComponent:@"state.json"];
        NSString *live = [documentsDirectory() stringByAppendingPathComponent:[NSString stringWithFormat:@"state/%@.json", name]];
        if ([files isReadableFileAtPath:live]) [files copyItemAtPath:live toPath:state error:NULL];
        NSString *data = [documentsDirectory() stringByAppendingPathComponent:@"data"];
        NSMutableArray<NSString *> *args = [NSMutableArray arrayWithObject:@"berrry-surface"];
        if ([files fileExistsAtPath:data]) [args addObjectsFromArray:@[@"--data-root", data]];
        NSString *font = [fonts stringByAppendingPathComponent:@"Inter-Regular.ttf"];
        if ([files fileExistsAtPath:font]) [args addObjectsFromArray:@[@"--font", font]];
        [args addObjectsFromArray:@[@"--stdlib", [jsRoot stringByAppendingPathComponent:@"lib/_stdlib.js"],
                                    @"--module-root", jsRoot,
                                    @"--w", @(w).stringValue, @"--h", @(h).stringValue,
                                    @"--scale", [NSString stringWithFormat:@"%.2f", scale],
                                    @"--color", @"--dump-zones", @"--no-frame-report",
                                    @"--state", state, @"--no-restore", @"--out-png", png, widget]];
        NSString *log = [box stringByAppendingPathComponent:@"runner.log"], *err = [box stringByAppendingPathComponent:@"runner.err"];
        [files removeItemAtPath:png error:NULL];
        setenv("BERRRY_PANEL_EINK", "0", 1);
        pthread_mutex_lock(&renderLock);
        renderJob = nil;
        int rc = runRunner(args, log, err, box);
        pthread_mutex_unlock(&renderLock);
        unsetenv("BERRRY_PANEL_EINK");
        if (rc) return rc;
        return [[files attributesOfItemAtPath:png error:NULL] fileSize] ? 0 : 1;
    }
}
