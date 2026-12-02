#import <Foundation/Foundation.h>

// Main-thread terminal transport. The existing C terminal parser owns clientFD.
@interface BerrryTerminalSession : NSObject
@property(nonatomic, readonly) int clientFD;
@property(nonatomic, readonly) BOOL closed;
- (instancetype)initWithDirectory:(NSString *)directory;
- (void)pump;
- (BOOL)executeArguments:(NSArray<NSString *> *)arguments;
- (BOOL)enqueueInput:(NSData *)data;
- (BOOL)enqueuePaste:(NSData *)data;
- (BOOL)enqueueReply:(NSData *)data;
- (void)control:(unsigned char)byte;
- (void)resizeColumns:(int)columns rows:(int)rows;
- (void)stop;
// A pre-run Claude Code context is waiting (BERRRY_CLAUDE_WARM=1).
@property(nonatomic, readonly) BOOL claudeWarmReady;
@end

// Cancel an unfinished sequence, leave alternate screen, reset modes without
// erasing output, and preserve the restored primary-screen cursor position.
#define BERRRY_TERMINAL_PROMPT_RESET "\x18\x1b[?2026l\x1b[?2004l\x1b[?1049l\x1b[s\x1b[?6l\x1b[r\x1b[?7h\x1b[?25h\x1b[4l\x1b[0m\x1b[u"
