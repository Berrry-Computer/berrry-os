#import "TerminalScreen.h"
#import "../TerminalSession.h"
#include "engine.h"
#include <unistd.h>

@implementation BerrryTestScreen {
    BerrryTerminalSession *_session;
    BerrryTerminal *_terminal;
    NSMutableData *_pending; // undecoded UTF-8 tail of the transcript
    char _recent[8];         // last bytes fed, for query detection
}
- (instancetype)initWithSession:(BerrryTerminalSession *)session columns:(int)columns rows:(int)rows {
    if ((self = [super init])) {
        _session = session;
        _terminal = calloc(1, sizeof(BerrryTerminal));
        term_init(_terminal);
        _terminal->master_fd = -1; // replies are answered here, not by the app host
        term_init_grid(_terminal, columns, rows);
        _transcript = [NSMutableString string];
        _pending = [NSMutableData data];
        [session resizeColumns:columns rows:rows];
    }
    return self;
}
- (void)dealloc { free(_terminal); }
- (void)resizeColumns:(int)columns rows:(int)rows {
    term_resize(_terminal, columns, rows);
    [_session resizeColumns:columns rows:rows];
}
- (void)reply:(NSString *)text {
    [_session enqueueReply:[text dataUsingEncoding:NSUTF8StringEncoding]];
}
- (void)feed:(const unsigned char *)bytes length:(size_t)length {
    for (size_t i = 0; i < length; i++) {
        term_feed_byte(_terminal, bytes[i]);
        memmove(_recent, _recent + 1, sizeof(_recent) - 1);
        _recent[sizeof(_recent) - 1] = (char)bytes[i];
        const char *end = _recent + sizeof(_recent);
        if (!memcmp(end - 4, "\x1b[6n", 4))
            [self reply:[NSString stringWithFormat:@"\x1b[%d;%dR", _terminal->cursor_row + 1, _terminal->cursor_col + 1]];
        else if (!memcmp(end - 3, "\x1b[c", 3) || !memcmp(end - 4, "\x1b[0c", 4))
            [self reply:@"\x1b[?1;2c"];
    }
    [_pending appendBytes:bytes length:length];
    // Decode UTF-8 as it completes; an invalid byte becomes U+FFFD, a partial
    // sequence at the end waits for the next read.
    const unsigned char *p = _pending.bytes;
    NSUInteger n = _pending.length, i = 0;
    while (i < n) {
        unsigned char b = p[i];
        NSUInteger need = b < 0x80 ? 1 : (b & 0xe0) == 0xc0 ? 2 : (b & 0xf0) == 0xe0 ? 3 : (b & 0xf8) == 0xf0 ? 4 : 0;
        if (!need) { [_transcript appendString:@"\uFFFD"]; i++; continue; }
        if (i + need > n) break;
        NSUInteger k = 1;
        while (k < need && (p[i + k] & 0xc0) == 0x80) k++;
        NSString *ch = k == need ? [[NSString alloc] initWithBytes:p + i length:need encoding:NSUTF8StringEncoding] : nil;
        [_transcript appendString:ch ?: @"\uFFFD"];
        i += ch ? need : 1;
    }
    [_pending replaceBytesInRange:NSMakeRange(0, i) withBytes:NULL length:0];
}
- (void)pumpOnce {
    [_session pump];
    unsigned char bytes[8192]; ssize_t count;
    while ((count = read(_session.clientFD, bytes, sizeof(bytes))) > 0) [self feed:bytes length:(size_t)count];
}
- (void)pumpFor:(double)seconds {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    do {
        [self pumpOnce];
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    } while (deadline.timeIntervalSinceNow > 0);
}
- (NSString *)waitFor:(NSString *)needle seconds:(double)seconds {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    do {
        [self pumpOnce];
        NSString *screen = self.text;
        if ([screen containsString:needle]) return screen;
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    } while (deadline.timeIntervalSinceNow > 0);
    return nil;
}
- (NSString *)waitForOutput:(NSString *)needle after:(NSUInteger)offset seconds:(double)seconds {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    do {
        [self pumpOnce];
        if (_transcript.length > offset && [[_transcript substringFromIndex:offset] containsString:needle]) return _transcript;
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    } while (deadline.timeIntervalSinceNow > 0);
    return nil;
}
- (BOOL)waitForPromptAfter:(NSUInteger)offset seconds:(double)seconds {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    do {
        [self pumpOnce];
        if (_transcript.length > offset) {
            NSString *tail = [_transcript substringFromIndex:offset];
            NSRange reset = [tail rangeOfString:@BERRRY_TERMINAL_PROMPT_RESET options:NSBackwardsSearch];
            if (reset.location != NSNotFound && [[tail substringFromIndex:NSMaxRange(reset)] containsString:@"$ "]) return YES;
        }
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    } while (deadline.timeIntervalSinceNow > 0);
    return NO;
}
- (NSString *)text {
    NSMutableArray<NSString *> *lines = [NSMutableArray array];
    for (int row = 0; row < _terminal->rows; row++) {
        NSMutableString *line = [NSMutableString string];
        for (int col = 0; col < _terminal->cols; col++) {
            TermCell cell = _terminal->cells[row][col];
            if (cell.flags & CELL_CONTINUATION) continue;
            uint32_t ch = cell.ch ? cell.ch : ' ';
            [line appendString:[[NSString alloc] initWithBytes:&ch length:4 encoding:NSUTF32LittleEndianStringEncoding] ?: @"?"];
        }
        while ([line hasSuffix:@" "]) [line deleteCharactersInRange:NSMakeRange(line.length - 1, 1)];
        [lines addObject:line];
    }
    return [lines componentsJoinedByString:@"\n"];
}
- (NSString *)lineContaining:(NSString *)needle {
    for (NSString *line in [self.text componentsSeparatedByString:@"\n"])
        if ([line containsString:needle]) return line;
    return nil;
}
- (NSString *)waitForLine:(NSString *)prefix containing:(NSString *)needle seconds:(double)seconds {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:seconds];
    do {
        [self pumpOnce];
        for (NSString *line in [self.text componentsSeparatedByString:@"\n"])
            if ([line hasPrefix:prefix] && [line containsString:needle]) return line;
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
    } while (deadline.timeIntervalSinceNow > 0);
    return nil;
}
- (BOOL)alternateScreen { return _terminal->using_alt_screen != 0; }
- (void)type:(NSString *)text {
    NSData *data = [text dataUsingEncoding:NSUTF8StringEncoding];
    write(_session.clientFD, data.bytes, data.length);
}
- (void)saveTranscript:(NSString *)name {
    NSString *directory = NSProcessInfo.processInfo.environment[@"BERRRY_TEST_TRANSCRIPTS"];
    if (!directory.length) return;
    // A relative directory is under Documents (the container path changes per install).
    if (!directory.isAbsolutePath)
        directory = [NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES).firstObject stringByAppendingPathComponent:directory];
    [_transcript writeToFile:[directory stringByAppendingPathComponent:[name stringByAppendingPathExtension:@"txt"]]
                  atomically:YES encoding:NSUTF8StringEncoding error:nil];
    [self.text writeToFile:[directory stringByAppendingPathComponent:[name stringByAppendingString:@".screen.txt"]]
                atomically:YES encoding:NSUTF8StringEncoding error:nil];
}
@end
