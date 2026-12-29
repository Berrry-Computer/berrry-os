#import "ChangeJournal.h"
#include <limits.h>
#include <stdlib.h>
#include <sys/stat.h>

#define POLL_SECONDS 2
#define COALESCE_MS 50

@interface BerrryJournalEntry : NSObject {
@public
    NSMutableDictionary<NSNumber *, void (^)(unsigned long)> *subscribers;
    struct stat snapshot;
    BOOL exists;
    unsigned long pending;
}
@end
@implementation BerrryJournalEntry
@end

static dispatch_queue_t queue;
static NSMutableDictionary<NSString *, BerrryJournalEntry *> *entries;   // on queue
static NSMutableDictionary<NSNumber *, NSString *> *tokens;              // on queue
static uint64_t nextToken;                                               // on queue
static dispatch_source_t pollTimer;                                      // on queue
static BOOL flushScheduled;                                              // on queue
static unsigned long long reports, polls;
static double lastPollMs;

static void setup(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        queue = dispatch_queue_create("berrry.journal", DISPATCH_QUEUE_SERIAL);
        dispatch_set_target_queue(queue, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
        entries = [NSMutableDictionary dictionary];
        tokens = [NSMutableDictionary dictionary];
    });
}

// realpath, or for a path that is gone its parent's realpath + the name, so a
// report about a removed file still finds the entry subscribed under it.
static NSString *canonical(const char *path) {
    if (!path || !path[0]) return nil;
    char buf[PATH_MAX];
    if (realpath(path, buf)) return @(buf);
    NSString *p = @(path);
    if (!p) return nil;
    NSString *parent = p.stringByDeletingLastPathComponent;
    if (!parent.length || [parent isEqual:p]) return p;
    if (realpath(parent.fileSystemRepresentation, buf))
        return [@(buf) stringByAppendingPathComponent:p.lastPathComponent];
    return p;
}

static void takeSnapshot(NSString *path, BerrryJournalEntry *e) {
    e->exists = lstat(path.fileSystemRepresentation, &e->snapshot) == 0;
}

// What changed since the snapshot, as vnode flags; updates the snapshot.
static unsigned long diffSnapshot(NSString *path, BerrryJournalEntry *e) {
    struct stat now;
    BOOL exists = lstat(path.fileSystemRepresentation, &now) == 0;
    unsigned long flags = 0;
    if (e->exists && !exists) flags = DISPATCH_VNODE_DELETE;
    else if (exists && (!e->exists || now.st_ino != e->snapshot.st_ino || now.st_dev != e->snapshot.st_dev))
        flags = DISPATCH_VNODE_DELETE;   // replaced: the watched vnode is gone
    else if (exists) {
        if (now.st_mtimespec.tv_sec != e->snapshot.st_mtimespec.tv_sec ||
            now.st_mtimespec.tv_nsec != e->snapshot.st_mtimespec.tv_nsec || now.st_size != e->snapshot.st_size)
            flags |= DISPATCH_VNODE_WRITE | (now.st_size > e->snapshot.st_size ? DISPATCH_VNODE_EXTEND : 0);
        else if (now.st_ctimespec.tv_sec != e->snapshot.st_ctimespec.tv_sec ||
                 now.st_ctimespec.tv_nsec != e->snapshot.st_ctimespec.tv_nsec)
            flags |= DISPATCH_VNODE_ATTRIB;
    }
    e->exists = exists;
    if (exists) e->snapshot = now;
    return flags;
}

static void deliver(BerrryJournalEntry *e, unsigned long flags) {
    if (!flags) return;
    for (void (^handler)(unsigned long) in e->subscribers.allValues) handler(flags);
}

static void flush(void) {
    flushScheduled = NO;
    [entries enumerateKeysAndObjectsUsingBlock:^(NSString *path, BerrryJournalEntry *e, BOOL *stop) {
        if (!e->pending) return;
        unsigned long flags = e->pending | diffSnapshot(path, e);
        e->pending = 0;
        deliver(e, flags);
    }];
}

static void mark(NSString *path, unsigned long flags) {
    BerrryJournalEntry *e = path ? entries[path] : nil;
    if (!e) return;
    e->pending |= flags;
    if (flushScheduled) return;
    flushScheduled = YES;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, COALESCE_MS * NSEC_PER_MSEC), queue, ^{ flush(); });
}

static void report(NSString *path, unsigned long flags) {
    if (!path) return;
    reports++;
    mark(path, flags);
    // The containing directory's entries changed (or may have: a write can
    // be a create), as a directory vnode would report.
    mark(path.stringByDeletingLastPathComponent, DISPATCH_VNODE_WRITE);
}

static void poll(void) {
    CFAbsoluteTime started = CFAbsoluteTimeGetCurrent();
    polls++;
    [entries enumerateKeysAndObjectsUsingBlock:^(NSString *path, BerrryJournalEntry *e, BOOL *stop) {
        deliver(e, diffSnapshot(path, e) | e->pending);
        e->pending = 0;
    }];
    lastPollMs = (CFAbsoluteTimeGetCurrent() - started) * 1000;
}

static void updatePolling(void) {
    if (entries.count && !pollTimer) {
        pollTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, queue);
        dispatch_source_set_timer(pollTimer, dispatch_time(DISPATCH_TIME_NOW, POLL_SECONDS * NSEC_PER_SEC),
                                  POLL_SECONDS * NSEC_PER_SEC, NSEC_PER_SEC / 4);
        dispatch_source_set_event_handler(pollTimer, ^{ poll(); });
        dispatch_resume(pollTimer);
    } else if (!entries.count && pollTimer) {
        dispatch_source_cancel(pollTimer);
        pollTimer = nil;
    }
}

void berrry_fs_changed(const char *path, int kind) {
    if (!path) return;
    setup();
    NSString *canon = canonical(path);
    unsigned long flags = kind == BERRRY_FS_REMOVE ? DISPATCH_VNODE_DELETE : DISPATCH_VNODE_WRITE;
    dispatch_async(queue, ^{ if (entries.count) report(canon, flags); });
}

void berrry_fs_renamed(const char *from, const char *to) {
    if (!from || !to) return;
    setup();
    NSString *a = canonical(from), *b = canonical(to);
    dispatch_async(queue, ^{
        if (!entries.count) return;
        report(a, DISPATCH_VNODE_RENAME | DISPATCH_VNODE_DELETE);
        report(b, DISPATCH_VNODE_DELETE);   // whatever was at `to` was replaced
    });
}

uint64_t BerrryJournalSubscribe(NSString *path, void (^handler)(unsigned long)) {
    if (!path || !handler) return 0;
    setup();
    NSString *canon = canonical(path.fileSystemRepresentation);
    struct stat st;
    if (!canon || lstat(canon.fileSystemRepresentation, &st) != 0) return 0;
    __block uint64_t token = 0;
    dispatch_sync(queue, ^{
        BerrryJournalEntry *e = entries[canon];
        if (!e) {
            e = [BerrryJournalEntry new];
            e->subscribers = [NSMutableDictionary dictionary];
            takeSnapshot(canon, e);
            entries[canon] = e;
        }
        token = ++nextToken;
        e->subscribers[@(token)] = [handler copy];
        tokens[@(token)] = canon;
        updatePolling();
    });
    return token;
}

void BerrryJournalUnsubscribe(uint64_t token) {
    if (!token) return;
    setup();
    dispatch_async(queue, ^{
        NSString *path = tokens[@(token)];
        if (!path) return;
        [tokens removeObjectForKey:@(token)];
        BerrryJournalEntry *e = entries[path];
        [e->subscribers removeObjectForKey:@(token)];
        if (e && !e->subscribers.count) [entries removeObjectForKey:path];
        updatePolling();
    });
}

NSDictionary *BerrryJournalStats(void) {
    setup();
    __block NSDictionary *stats;
    dispatch_sync(queue, ^{
        stats = @{@"entries": @(entries.count), @"subscribers": @(tokens.count), @"reports": @(reports),
                  @"polls": @(polls), @"pollMs": @(lastPollMs), @"pollSeconds": @(POLL_SECONDS)};
    });
    return stats;
}
