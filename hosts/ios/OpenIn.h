#import <UIKit/UIKit.h>
/* Files from outside the app (docs/ios-berrry-os.md, "Photos, folders and
 * Open in Berrry").
 *
 * BerrryFolders: folders (or single files opened in place) the person picked,
 * kept as bookmarks in Library/Application Support/berrry/folders.json and
 * re-resolved at launch; access is started for the life of the process, so
 * widgets (env.fs), the terminal and the agents all read and write them in
 * place. Each one also gets a symlink $HOME/folders/<name> (HOME is
 * /home/berrry for commands).
 *
 * BerrryInbox: what "Open in Berrry" and the share extension hand over, one
 * entry per hand-off: Documents/data/inbox/<id>/manifest.json plus the files.
 * The extension writes into the app group container (BERRRY_APP_GROUP); the
 * app moves those entries in (collect) at launch and on every foreground,
 * then opens app.openin@full, which is plain JS over the manifest. */

#define BERRRY_APP_GROUP @"group.com.berrry.os"
#define BERRRY_PASTEBOARD @"com.berrry.os.inbox"   // the extension's no-group fallback

@interface BerrryFolders : NSObject <UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate>
+ (instancetype)shared;
- (void)restore;                                  // launch: resolve + start access
- (NSArray<NSDictionary *> *)list;                // [{id, name, path, link, kind, ok, stale}]
- (BOOL)pickFrom:(UIViewController *)presenter;   // folder picker; NO when busy
- (NSDictionary *)status;                         // {state: idle|picking|added|cancelled|error, ...}
- (BOOL)remove:(NSString *)identifier;
// A file the system let us open in place: bookmark it like a folder.
- (NSString *)keepFile:(NSURL *)url;
@end

@interface BerrryInbox : NSObject
+ (NSString *)directory;                          // Documents/data/inbox
// Open in Berrry: copy (or reference, in place) one file into a new entry.
+ (NSString *)importURL:(NSURL *)url inPlace:(BOOL)inPlace;
// Move the share extension's entries in; returns how many arrived.
+ (NSInteger)collect;
// Entries whose status is still "new".
+ (NSInteger)pending;
@end
