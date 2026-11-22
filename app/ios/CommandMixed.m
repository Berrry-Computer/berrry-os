#import "CommandMixed.h"
#import "VirtualPaths.h"
#import "CommandFx.h"
#import "CommandJS.h"
#include <poll.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <string.h>
#include <sys/stat.h>

static const size_t streamCap = 1024 * 1024;
// A deferred native group has no reader yet, so everything upstream writes is
// held here until it starts.
static const size_t deferredCap = 64 * 1024 * 1024;

static NSError *mixedError(int code, NSString *message) {
    return [NSError errorWithDomain:NSPOSIXErrorDomain code:code userInfo:@{NSLocalizedDescriptionKey:message}];
}

static BOOL embeddedStage(NSArray<NSString *> *stage) {
    return [stage.firstObject isEqual:@"fx"] || [stage.firstObject isEqual:@"js"];
}

BOOL BerrryPipelineNeedsMixed(NSArray<NSArray<NSString *> *> *stages) {
    if (stages.count < 2) return NO;
    for (NSArray *stage in stages) if ([stage isKindOfClass:NSArray.class] && embeddedStage(stage)) return YES;
    return NO;
}

BOOL BerrryParseMixedPipeline(NSString *command, NSArray<NSArray<NSString *> *> **stages, NSError **error) {
    if (stages) *stages = nil;
    NSMutableArray<NSArray<NSString *> *> *result = [NSMutableArray array];
    NSMutableArray<NSString *> *words = [NSMutableArray array];
    NSMutableString *word = [NSMutableString string];
    unichar quote = 0;
    BOOL started = NO, sawPipe = NO;
    NSString *failure = nil;
    for (NSUInteger i = 0; i <= command.length; ++i) {
        unichar c = i < command.length ? [command characterAtIndex:i] : 0;
        if (!c && i < command.length) { failure = @"NUL byte in pipeline"; break; }
        BOOL space = c == ' ' || c == '\t';
        BOOL pipe = c == '|';
        BOOL operator = c && !pipe && [@"&;<>()\n\r" rangeOfString:[NSString stringWithCharacters:&c length:1]].location != NSNotFound;
        if (!quote && (!c || space || pipe || operator)) {
            if (started) { [words addObject:[word copy]]; [word setString:@""]; started = NO; }
            if (pipe) sawPipe = YES;
            if (pipe || !c) {
                if (!words.count) { failure = failure ?: @"Empty pipeline stage"; if (!c) break; continue; }
                [result addObject:[words copy]]; [words removeAllObjects];
                if (!c) break;
                // `||` is an operator, not two pipes.
                if (i + 1 < command.length && [command characterAtIndex:i + 1] == '|') failure = failure ?: @"|| is not supported in fx/js pipelines";
            }
            if (operator) failure = failure ?: @"Redirection and compound commands are not supported in fx/js pipelines";
            continue;
        }
        if (!c) { failure = failure ?: @"Unclosed quote in pipeline"; break; }
        started = YES;
        if (c == '\\' && quote != '\'') {
            if (++i == command.length) { failure = failure ?: @"Trailing escape in pipeline"; break; }
            unichar next = [command characterAtIndex:i];
            if (quote == '"' && next != '"' && next != '\\' && next != '$' && next != '`' && next != '\n')
                [word appendString:@"\\"];
            if (next != '\n') [word appendFormat:@"%C", next];
        } else if (c == quote) quote = 0;
        else if (!quote && (c == '\'' || c == '"')) quote = c;
        // As in sh, ~ expands only at the start of a word: `columns~int` is literal.
        else if (quote != '\'' && (c == '$' || c == '`' || (!quote && (c == '*' || c == '?' || c == '[' || (c == '~' && !word.length))))) {
            failure = failure ?: @"Shell expansion is not supported in fx/js pipelines; quote literal arguments with single quotes";
            [word appendFormat:@"%C", c];
        } else [word appendFormat:@"%C", c];
    }
    // Decide on the words we could read: only pipelines naming fx/js are ours.
    NSMutableArray *candidate = [result mutableCopy];
    if (words.count) [candidate addObject:words];
    BOOL ours = NO;
    for (NSArray *stage in candidate) if (embeddedStage(stage)) ours = YES;
    if (!ours || !sawPipe) return NO;
    if (failure) { if (error) *error = mixedError(EINVAL, failure); return YES; }
    if (stages) *stages = result;
    return YES;
}

@interface BerrryMixedLink : NSObject {
@public
    int src, dst;
    BOOL ownsSrc, ownsDst, srcDone, dstDone;
    NSInteger from, to; // group indexes; -1 is the mixed job's own stream
    BOOL errors;
    NSMutableData *buffer;
}
@end
@implementation BerrryMixedLink
@end

static BOOL nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL);
    return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

static void finishSource(BerrryMixedLink *link) {
    if (link->srcDone) return;
    link->srcDone = YES;
    if (link->ownsSrc) close(link->src);
}
static void finishDestination(BerrryMixedLink *link) {
    if (link->dstDone) return;
    link->dstDone = YES;
    [link->buffer setLength:0];
    if (link->ownsDst && link->dst >= 0) close(link->dst);
}

static BerrryCommandJob *startGroup(NSArray<NSArray<NSString *> *> *group, BerrryCommandJob *parent, NSError **error) {
    int columns, rows; [parent getColumns:&columns rows:&rows];
    NSString *directory = parent.workingDirectory;
    NSDictionary *environment = parent.environment;
    NSArray *stage = group.firstObject;
    BerrryCommandJob *child;
    if (group.count == 1 && [stage.firstObject isEqual:@"fx"])
        child = BerrryStartFxCommandWithSize(stage, directory, environment, nil, columns, rows, error);
    else if (group.count == 1 && [stage.firstObject isEqual:@"js"])
        child = BerrryStartJSCommandWithSize(stage, directory, environment, columns, rows, error);
    else
        child = [BerrryCommandJob startPipeline:group directory:directory environment:environment columns:columns rows:rows charge:NULL context:NULL error:error];
    [child inheritTerminalSizeFrom:parent];
    return child;
}

static int runMixed(BerrryCommandJob *job, NSArray<NSArray<NSArray<NSString *> *> *> *groups, int input, int output, int errors,
                    BerrryCommandJob *__strong *lastChild) {
    NSUInteger count = groups.count;
    __strong BerrryCommandJob *children[64] = {nil}; // nil until the group starts
    NSMutableArray<BerrryMixedLink *> *links = [NSMutableArray array];
    // stdin of group i is fed by the link whose `to` is i.
    NSMutableArray<BerrryMixedLink *> *feeds = [NSMutableArray array];
    for (NSUInteger i = 0; i < count; i++) {
        BerrryMixedLink *link = [BerrryMixedLink new];
        link->src = i ? -1 : input; link->dst = -1;
        link->from = (NSInteger)i - 1; link->to = i;
        link->buffer = [NSMutableData data];
        [links addObject:link]; [feeds addObject:link];
    }
    BerrryMixedLink *last = [BerrryMixedLink new];
    last->src = -1; last->dst = output; last->from = count - 1; last->to = -1;
    last->buffer = [NSMutableData data];
    [links addObject:last];
    if (!nonblocking(input) || !nonblocking(output) || !nonblocking(errors)) {
        dprintf(errors, "pipeline: cannot configure streams\n"); return 126;
    }
    BOOL stopped = NO, cancelled = NO;
    int status = 0;
    for (;;) {
        if (job.cancelled && !stopped) { stopped = YES; status = 130; }
        // A native group shares ios_system's serialized queue with every native
        // command Fx or JS runs, so it starts only once everything upstream
        // has finished. fx/js groups start at once.
        for (NSUInteger i = 0; i < count && !stopped; i++) {
            if (children[i]) continue;
            BOOL native = !(groups[i].count == 1 && embeddedStage(groups[i].firstObject));
            BOOL ready = YES;
            if (native) for (NSUInteger j = 0; j < i; j++)
                if (!children[j] || !children[j].finished) ready = NO;
            if (!ready) continue;
            NSError *error;
            BerrryCommandJob *child = startGroup(groups[i], job, &error);
            int fds[3];
            if (!child || ![child takeBlockingStandardDescriptors:fds error:&error]) {
                [child cancel];
                dprintf(errors, "pipeline: %s: %s\n", groups[i].firstObject.firstObject.UTF8String,
                        error.localizedDescription.UTF8String ?: "cannot start");
                stopped = YES; status = 126; break;
            }
            children[i] = child;
            BerrryMixedLink *feed = feeds[i];
            feed->dst = fds[0]; feed->ownsDst = YES;
            BerrryMixedLink *next = i + 1 < count ? feeds[i + 1] : last;
            next->src = fds[1]; next->ownsSrc = YES;
            BerrryMixedLink *diagnostics = [BerrryMixedLink new];
            diagnostics->src = fds[2]; diagnostics->ownsSrc = YES; diagnostics->dst = errors;
            diagnostics->from = i; diagnostics->to = -1; diagnostics->errors = YES;
            diagnostics->buffer = [NSMutableData data];
            [links addObject:diagnostics];
            if (!nonblocking(fds[0]) || !nonblocking(fds[1]) || !nonblocking(fds[2])) {
                dprintf(errors, "pipeline: cannot configure streams\n");
                stopped = YES; status = 126; break;
            }
        }
        if (stopped && !cancelled) {
            cancelled = YES;
            for (NSUInteger i = 0; i < count; i++) [children[i] cancel];
        }
        BOOL running = NO;
        for (NSUInteger i = 0; i < count; i++) if (children[i] && !children[i].finished) running = YES;
        BOOL pending = NO;
        struct pollfd fds[256]; __unsafe_unretained BerrryMixedLink *owners[256]; nfds_t used = 0;
        for (BerrryMixedLink *link in links) {
            BOOL toStarted = link->to < 0 || children[link->to] != nil;
            BOOL fromStarted = link->from < 0 || children[link->from] != nil;
            // A finished reader ends its feed; its writer is cancelled, as a
            // closed pipe would end it. The mixed job's own stdin just stops.
            if (link->to >= 0 && toStarted && children[link->to].finished && !link->dstDone) {
                finishDestination(link);
                if (link->from >= 0) [children[link->from] cancel];
                else link->srcDone = YES;
            }
            if (link->to >= 0 && !toStarted && stopped) { link->dstDone = YES; [link->buffer setLength:0]; }
            if (link->from >= 0 && !fromStarted && stopped) link->srcDone = YES;
            if (link->dstDone && !link->srcDone && link->from >= 0) finishSource(link);
            if (link->srcDone && !link->buffer.length && !link->dstDone && link->dst >= 0) {
                if (link->ownsDst) finishDestination(link); else link->dstDone = YES;
            }
            if (link->from < 0 && link->to >= 0 && link->srcDone && link->dstDone) continue;
            if (!link->srcDone || (link->buffer.length && !link->dstDone)) {
                if (link->from >= 0 || link->to < 0) pending = YES;
            }
            size_t cap = link->dst < 0 ? deferredCap : streamCap;
            if (link->buffer.length >= deferredCap && link->dst < 0 && !stopped) {
                dprintf(errors, "pipeline: more than 64 MiB waiting for a native stage\n");
                stopped = YES; status = 1;
            }
            if (used + 2 > 256) continue;
            if (!link->srcDone && link->src >= 0 && link->buffer.length < cap) {
                fds[used] = (struct pollfd){link->src, POLLIN, 0}; owners[used++] = link;
            }
            if (link->buffer.length && link->dst >= 0 && !link->dstDone) {
                fds[used] = (struct pollfd){link->dst, POLLOUT, 0}; owners[used++] = link;
            }
        }
        if (!running && !pending) {
            BOOL unstarted = NO;
            for (NSUInteger i = 0; i < count; i++) if (!children[i]) unstarted = YES;
            if (!unstarted || stopped) break;
        }
        if (poll(fds, used, 20) < 0 && errno != EINTR) break;
        for (nfds_t i = 0; i < used; i++) {
            BerrryMixedLink *link = owners[i];
            if (fds[i].events == POLLIN && (fds[i].revents & (POLLIN | POLLHUP | POLLERR))) {
                char bytes[16384];
                ssize_t amount = read(link->src, bytes, sizeof(bytes));
                if (amount > 0) { if (!link->dstDone) [link->buffer appendBytes:bytes length:amount]; }
                else if (amount == 0 || (errno != EAGAIN && errno != EINTR)) finishSource(link);
            } else if (fds[i].events == POLLOUT && (fds[i].revents & (POLLOUT | POLLHUP | POLLERR))) {
                ssize_t amount = write(link->dst, link->buffer.bytes, link->buffer.length);
                if (amount > 0) [link->buffer replaceBytesInRange:NSMakeRange(0, amount) withBytes:NULL length:0];
                else if (amount < 0 && errno != EAGAIN && errno != EINTR) {
                    // A reader that went away: drop what it would have read.
                    if (link->ownsDst) finishDestination(link);
                    else { link->dstDone = YES; [link->buffer setLength:0]; }
                    if (!link->errors && link->from >= 0) [children[link->from] cancel];
                }
            }
        }
    }
    for (BerrryMixedLink *link in links) { finishSource(link); if (link->ownsDst) finishDestination(link); }
    for (NSUInteger i = 0; i < count; i++) [children[i] waitUntilFinished];
    if (lastChild) *lastChild = children[count - 1];
    if (status) return status;
    return children[count - 1] ? children[count - 1].exitStatus : 126;
}

// Consecutive native stages share one ios_system group; each fx/js stage is
// its own group. nil (with error) for malformed stages.
static NSArray<NSArray<NSArray<NSString *> *> *> *groupStages(NSArray<NSArray<NSString *> *> *stages, NSError **error) {
    NSMutableArray<NSArray<NSArray<NSString *> *> *> *groups = [NSMutableArray array];
    NSMutableArray<NSArray<NSString *> *> *native = [NSMutableArray array];
    for (NSArray<NSString *> *stage in stages) {
        if (![stage isKindOfClass:NSArray.class] || !stage.count) {
            if (error) *error = mixedError(EINVAL, @"Empty pipeline stage");
            return nil;
        }
        if (embeddedStage(stage)) {
            if (native.count) { [groups addObject:[native copy]]; [native removeAllObjects]; }
            [groups addObject:@[[stage copy]]];
        } else [native addObject:[stage copy]];
    }
    if (native.count) [groups addObject:[native copy]];
    return groups;
}

BerrryCommandJob *BerrryStartMixedPipeline(NSArray<NSArray<NSString *> *> *stages, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error) {
    if (![stages isKindOfClass:NSArray.class] || stages.count < 2 || stages.count > 64) {
        if (error) *error = mixedError(EINVAL, @"A pipeline needs 2 to 64 stages");
        return nil;
    }
    NSArray *groups = groupStages(stages, error);
    if (!groups) return nil;
    return [BerrryCommandJob startIsolatedArguments:stages.firstObject directory:directory environment:environment
                                            columns:columns rows:rows
                                             runner:^int(BerrryCommandJob *job, NSArray<NSString *> *arguments, int input, int output, int errors) {
        return runMixed(job, groups, input, output, errors, NULL);
    } error:error];
}

#pragma mark - Command lists

// Tokens are NSString words, or BerrryListOperator for unquoted operators.
@interface BerrryListOperator : NSObject
@property(nonatomic, copy) NSString *name;
@end
@implementation BerrryListOperator
@end

static BerrryListOperator *listOperator(NSString *name) {
    BerrryListOperator *op = [BerrryListOperator new]; op.name = name; return op;
}

static NSArray *tokenizeList(NSString *command, BOOL *sawOperator, NSString **failure) {
    *sawOperator = NO;
    NSMutableArray *tokens = [NSMutableArray array];
    NSMutableString *word = [NSMutableString string];
    unichar quote = 0;
    BOOL started = NO, quoted = NO;
    NSString *problem = nil;
    for (NSUInteger i = 0; i <= command.length; ++i) {
        unichar c = i < command.length ? [command characterAtIndex:i] : 0;
        unichar next = i + 1 < command.length ? [command characterAtIndex:i + 1] : 0;
        if (!c && i < command.length) { problem = @"NUL byte in command"; break; }
        if (!quote && (!c || c == ' ' || c == '\t' || [@"|&;<>()\n\r" rangeOfString:[NSString stringWithCharacters:&c length:1]].location != NSNotFound)) {
            NSString *op = nil;
            // A run of digits touching > or < is a descriptor, as in sh.
            BOOL digits = started && !quoted && word.length && (c == '>' || c == '<');
            for (NSUInteger d = 0; digits && d < word.length; d++)
                if (!isdigit([word characterAtIndex:d])) digits = NO;
            if (digits) {
                NSString *fd = [word copy];
                started = NO; [word setString:@""];
                unichar after = i + 3 < command.length ? [command characterAtIndex:i + 3] : 0;
                if (c == '<' && ![fd isEqual:@"0"]) problem = problem ?: @"Only stdin (0<) can be redirected for reading with fx/js";
                else if (c == '>' && [fd isEqual:@"2"] && next == '&') {
                    BOOL one = i + 2 < command.length && [command characterAtIndex:i + 2] == '1';
                    if (one && (!after || [@" \t;|&<>()" rangeOfString:[NSString stringWithCharacters:&after length:1]].location != NSNotFound)) { op = @"2>&1"; i += 2; }
                    else problem = problem ?: @"Only 2>&1 descriptor duplication is supported with fx/js";
                } else if (c == '>' && [fd isEqual:@"2"]) {
                    if (next == '>') { op = @"2>>"; i++; } else op = @"2>";
                } else if (c == '>' && ![fd isEqual:@"1"]) problem = problem ?: @"Only 1>, 2> and 2>&1 descriptors are supported with fx/js";
                // 1> and 0< fall through to plain > and <.
            }
            if (started) { [tokens addObject:[word copy]]; [word setString:@""]; started = quoted = NO; }
            // A plain `|` is a pipeline, which BerrryParseMixedPipeline owns.
            if (c && c != ' ' && c != '\t' && (c != '|' || next == '|')) *sawOperator = YES;
            if (op) {}
            else if (c == '|') { op = next == '|' ? @"||" : @"|"; if (next == '|') i++; }
            else if (c == '&') {
                if (next == '&') { op = @"&&"; i++; }
                else if (next == '>') problem = problem ?: @"&> is not supported; use > file 2>&1";
                else problem = problem ?: @"Background jobs (&) are not supported with fx/js";
            } else if (c == ';') op = @";";
            else if (c == '>') {
                if (next == '>') { op = @">>"; i++; }
                else if (next == '&' || next == '|') problem = problem ?: @"Only 2>&1 descriptor duplication is supported with fx/js";
                else op = @">";
            } else if (c == '<') {
                if (next == '<' || next == '>' || next == '&') problem = problem ?: @"Here-documents and <> are not supported with fx/js";
                else op = @"<";
            } else if (c == '(' || c == ')') problem = problem ?: @"Subshells are not supported with fx/js";
            // A newline ends a command like `;` (as in sh); blank lines and a
            // newline right after another separator add nothing.
            else if (c == '\n' || c == '\r') {
                id last = tokens.lastObject;
                if (last && ![last isKindOfClass:NSString.class] &&
                    [@[@";", @"&&", @"||", @"|"] containsObject:[last name]]) op = nil;
                else if (last) op = @";";
            }
            if (op) [tokens addObject:listOperator(op)];
            if (!c) break;
            continue;
        }
        started = YES;
        if (c == '\\' && quote != '\'') {
            if (++i == command.length) { problem = problem ?: @"Trailing escape in command"; break; }
            quoted = YES;
            unichar escaped = [command characterAtIndex:i];
            if (quote == '"' && escaped != '"' && escaped != '\\' && escaped != '$' && escaped != '`' && escaped != '\n')
                [word appendString:@"\\"];
            if (escaped != '\n') [word appendFormat:@"%C", escaped];
        } else if (c == quote) quote = 0;
        else if (!quote && (c == '\'' || c == '"')) { quote = c; quoted = YES; }
        // As in sh, ~ expands only at the start of a word: `columns~int` is literal.
        else if (quote != '\'' && (c == '$' || c == '`' || (!quote && (c == '*' || c == '?' || c == '[' || (c == '~' && !word.length))))) {
            problem = problem ?: @"Shell expansion is not supported with fx/js; quote literal arguments with single quotes";
            [word appendFormat:@"%C", c];
        } else [word appendFormat:@"%C", c];
        if (!c) break;
    }
    if (quote) problem = problem ?: @"Unclosed quote in command";
    if (started) [tokens addObject:[word copy]];
    if (failure) *failure = problem;
    return tokens;
}

static BOOL parseCommandList(NSString *command, NSArray<NSDictionary *> **items, NSError **error, BOOL anyCommand);
BOOL BerrryParseCommandList(NSString *command, NSArray<NSDictionary *> **items, NSError **error) {
    return parseCommandList(command, items, error, NO);
}
BOOL BerrryParseShellCommandList(NSString *command, NSArray<NSDictionary *> **items, NSError **error) {
    return parseCommandList(command, items, error, YES);
}
static BOOL parseCommandList(NSString *command, NSArray<NSDictionary *> **items, NSError **error, BOOL anyCommand) {
    if (items) *items = nil;
    NSString *failure = nil;
    BOOL compound;
    // Any operator, even a rejected one like `&` or `(`, makes fx/js text ours.
    NSArray *tokens = tokenizeList(command, &compound, &failure);
    NSMutableArray<NSDictionary *> *result = [NSMutableArray array];
    NSMutableArray<NSArray<NSString *> *> *stages = [NSMutableArray array];
    NSMutableArray<NSString *> *words = [NSMutableArray array];
    NSMutableArray<NSArray *> *redirects = [NSMutableArray array];
    NSString *connector = @";";
    __block BOOL ours = anyCommand;
    // Close the current stage, then (for a list operator) the current item.
    BOOL (^endStage)(void) = ^BOOL{
        if (!words.count) return NO;
        if (embeddedStage(words)) ours = YES;
        [stages addObject:[words copy]]; [words removeAllObjects];
        return YES;
    };
    for (NSUInteger i = 0; i <= tokens.count; ++i) {
        id token = i < tokens.count ? tokens[i] : nil;
        if ([token isKindOfClass:NSString.class]) { [words addObject:token]; continue; }
        NSString *op = [token name];
        if ([@[@"<", @">", @">>", @"2>", @"2>>", @"2>&1"] containsObject:op]) {
            NSString *path = nil;
            if (![op isEqual:@"2>&1"]) {
                path = i + 1 < tokens.count && [tokens[i + 1] isKindOfClass:NSString.class] ? tokens[++i] : nil;
                if (!path.length) { failure = failure ?: [NSString stringWithFormat:@"Missing file name after %@", op]; continue; }
            }
            // Remember which stage the redirection was written on.
            [redirects addObject:@[op, path ?: @"", @(stages.count)]];
            continue;
        }
        if ([op isEqual:@"|"]) {
            if (!endStage()) failure = failure ?: @"Empty pipeline stage";
            continue;
        }
        // A list operator or the end of the text closes the item.
        BOOL ended = endStage(), empty = !ended && !stages.count;
        if (!ended && stages.count) failure = failure ?: @"Empty pipeline stage"; // `a | ;`
        else if (empty && redirects.count) failure = failure ?: @"A redirection needs a command";
        // Only a trailing `;` may leave an empty command: not `;a`, `a && ;` or `a ||`.
        else if (empty && (op || ![connector isEqual:@";"])) failure = failure ?: @"Empty command in list";
        if (!empty) {
            NSUInteger last = stages.count - 1;
            for (NSArray *redirect in redirects) {
                NSString *kind = redirect[0];
                NSUInteger stage = [redirect[2] unsignedIntegerValue];
                if ([kind isEqual:@"<"] && stage != 0)
                    failure = failure ?: @"Input redirection (<) must be on the first command of a pipeline";
                else if ([kind hasPrefix:@">"] && stage != last)
                    failure = failure ?: @"Output redirection (>) must be on the last command of a pipeline";
                else if ([kind hasPrefix:@"2"] && stages.count > 1)
                    failure = failure ?: @"2> and 2>&1 are supported only on a single command with fx/js, not inside a pipeline";
            }
            [result addObject:@{@"op": connector, @"stages": [stages copy], @"redirects": [redirects copy]}];
        }
        [stages removeAllObjects]; [redirects removeAllObjects];
        if (op) connector = op;
    }
    if (!ours || !compound) return NO;
    if (!failure && result.count > 64) failure = @"A command list is limited to 64 commands";
    for (NSDictionary *item in result) if ([item[@"stages"] count] > 64) failure = failure ?: @"A pipeline is limited to 64 stages";
    if (failure) { if (error) *error = mixedError(EINVAL, failure); return YES; }
    if (items) *items = result;
    return YES;
}

static int runList(BerrryCommandJob *job, NSArray<NSDictionary *> *items, int input, int output, int errors) {
    int status = 0;
    for (NSDictionary *item in items) {
        if (job.cancelled) return 130;
        NSString *op = item[@"op"];
        // Like sh: a skipped command leaves the status of the last one run.
        if (([op isEqual:@"&&"] && status) || ([op isEqual:@"||"] && !status)) continue;
        int in = input, out = output, err = errors;
        NSMutableArray<NSNumber *> *opened = [NSMutableArray array];
        BOOL failed = NO;
        for (NSArray *redirect in item[@"redirects"]) {
            NSString *kind = redirect[0], *name = redirect[1];
            if ([kind isEqual:@"2>&1"]) { err = out; continue; }
            NSString *path = name.isAbsolutePath ? name : [job.workingDirectory stringByAppendingPathComponent:name];
            int flags = [kind isEqual:@"<"] ? O_RDONLY : O_WRONLY | O_CREAT | ([kind hasSuffix:@">>"] ? O_APPEND : O_TRUNC);
            // O_NONBLOCK: a FIFO without a peer must not block this thread
            // where Ctrl-C cannot reach it. Only files and devices are allowed.
            int fd = open(BerrryRealPath(path).fileSystemRepresentation, flags | O_CLOEXEC | O_NONBLOCK, 0666);
            if (fd < 0) { dprintf(errors, "%s: %s\n", name.UTF8String, strerror(errno)); failed = YES; break; }
            [opened addObject:@(fd)];
            struct stat info;
            if (fstat(fd, &info) || !(S_ISREG(info.st_mode) || S_ISCHR(info.st_mode))) {
                dprintf(errors, "%s: only files and devices can be redirected with fx/js\n", name.UTF8String);
                failed = YES; break;
            }
            if ([kind isEqual:@"<"]) in = fd;
            else if ([kind hasPrefix:@"2"]) err = fd;
            else out = fd;
        }
        NSError *error;
        NSArray *groups = failed ? nil : groupStages(item[@"stages"], &error);
        BerrryCommandJob *last = nil;
        if (groups) status = runMixed(job, groups, in, out, err, &last);
        else {
            if (error) dprintf(errors, "%s\n", error.localizedDescription.UTF8String);
            status = 1;
        }
        for (NSNumber *fd in opened) close(fd.intValue);
        // `cd` and `export` persist like in sh, except inside a pipeline.
        if (last.finished && [item[@"stages"] count] == 1)
            [job adoptWorkingDirectory:last.workingDirectory environment:last.environment];
    }
    return job.cancelled ? 130 : status;
}

BerrryCommandJob *BerrryStartCommandList(NSArray<NSDictionary *> *items, NSString *directory,
    NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error) {
    NSArray *first = [items.firstObject[@"stages"] firstObject];
    if (![first isKindOfClass:NSArray.class] || !first.count) {
        if (error) *error = mixedError(EINVAL, @"Empty command list");
        return nil;
    }
    items = [items copy];
    return [BerrryCommandJob startIsolatedArguments:first directory:directory environment:environment
                                            columns:columns rows:rows
                                             runner:^int(BerrryCommandJob *job, NSArray<NSString *> *arguments, int input, int output, int errors) {
        return runList(job, items, input, output, errors);
    } error:error];
}
