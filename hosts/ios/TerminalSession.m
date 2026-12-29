#import "TerminalSession.h"
#import "CommandJob.h"
#import "CommandFx.h"
#import "CommandCodex.h"
#import "CommandMixed.h"
#import "CommandJS.h"
#import "CommandClaude.h"
#import "CommandShell.h"
#include <sys/socket.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>

static NSUInteger lineWidth(NSString *text);

@interface BerrryTerminalSession () {
    int _peer;
    NSMutableData *_outgoing, *_jobInput, *_pendingUTF8;
    NSMutableArray *_queuedInput;
    NSMutableString *_line, *_sequence;
    NSMutableString *_inputLine;
    NSMutableData *_inputUTF8;
    NSUInteger _inputLineBytes, _queuedOffset, _queuedBytes;
    BOOL _rawJobInput, _screenJob, _inputOverflow, _inputCR;
    int _inputEscape;
    NSMutableArray<NSString *> *_history;
    NSString *_draft;
    NSUInteger _cursor, _historyIndex;
    BOOL _needsRedraw;
    BerrryCommandJob *_job;
    NSString *_directory;
    NSDictionary *_environment;
    BOOL _previousCR, _finishInput;
    int _escape, _screenInterrupts;
    int _columns, _rows;
    BerrryShellTab *_shell; // just-bash (unless BERRRY_TERMINAL_SHELL=legacy): this tab's shell
#if BERRRY_CLAUDE_HOST
    // BERRRY_CLAUDE_WARM=1: Claude Code pre-run for this tab while it is idle
    // (CommandClaude.h), with the directory and environment it was made for.
    BerrryClaudeWarm *_claudeWarm;
    NSString *_claudeWarmDirectory;
    NSDictionary *_claudeWarmEnvironment;
#endif
}
@property(nonatomic, readwrite) int clientFD;
@property(nonatomic, readwrite) BOOL closed;
@end

@implementation BerrryTerminalSession
- (instancetype)initWithDirectory:(NSString *)directory {
    if ((self = [super init])) {
        _peer = -1; _clientFD = -1;
        _columns = 80; _rows = 24;
        int pair[2];
        if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair)) return nil;
        int yes = 1;
        for (int i = 0; i < 2; i++) {
            int flags = fcntl(pair[i], F_GETFL);
            if (flags < 0 || fcntl(pair[i], F_SETFL, flags | O_NONBLOCK) < 0 ||
                setsockopt(pair[i], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes))) {
                close(pair[0]); close(pair[1]); return nil;
            }
            fcntl(pair[i], F_SETFD, FD_CLOEXEC);
        }
        _clientFD = pair[0]; _peer = pair[1]; _directory = [directory copy];
        _line = [NSMutableString string]; _outgoing = [NSMutableData data]; _jobInput = [NSMutableData data];
        _queuedInput = [NSMutableArray new]; _pendingUTF8 = [NSMutableData data]; _sequence = [NSMutableString string];
        _history = [NSMutableArray array];
        _inputLine = [NSMutableString string]; _inputUTF8 = [NSMutableData data];
        if (BerrryTerminalShellUsesJustBash(nil)) BerrryShellPrewarm();
        [self text:@"Berrry local terminal\nNative, JS and WASM commands.\n$ "];
        [self pump];
    }
    return self;
}
- (BOOL)executeArguments:(NSArray<NSString *> *)arguments {
    if (_closed || _job || _queuedInput.count || _line.length || _pendingUTF8.length || _escape) return NO;
    NSError *error;
    NSString *name = arguments.firstObject;
    if ([name isEqual:@"fx"]) _job = BerrryStartFxTerminalCommandWithSize(arguments, _directory, _environment, _columns, _rows, &error);
    else if ([name isEqual:@"js"]) _job = BerrryStartJSCommandWithSize(arguments, _directory, _environment, _columns, _rows, &error);
    else if ([name isEqual:@"codex"]) _job = BerrryStartCodexCommandWithSize(arguments, _directory, _environment, nil, _columns, _rows, &error);
#if BERRRY_CLAUDE_HOST
    else if ([name isEqual:@"claude"]) _job = BerrryStartClaudeCommandWarm(arguments, _directory, _environment, _columns, _rows, [self takeClaudeWarm], &error);
#endif
    else _job = [BerrryCommandJob startArguments:arguments directory:_directory environment:_environment columns:_columns rows:_rows error:&error];
    if (!_job) { [self text:[NSString stringWithFormat:@"%@\n$ ", error.localizedDescription ?: @"Unable to start command"]]; return NO; }
    // Display JSON argv so prompt control bytes cannot alter the terminal.
    NSData *json = [NSJSONSerialization dataWithJSONObject:arguments options:0 error:nil];
    [self text:[NSString stringWithFormat:@"%@\n", [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding]]];
    _screenJob = BerrryFxArgumentsUseTerminal(arguments); _screenInterrupts = 0;
    _rawJobInput = _screenJob || ([name isEqual:@"fx"] && arguments.count > 1 && [arguments[1] isEqual:@"acp"]);
    _finishInput = NO; _needsRedraw = NO; [self clearInputLine];
    return YES;
}

- (void)dealloc { [_job cancel]; if (_peer >= 0) close(_peer); }
#if BERRRY_CLAUDE_HOST
- (BerrryClaudeWarm *)takeClaudeWarm {
    BerrryClaudeWarm *warm = _claudeWarm;
    _claudeWarm = nil; _claudeWarmDirectory = nil; _claudeWarmEnvironment = nil;
    return warm;
}
// At the prompt: keep one warm context for the current directory and
// environment (a `cd` or `export` replaces it).
- (void)keepClaudeWarm {
    if (!BerrryClaudeWarmEnabled(_environment)) { [[self takeClaudeWarm] discard]; return; }
    if (_claudeWarmDirectory && [_claudeWarmDirectory isEqual:_directory] &&
        (_claudeWarmEnvironment == _environment || [_claudeWarmEnvironment isEqual:_environment])) return;
    [[self takeClaudeWarm] discard];
    _claudeWarm = BerrryClaudePrewarm(_directory, _environment);
    _claudeWarmDirectory = [_directory copy] ?: @""; _claudeWarmEnvironment = _environment;
}
- (BOOL)claudeWarmReady { return _claudeWarm.ready; }
#else
- (BOOL)claudeWarmReady { return NO; }
#endif
- (void)stop {
    self.closed = YES;
#if BERRRY_CLAUDE_HOST
    [[self takeClaudeWarm] discard];
#endif
    [_queuedInput removeAllObjects]; _queuedOffset = 0; _queuedBytes = 0;
    [_job cancel];
    [_shell close]; _shell = nil;
    if (_peer >= 0) { close(_peer); _peer = -1; }
}
- (void)appendOutput:(NSData *)data {
    const unsigned char *bytes = data.bytes;
    for (NSUInteger i = 0; i < data.length; i++) {
        if (bytes[i] == '\n' && !_previousCR) [_outgoing appendBytes:"\r" length:1];
        [_outgoing appendBytes:bytes + i length:1];
        _previousCR = bytes[i] == '\r';
    }
}
- (void)text:(NSString *)text { [self appendOutput:[text dataUsingEncoding:NSUTF8StringEncoding]]; }
- (void)resizeColumns:(int)columns rows:(int)rows {
    _columns = MAX(1, MIN(9999, columns)); _rows = MAX(1, MIN(9999, rows));
    [_job resizeColumns:_columns rows:_rows];
    if (!_job && _line.length) _needsRedraw = YES;
}
- (BOOL)enqueueData:(NSData *)data literal:(BOOL)literal {
    if (self.closed || ![data isKindOfClass:NSData.class]) return NO;
    if (data.length > 4*1024*1024 - _queuedBytes || _queuedInput.count >= 8192) {
        [self text:@"\n[Input queue full: write rejected]\n"]; _needsRedraw = YES;
        return NO;
    }
    if (data.length) { [_queuedInput addObject:@{@"data":[data copy], @"literal":@(literal), @"job":literal ? (id)_job : NSNull.null}]; _queuedBytes += data.length; }
    return YES;
}
- (BOOL)enqueueInput:(NSData *)data { return [self enqueueData:data literal:NO]; }
- (BOOL)enqueueReply:(NSData *)data {
    if (!_job || _job.finished || _finishInput) return NO;
    return [self enqueueData:data literal:YES];
}
- (BOOL)enqueuePaste:(NSData *)data {
    // Only negotiated pastes use this entry point. The framing must reach the
    // program unchanged, bypassing local line editing and control-byte handling.
    if (!_job && data.length >= 12) data = [data subdataWithRange:NSMakeRange(6, data.length-12)];
    return [self enqueueData:data literal:_job != nil];
}
// Raw line discipline: Fx's full-screen forms always, other jobs while they
// hold their terminal in raw mode (Claude's Ink UI, via setRawMode).
- (BOOL)rawScreenJob { return _job && (_screenJob || _job.rawTerminalInput); }
- (void)control:(unsigned char)byte {
    if (self.closed) return;
    // The full-screen UI owns Ctrl-C (raw mode, no ISIG); it is ordinary input.
    if (byte != 3 || self.rawScreenJob) { [self enqueueInput:[NSData dataWithBytes:&byte length:1]]; return; }
    if (byte == 3) {
        [_queuedInput removeAllObjects]; _queuedOffset = 0; _queuedBytes = 0;
        // Discard queued typeahead when cancelling, including bytes that did
        // not fit the job's bounded input queue. Control events never block.
        char discarded[4096];
        while (read(_peer, discarded, sizeof(discarded)) > 0) {}
    }
    [self inputByte:byte];
}
- (void)inputByte:(unsigned char)byte {
    if (self.rawScreenJob) {
        // Raw terminal: no CR mapping, no echo, no local Ctrl-C/Ctrl-D meaning.
        // Fx and Claude quit on their own second Ctrl-C; a third in a row means
        // the program is stuck.
        _screenInterrupts = byte == 3 ? _screenInterrupts + 1 : 0;
        if (_screenInterrupts >= 3) {
            _screenInterrupts = 0;
            [_job cancel]; [_jobInput setLength:0]; [self text:@"^C\n"];
        } else if (_jobInput.length < 65536) [_jobInput appendBytes:&byte length:1];
        return;
    }
    if (byte == '\n' && _inputCR) { _inputCR = NO; return; }
    _inputCR = byte == '\r';
    if (_job) {
        if (byte == 3) {
            [_job cancel]; [_jobInput setLength:0]; [self clearInputLine]; [self text:@"^C\n"];
        } else if (_rawJobInput) {
            if (byte == 4) _finishInput = YES;
            else if (!_finishInput && _jobInput.length < 65536) {
                if (byte == '\r') byte = '\n';
                [_jobInput appendBytes:&byte length:1];
            }
        } else if (!_finishInput) [self canonicalInputByte:byte];
        return;
    }
    if (byte == 3) _escape = 0;
    if (_escape) {
        if (_escape == 1 && (byte == '[' || byte == 'O')) {
            _escape = 2; [_sequence setString:@""];
        } else if (_escape == 1) _escape = 0;
        else if (byte >= 0x40 && byte <= 0x7e) {
            if (byte == 'A') [self historyMove:-1];
            else if (byte == 'B') [self historyMove:1];
            else if (byte == 'C') [self moveCursor:1];
            else if (byte == 'D') [self moveCursor:-1];
            else if (byte == 'H') { _cursor = 0; _needsRedraw = YES; }
            else if (byte == 'F') { _cursor = _line.length; _needsRedraw = YES; }
            else if (byte == '~') {
                if ([_sequence isEqualToString:@"3"]) [self deleteForward];
                else if ([_sequence isEqualToString:@"1"] || [_sequence isEqualToString:@"7"]) { _cursor = 0; _needsRedraw = YES; }
                else if ([_sequence isEqualToString:@"4"] || [_sequence isEqualToString:@"8"]) { _cursor = _line.length; _needsRedraw = YES; }
            }
            _escape = 0;
        } else if (_sequence.length < 16) [_sequence appendFormat:@"%c", byte];
        else _escape = 0;
        return;
    }
    if (byte == 27) { _escape = 1; return; }
    if (byte == 3) {
        [_line setString:@""]; [_pendingUTF8 setLength:0]; _cursor = 0;
        _historyIndex = _history.count; _draft = nil; _needsRedraw = NO;
        [self text:@"^C\n$ "]; return;
    }
    if (byte == 4) {
        if (!_line.length) [self stop]; else [self deleteForward];
        return;
    }
    if (byte == 1) { _cursor = 0; _needsRedraw = YES; return; }
    if (byte == 5) { _cursor = _line.length; _needsRedraw = YES; return; }
    if (byte == 16 || byte == 14) { [self historyMove:byte == 16 ? -1 : 1]; return; }
    if (byte == 21 || byte == 11) {
        NSRange range = byte == 21 ? NSMakeRange(0, _cursor) : NSMakeRange(_cursor, _line.length - _cursor);
        [_line deleteCharactersInRange:range];
        if (byte == 21) _cursor = 0;
        _needsRedraw = YES; return;
    }
    if (byte == 127 || byte == 8) {
        if (_pendingUTF8.length) { [_pendingUTF8 setLength:0]; return; }
        if (_cursor) {
            NSRange range = [_line rangeOfComposedCharacterSequenceAtIndex:_cursor - 1];
            [_line deleteCharactersInRange:range]; _cursor = range.location;
            _needsRedraw = YES;
        }
        return;
    }
    if (byte == '\r' || byte == '\n') {
        // Editing uses a horizontal viewport, but the committed transcript must
        // retain the entire command. Let the terminal wrap it naturally.
        _needsRedraw = NO;
        [self text:[NSString stringWithFormat:@"\r\033[2K%@%@\n", _columns >= 4 ? @"$ " : @"", _line]];
        NSString *command = [_line copy];
        BOOL invalid = _pendingUTF8.length != 0;
        [_pendingUTF8 setLength:0]; [_line setString:@""]; _cursor = 0;
        _historyIndex = _history.count; _draft = nil;
        if (invalid) { [self text:@"Invalid UTF-8 input\n$ "]; return; }
        if (!command.length) { [self text:@"$ "]; return; }
        if ([command isEqualToString:@"exit"]) { [self stop]; return; }
        if (![_history.lastObject isEqualToString:command]) {
            [_history addObject:command];
            if (_history.count > 100) [_history removeObjectAtIndex:0];
        }
        _historyIndex = _history.count;
        NSError *error;
        NSArray<NSString *> *fxArguments;
        _rawJobInput = _screenJob = NO; _screenInterrupts = 0; [self clearInputLine];
        NSArray<NSArray<NSString *> *> *stages;
        NSArray<NSDictionary *> *items;
        // just-bash runs the line unless it is one terminal program alone
        // (BerrryShellLineWantsTerminal): claude, codex, fx, js... keep the
        // native starters below, with the warm Claude context and raw keys.
        if (BerrryTerminalShellUsesJustBash(_environment) && !BerrryShellLineWantsTerminal(command)) {
            if (!_shell) _shell = [[BerrryShellTab alloc] initInteractive:YES];
            _job = [_shell startLine:command directory:_directory environment:_environment columns:_columns rows:_rows error:&error];
        } else if (BerrryParseCommandList(command, &items, &error)) {
            if (items) _job = BerrryStartCommandList(items, _directory, _environment, _columns, _rows, &error);
        } else if (([command containsString:@"&&"] || [command containsString:@"||"] || [command containsString:@";"]) &&
                   BerrryParseShellCommandList(command, &items, NULL) && items) {
            // A native-only `a && b`, `a || b` or `a; b` list: ios_system runs
            // only the first command of it, so run it as `sh -c` does for
            // Codex (BerrryStartShellScript). The rescue rollback relies on
            // this. A list the parser refuses still goes to ios_system.
            _job = BerrryStartCommandList(items, _directory, _environment, _columns, _rows, &error);
        } else if (BerrryParseMixedPipeline(command, &stages, &error)) {
            if (stages) _job = BerrryStartMixedPipeline(stages, _directory, _environment, _columns, _rows, &error);
        } else if (BerrryParseFxCommand(command, &fxArguments, &error)) {
            _screenJob = BerrryFxArgumentsUseTerminal(fxArguments); _screenInterrupts = 0;
            _rawJobInput = _screenJob || (fxArguments.count > 1 && [fxArguments[1] isEqual:@"acp"]);
            if (fxArguments) _job = BerrryStartFxTerminalCommandWithSize(fxArguments, _directory, _environment, _columns, _rows, &error);
        } else if (BerrryParseDirectCommand(command, @"js", &fxArguments, NULL) && fxArguments) {
            _job = BerrryStartJSCommandWithSize(fxArguments, _directory, _environment, _columns, _rows, &error);
        } else if (BerrryParseCodexCommand(command, &fxArguments, &error)) {
            if (fxArguments) _job = BerrryStartCodexCommandWithSize(fxArguments, _directory, _environment, nil, _columns, _rows, &error);
#if BERRRY_CLAUDE_HOST
        } else if (BerrryParseDirectCommand(command, @"claude", &fxArguments, NULL) && fxArguments) {
            _job = BerrryStartClaudeCommandWarm(fxArguments, _directory, _environment, _columns, _rows, [self takeClaudeWarm], &error);
#endif
        } else {
            _job = [BerrryCommandJob startCommand:command directory:_directory environment:_environment columns:_columns rows:_rows error:&error];
        }
        _finishInput = NO;
        if (!_job) [self text:[NSString stringWithFormat:@"%@\n$ ", error.localizedDescription]];
        return;
    }
    if (byte >= 32 && [_line lengthOfBytesUsingEncoding:NSUTF8StringEncoding] < 65536) {
        [_pendingUTF8 appendBytes:&byte length:1];
        NSString *text = [[NSString alloc] initWithData:_pendingUTF8 encoding:NSUTF8StringEncoding];
        if (text) {
            [_line insertString:text atIndex:_cursor]; _cursor += text.length;
            [_pendingUTF8 setLength:0]; _needsRedraw = YES;
        } else if (_pendingUTF8.length >= 4) {
            [_pendingUTF8 setLength:0]; [self text:@"\a"];
        }
    }
}
- (void)clearInputLine {
    [_inputLine setString:@""]; [_inputUTF8 setLength:0];
    _inputLineBytes = 0; _inputOverflow = NO; _inputEscape = 0;
}
- (void)eraseInputCharacter {
    if (_inputUTF8.length) { [_inputUTF8 setLength:0]; return; }
    if (!_inputLine.length) return;
    NSRange range = [_inputLine rangeOfComposedCharacterSequenceAtIndex:_inputLine.length - 1];
    NSString *removed = [_inputLine substringWithRange:range];
    _inputLineBytes -= [removed lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
    NSUInteger cells = lineWidth(removed);
    [_inputLine deleteCharactersInRange:range];
    for (NSUInteger i = 0; i < cells; ++i) [self text:@"\b \b"];
    _inputOverflow = NO;
}
- (void)canonicalInputByte:(unsigned char)byte {
    if (_inputEscape) {
        if (_inputEscape == 1 && (byte == '[' || byte == 'O')) _inputEscape = 2;
        else if (_inputEscape == 1 || (byte >= 0x40 && byte <= 0x7e) || _inputEscape >= 18) _inputEscape = 0;
        else ++_inputEscape;
        return;
    }
    if (byte == 27) { _inputEscape = 1; return; }
    if (byte == 127 || byte == 8) { [self eraseInputCharacter]; return; }
    if (byte == 21) {
        [_inputUTF8 setLength:0];
        while (_inputLine.length) [self eraseInputCharacter];
        return;
    }
    if (byte == 4 || byte == '\r' || byte == '\n') {
        if (_inputUTF8.length) { [_inputUTF8 setLength:0]; [self text:@"\a"]; return; }
        if (byte == 4 && !_inputLine.length) { _finishInput = YES; return; }
        NSData *data = [_inputLine dataUsingEncoding:NSUTF8StringEncoding];
        NSUInteger extra = byte == 4 ? 0 : 1;
        if (_jobInput.length + data.length + extra > 65536) { [self text:@"\a"]; return; }
        [_jobInput appendData:data];
        if (extra) { [_jobInput appendBytes:"\n" length:1]; [self text:@"\n"]; }
        [self clearInputLine];
        return;
    }
    if (byte < 32 && byte != '\t') return;
    // Bound an editable line independently of the downstream byte queue.
    [_inputUTF8 appendBytes:&byte length:1];
    NSString *text = [[NSString alloc] initWithData:_inputUTF8 encoding:NSUTF8StringEncoding];
    if (text) {
        if (_inputLineBytes + _inputUTF8.length > 4095) {
            [_inputUTF8 setLength:0];
            if (!_inputOverflow) [self text:@"\a"];
            _inputOverflow = YES; return;
        }
        [_inputLine appendString:text]; _inputLineBytes += _inputUTF8.length;
        [_inputUTF8 setLength:0]; [self text:[text isEqual:@"\t"] ? @"^I" : text];
    } else if (_inputUTF8.length >= 4) { [_inputUTF8 setLength:0]; [self text:@"\a"]; }
}
- (void)moveCursor:(int)direction {
    if (direction < 0 && _cursor) _cursor = [_line rangeOfComposedCharacterSequenceAtIndex:_cursor - 1].location;
    else if (direction > 0 && _cursor < _line.length) _cursor = NSMaxRange([_line rangeOfComposedCharacterSequenceAtIndex:_cursor]);
    _needsRedraw = YES;
}
- (void)deleteForward {
    if (_cursor < _line.length) {
        [_line deleteCharactersInRange:[_line rangeOfComposedCharacterSequenceAtIndex:_cursor]];
        _needsRedraw = YES;
    }
}
- (void)historyMove:(int)direction {
    if (!_history.count) return;
    if (_historyIndex == _history.count && direction < 0) _draft = [_line copy];
    if (direction < 0 && _historyIndex) _historyIndex--;
    else if (direction > 0 && _historyIndex < _history.count) _historyIndex++;
    else return;
    [_line setString:_historyIndex == _history.count ? (_draft ?: @"") : _history[_historyIndex]];
    [_pendingUTF8 setLength:0]; _cursor = _line.length; _needsRedraw = YES;
}
// Match the canvas terminal's codepoint widths, including its wide/combining ranges.
static NSUInteger lineWidth(NSString *text) {
    NSUInteger width = 0;
    for (NSUInteger i = 0; i < text.length; i++) {
        uint32_t cp = [text characterAtIndex:i];
        if (cp == '\t') { width += 2; continue; }
        if (CFStringIsSurrogateHighCharacter(cp) && i + 1 < text.length)
            cp = CFStringGetLongCharacterForSurrogatePair(cp, [text characterAtIndex:++i]);
        if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x1ab0 && cp <= 0x1aff) ||
            (cp >= 0x1dc0 && cp <= 0x1dff) || (cp >= 0x20d0 && cp <= 0x20ff) ||
            (cp >= 0xfe20 && cp <= 0xfe2f)) continue;
        BOOL wide = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2329 && cp <= 0x232a) ||
            (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
            (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) ||
            (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
            (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) ||
            (cp >= 0x20000 && cp <= 0x3fffd);
        width += wide ? 2 : 1;
    }
    return width;
}
- (void)redrawLine {
    if (!_needsRedraw) return;
    _needsRedraw = NO;
    NSString *prompt = _columns >= 4 ? @"$ " : @"";
    NSUInteger available = MAX(1, _columns - (int)prompt.length - 1);
    NSUInteger start = _cursor, width = 0;
    // A horizontal viewport avoids leaving wrapped fragments after deletion.
    while (start) {
        NSRange previous = [_line rangeOfComposedCharacterSequenceAtIndex:start - 1];
        NSUInteger cells = lineWidth([_line substringWithRange:previous]);
        if (width + cells >= available) break;
        width += cells; start = previous.location;
    }
    NSUInteger end = _cursor, total = width;
    while (end < _line.length) {
        NSRange next = [_line rangeOfComposedCharacterSequenceAtIndex:end];
        NSUInteger cells = lineWidth([_line substringWithRange:next]);
        if (total + cells > available) break;
        total += cells; end = NSMaxRange(next);
    }
    [self text:[NSString stringWithFormat:@"\r\033[2K%@%@\r", prompt, [_line substringWithRange:NSMakeRange(start, end - start)]]];
    NSUInteger column = prompt.length + width;
    if (column) [self text:[NSString stringWithFormat:@"\033[%luC", (unsigned long)column]];
}
- (void)pump {
    if (self.closed) return;
    // Cap work per display tick and leave bytes in the sockets for backpressure.
    unsigned char bytes[4096];
    if (_outgoing.length < 262144 && _jobInput.length < 61440) {
        ssize_t count = read(_peer, bytes, sizeof(bytes));
        if (!count) { [self stop]; return; }
        if (count < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) { [self stop]; return; }
        for (ssize_t i = 0; i < count && !self.closed; i++) [self inputByte:bytes[i]];
        if (count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) && _queuedInput.count) {
            NSUInteger budget = sizeof(bytes);
            while (_queuedInput.count && budget && !self.closed) {
                NSDictionary *entry = _queuedInput.firstObject;
                NSData *data = entry[@"data"];
                BOOL literal = [entry[@"literal"] boolValue];
                NSUInteger queued = MIN(budget, data.length - _queuedOffset);
                budget -= queued;
                [data getBytes:bytes range:NSMakeRange(_queuedOffset, queued)];
                _queuedOffset += queued; _queuedBytes -= queued;
                if (_queuedOffset == data.length) { [_queuedInput removeObjectAtIndex:0]; _queuedOffset = 0; }
                if (literal) {
                    // If the target exited, discard its remaining input rather than
                    // interpreting pasted program data as commands at the prompt.
                    if (_job && _job == entry[@"job"] && !_finishInput) {
                        _inputCR = NO;
                        [_jobInput appendBytes:bytes length:queued];
                    }
                } else for (NSUInteger i = 0; i < queued && !self.closed; i++) [self inputByte:bytes[i]];
            }
        }
    }
    if (self.closed) return;
    if (_job) {
        if (_jobInput.length) {
            NSInteger count = [_job writeInput:_jobInput];
            if (count > 0) [_jobInput replaceBytesInRange:NSMakeRange(0, count) withBytes:NULL length:0];
            else if (count < 0) [_jobInput setLength:0];
        }
        if (_finishInput && !_jobInput.length) [_job finishInput];
        if (_outgoing.length < 262144) {
            NSData *output = _job.readOutput, *errors = _job.readError;
            [self appendOutput:output]; [self appendOutput:errors];
            // Wait for both stream buffers to drain even after the worker exits.
            if (_job.finished && !output.length && !errors.length) {
                if (_job.workingDirectory) _directory = _job.workingDirectory;
                _environment = _job.environment;
                [self text:@BERRRY_TERMINAL_PROMPT_RESET];
                if (_job.exitStatus) [self text:[NSString stringWithFormat:@"[exit %d]\n", _job.exitStatus]];
                _job = nil; [_jobInput setLength:0]; [self clearInputLine]; [self text:@"$ "];
            }
        }
    }
    if (!_job) [self redrawLine];
#if BERRRY_CLAUDE_HOST
    if (!_job && !self.closed) [self keepClaudeWarm];
#endif
    if (_outgoing.length) {
        ssize_t count = write(_peer, _outgoing.bytes, _outgoing.length);
        if (count > 0) [_outgoing replaceBytesInRange:NSMakeRange(0, count) withBytes:NULL length:0];
        else if (count < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) [self stop];
    }
}
@end
