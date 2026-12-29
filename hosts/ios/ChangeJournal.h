#pragma once
/*
 * In-app change journal: file watching with no kernel watches
 * (docs/ios-fd-budget.md, step 2).
 *
 * The app is one process with one fd limit. A vnode watch (O_EVTONLY fd) per
 * watched file and directory let a couple of agent runs over the checkout use
 * up the descriptors (EMFILE for every open, spawn and dup in the app). Here a
 * watch costs no fd:
 *
 *  - writers inside the app report what they changed (berrry_fs_changed):
 *    the Claude host's fs calls, the engine's env.fs; subscribers hear it
 *    within ~50 ms;
 *  - everything else (shell tools, git, Codex, Fx, the Files app) is caught
 *    by a stat poll of the subscribed paths every 2 s, only while any exist.
 *
 * One entry per canonical path however many subscribers it has, so N agent
 * runs over one checkout cost what one costs. Handlers get kqueue-style
 * DISPATCH_VNODE_* flags, what the vnode sources delivered before.
 */
#include <stdint.h>
#ifdef __OBJC__
#import <Foundation/Foundation.h>
#endif

#ifdef __cplusplus
extern "C" {
#endif

enum {
    BERRRY_FS_WRITE = 1,   // contents changed (a write, truncate, a save)
    BERRRY_FS_CREATE = 2,  // a new file, directory or link
    BERRRY_FS_REMOVE = 3,  // unlink, rmdir
};

/* Any thread, cheap (one queue hop). Paths are real (container) paths. */
void berrry_fs_changed(const char *path, int kind);
void berrry_fs_renamed(const char *from, const char *to);

#ifdef __OBJC__
/* Watch PATH (file or directory; directories report entry changes, kqueue
 * style). The handler runs on the journal's queue: hand off, don't block.
 * Returns 0 when the path does not exist. */
uint64_t BerrryJournalSubscribe(NSString *path, void (^handler)(unsigned long flags));
void BerrryJournalUnsubscribe(uint64_t token);
/* {entries, subscribers, reports, polls, pollMs} for the fds command. */
NSDictionary *BerrryJournalStats(void);
#endif

#ifdef __cplusplus
}
#endif
