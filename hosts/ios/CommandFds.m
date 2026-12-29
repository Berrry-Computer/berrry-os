// `fds`: who holds the app's file descriptors (docs/ios-fd-budget.md, step 1).
//
// Every command, agent run and tool shares this one process and its one fd
// limit, so "Too many open files" anywhere means something else took them.
//
//   fds         count / limit, by kind, the top paths, the change journal
//   fds -l      every open descriptor
#import <Foundation/Foundation.h>
#import <ios_system/ios_system.h>
#import "ChangeJournal.h"
#import "VirtualPaths.h"
#include <fcntl.h>
#include <string.h>
#include <sys/param.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>

extern void replaceCommand(NSString *commandName, NSString *functionName, bool allOccurences);

void BerrryRegisterFdsCommand(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{ replaceCommand(@"fds", @"berrry_fds_main", false); });
}

static const char *kindOf(int fd, char *path, size_t size) {
    path[0] = 0;
    struct stat st;
    if (fstat(fd, &st) != 0) return NULL;
    if (fcntl(fd, F_GETPATH, path) != 0) path[0] = 0;
    switch (st.st_mode & S_IFMT) {
    case S_IFREG: return "file";
    case S_IFDIR: return "dir";
    case S_IFSOCK: return "socket";
    case S_IFIFO: return "pipe";
    case S_IFCHR: return "tty/dev";
    default: return "other";   // kqueue, vnode event watches show up here too
    }
}

// The directory that says whose a descriptor is: the path cut to 3 levels
// below the app's home (Documents/berry-os/os/...), shown as a virtual path.
static NSString *groupOf(const char *path) {
    if (!path[0]) return @"(no path)";
    NSString *v = BerrryVirtualPath(@(path));
    NSArray *parts = [v componentsSeparatedByString:@"/"];
    if (parts.count > 5) parts = [parts subarrayWithRange:NSMakeRange(0, 5)];
    return [parts componentsJoinedByString:@"/"];
}

int berrry_fds_main(int argc, char **argv) {
    BOOL list = argc > 1 && (!strcmp(argv[1], "-l") || !strcmp(argv[1], "--list"));
    if (argc > 1 && !list) {
        fprintf(thread_stderr, "usage: fds [-l]\n");
        return 2;
    }
    struct rlimit rl = {0};
    getrlimit(RLIMIT_NOFILE, &rl);
    int top = getdtablesize();
    if (rl.rlim_cur != RLIM_INFINITY && (int)rl.rlim_cur > top) top = (int)rl.rlim_cur;
    if (top > OPEN_MAX) top = OPEN_MAX;

    NSMutableDictionary<NSString *, NSNumber *> *kinds = [NSMutableDictionary dictionary];
    NSMutableDictionary<NSString *, NSNumber *> *groups = [NSMutableDictionary dictionary];
    int open = 0;
    char path[MAXPATHLEN];
    for (int fd = 0; fd < top; fd++) {
        const char *kind = kindOf(fd, path, sizeof path);
        if (!kind) continue;
        open++;
        kinds[@(kind)] = @(kinds[@(kind)].intValue + 1);
        NSString *group = groupOf(path);
        groups[group] = @(groups[group].intValue + 1);
        if (list) fprintf(thread_stdout, "%5d  %-7s  %s\n", fd, kind, path[0] ? BerrryVirtualPath(@(path)).UTF8String : "");
    }
    if (list) return 0;

    fprintf(thread_stdout, "open %d of %llu (hard %llu)\n", open, (unsigned long long)rl.rlim_cur,
            (unsigned long long)rl.rlim_max);
    NSArray *kindOrder = [kinds keysSortedByValueUsingComparator:^(NSNumber *a, NSNumber *b) { return [b compare:a]; }];
    for (NSString *k in kindOrder) fprintf(thread_stdout, "  %-8s %d\n", k.UTF8String, kinds[k].intValue);
    fprintf(thread_stdout, "top paths\n");
    NSArray *groupOrder = [groups keysSortedByValueUsingComparator:^(NSNumber *a, NSNumber *b) { return [b compare:a]; }];
    for (NSUInteger i = 0; i < groupOrder.count && i < 10; i++)
        fprintf(thread_stdout, "  %5d  %s\n", groups[groupOrder[i]].intValue, [groupOrder[i] UTF8String]);
    NSDictionary *j = BerrryJournalStats();
    NSString *line = [NSString stringWithFormat:@"change journal (fs.watch, 0 fds): %@ paths, %@ watchers, %@ reports, poll every %@ s took %.1f ms",
                      j[@"entries"], j[@"subscribers"], j[@"reports"], j[@"pollSeconds"], [j[@"pollMs"] doubleValue]];
    fprintf(thread_stdout, "%s\n", line.UTF8String);
    return 0;
}
