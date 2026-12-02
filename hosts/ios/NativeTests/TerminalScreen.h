#import <Foundation/Foundation.h>
@class BerrryTerminalSession;

// Test screen for full-screen terminal programs: feeds a terminal session's
// output through the app's own VT parser (engine/terminal.c, the one the
// terminal widget draws) and answers the two queries the widget's host
// answers (cursor position CSI 6n, primary device attributes CSI c), so TUIs
// that wait for those replies start as they do in the app.
@interface BerrryTestScreen : NSObject
@property(nonatomic, readonly) NSMutableString *transcript; // all output, raw
- (instancetype)initWithSession:(BerrryTerminalSession *)session columns:(int)columns rows:(int)rows;
// Resizes both the emulator and the session (the job sees the new size).
- (void)resizeColumns:(int)columns rows:(int)rows;
// Pumps the session until the screen text contains needle, or times out (nil).
- (NSString *)waitFor:(NSString *)needle seconds:(double)seconds;
// Pumps until the raw transcript after offset contains needle (nil on timeout).
- (NSString *)waitForOutput:(NSString *)needle after:(NSUInteger)offset seconds:(double)seconds;
// Pumps until the job that was running at offset has ended and the shell has
// printed its prompt (the terminal's prompt reset, then "$ ").
- (BOOL)waitForPromptAfter:(NSUInteger)offset seconds:(double)seconds;
- (void)pumpFor:(double)seconds;
- (NSString *)text;                 // visible screen rows joined by \n
- (NSString *)lineContaining:(NSString *)needle;
// Pumps until a screen line starts with prefix and contains needle (nil on timeout).
- (NSString *)waitForLine:(NSString *)prefix containing:(NSString *)needle seconds:(double)seconds;
- (BOOL)alternateScreen;
- (void)type:(NSString *)text;      // bytes as the keyboard sends them
// Writes the raw transcript and the screen text to
// $BERRRY_TEST_TRANSCRIPTS/<name>.txt and <name>.screen.txt when that is set
// (TEST_RUNNER_BERRRY_TEST_TRANSCRIPTS; relative = under Documents), for debugging a TUI test. (XCTest's
// own failure output can land in the terminal while Codex owns fds 0-2.)
- (void)saveTranscript:(NSString *)name;
@end
