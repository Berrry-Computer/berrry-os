#import "CommandJS.h"
#import "CommandJob.h"
#import "CommandFx.h"
#import "CommandMixed.h"
#import "CommandIO.h"
#import "VirtualPaths.h"
#include <unistd.h>
#import <ios_system/ios_system.h>
#include "quickjs.h"
#include <time.h>
#include <math.h>
#include <errno.h>

typedef struct {
    __unsafe_unretained BerrryCommandJob *job;
    FILE *input, *output, *errors;
    NSUInteger depth;
    double deadline;
} ManagedJS;
static _Thread_local ManagedJS *managedJS;
static _Thread_local double *executionDeadline;
static double monotonicSeconds(void);
static FILE *commandInput(void) { return managedJS ? managedJS->input : ios_stdin(); }
static FILE *commandOutput(void) { return managedJS ? managedJS->output : ios_stdout(); }
static FILE *commandErrors(void) { return managedJS ? managedJS->errors : ios_stderr(); }
static BOOL commandCancelled(void) { return managedJS ? managedJS->job.cancelled : BerrryCommandIsCancelled(); }
static int streamCancelled(void *context) { return commandCancelled(); }
static int readCommandBytes(void *bytes, size_t size, size_t *count) {
    double started = monotonicSeconds();
    int error = berrry_io_read(fileno(commandInput()), bytes, size, count, streamCancelled, NULL);
    if (executionDeadline) *executionDeadline += monotonicSeconds() - started;
    return error;
}
static NSDictionary *commandEnvironment(void) {
    if (managedJS) return managedJS->job.environment;
    NSMutableDictionary *result = [NSMutableDictionary dictionary];
    char **variables = environmentVariables(ios_currentPid());
    for (char **entry = variables; entry && *entry; ++entry) {
        NSString *text = [NSString stringWithUTF8String:*entry];
        NSRange equals = [text rangeOfString:@"="];
        if (text && equals.location != NSNotFound)
            result[[text substringToIndex:equals.location]] = [text substringFromIndex:equals.location + 1];
    }
    return result;
}

// Each invocation owns a VM. Only the job's streams are shared with other
// commands; widget JS always stays on its existing runtime/thread.
static JSValue commandPrint(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    for (int i = 0; i < argc; i++) {
        size_t length;
        const char *text = JS_ToCStringLen(ctx, &length, argv[i]);
        if (!text) return JS_EXCEPTION;
        if (i) fputc(' ', commandOutput());
        fwrite(text, 1, length, commandOutput());
        JS_FreeCString(ctx, text);
    }
    fputc('\n', commandOutput());
    fflush(commandOutput());
    return JS_UNDEFINED;
}

static JSValue commandReadStdin(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    NSMutableData *data = [NSMutableData data];
    char buffer[4096];
    size_t count;
    for (;;) {
        if (readCommandBytes(buffer, sizeof(buffer), &count))
            return JS_ThrowInternalError(ctx, "stdin read failed");
        if (!count) break;
        if (data.length + count > 16 * 1024 * 1024)
            return JS_ThrowRangeError(ctx, "readStdin exceeds 16 MiB; streaming API required");
        [data appendBytes:buffer length:count];
    }
    return JS_NewStringLen(ctx, data.bytes ?: "", data.length);
}

static double monotonicSeconds(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return now.tv_sec + now.tv_nsec / 1e9;
}
static JSValue commandReadStdinChunk(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    double requested = 16384;
    if (argc && JS_ToFloat64(ctx, &requested, argv[0])) return JS_EXCEPTION;
    if (!isfinite(requested) || requested < 1 || requested > 1024 * 1024 || requested != floor(requested))
        return JS_ThrowRangeError(ctx, "chunk size must be an integer from 1 to 1048576");
    uint8_t *bytes = js_malloc(ctx, (size_t)requested);
    if (!bytes) return JS_EXCEPTION;
    size_t count = 0;
    int error = readCommandBytes(bytes, (size_t)requested, &count);
    JSValue result = error ? JS_ThrowInternalError(ctx, "stdin read failed")
        : count ? JS_NewArrayBufferCopy(ctx, bytes, count) : JS_NULL;
    js_free(ctx, bytes);
    return result;
}
static JSValue commandWriteBytes(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv, int stream) {
    // Bytes only (strings are print()'s job), but say so: agents write
    // `writeStdout(text)` first and the bare TypeError told them nothing.
    if (!argc || JS_IsString(argv[0]))
        return JS_ThrowTypeError(ctx, "%s takes an ArrayBuffer; for text use print() (adds a newline) or encode it",
                                 stream ? "writeStderr" : "writeStdout");
    size_t length = 0;
    uint8_t *bytes = JS_GetArrayBuffer(ctx, &length, argv[0]);
    if (!bytes) return JS_EXCEPTION;
    FILE *output = stream ? commandErrors() : commandOutput();
    if (fflush(output)) return JS_ThrowInternalError(ctx, "stream flush failed");
    size_t offset = 0;
    double started = monotonicSeconds();
    int error = 0;
    // Pipeline stderr is shared with native stages. Do not temporarily change
    // its open-file flags; cancelling the job shuts down this outer socket.
    if (stream) {
        if ((length && fwrite(bytes, 1, length, output) != length) || fflush(output)) error = EIO;
        offset = length;
    }
    while (offset < length) {
        size_t count = 0;
        error = berrry_io_write(fileno(output), bytes + offset, length - offset, &count, streamCancelled, NULL);
        if (error || !count) { error = error ?: EIO; break; }
        offset += count;
    }
    if (executionDeadline) *executionDeadline += monotonicSeconds() - started;
    if (error) return JS_ThrowInternalError(ctx, "stream write failed");
    return JS_NewInt64(ctx, length);
}
static JSValue capturedOutput(JSContext *ctx, FILE *file, BOOL *truncated, BOOL binary) {
    fflush(file);
    if (fseek(file, 0, SEEK_END) || ftell(file) < 0) return JS_ThrowInternalError(ctx, "cannot read child output");
    long length = ftell(file);
    *truncated |= length > 1024 * 1024;
    size_t amount = MIN((size_t)length, (size_t)1024 * 1024);
    rewind(file);
    NSMutableData *data = [NSMutableData dataWithLength:amount];
    if (amount && fread(data.mutableBytes, 1, amount, file) != amount)
        return JS_ThrowInternalError(ctx, "cannot read child output");
    return binary ? JS_NewArrayBufferCopy(ctx, data.bytes ?: "", data.length)
                  : JS_NewStringLen(ctx, data.bytes ?: "", data.length);
}

static int runManagedChild(int count, int *counts, const char ***stages,
                           FILE *input, FILE *output, FILE *errors,
                           const char *cwd, const char *const *envp) {
    NSMutableArray *commands = [NSMutableArray array];
    for (int stage = 0; stage < count; ++stage) {
        NSMutableArray *arguments = [NSMutableArray array];
        for (int i = 0; i < counts[stage]; ++i) [arguments addObject:[NSString stringWithUTF8String:stages[stage][i]]];
        [commands addObject:arguments];
    }
    NSString *directory = cwd ? [NSString stringWithUTF8String:cwd] : managedJS->job.workingDirectory;
    if (!directory.isAbsolutePath) directory = [managedJS->job.workingDirectory stringByAppendingPathComponent:directory];
    BOOL isDirectory = NO;
    if (![NSFileManager.defaultManager fileExistsAtPath:BerrryRealPath(directory) isDirectory:&isDirectory] || !isDirectory) {
        fprintf(errors, "exec: cannot enter directory %s\n", directory.UTF8String); return 2;
    }
    NSMutableDictionary *environment = envp ? [NSMutableDictionary dictionary] : [commandEnvironment() mutableCopy];
    if (envp) for (size_t i = 0; envp[i]; ++i) {
        NSString *entry = [NSString stringWithUTF8String:envp[i]];
        NSRange equals = [entry rangeOfString:@"="];
        environment[[entry substringToIndex:equals.location]] = [entry substringFromIndex:equals.location + 1];
    }
    int columns, rows; [managedJS->job getColumns:&columns rows:&rows];
    NSError *error = nil;
    BerrryCommandJob *child;
    NSArray *arguments = commands.firstObject;
    if (count == 1 && [arguments.firstObject isEqual:@"fx"])
        child = BerrryStartFxCommandWithSize(arguments, directory, environment, nil, columns, rows, &error);
    else if (count == 1 && [arguments.firstObject isEqual:@"js"])
        child = BerrryStartJSCommandWithSize(arguments, directory, environment, columns, rows, &error);
    else if (BerrryPipelineNeedsMixed(commands))
        child = BerrryStartMixedPipeline(commands, directory, environment, columns, rows, &error);
    else
        child = [BerrryCommandJob startPipeline:commands directory:directory environment:environment columns:columns rows:rows charge:NULL context:NULL error:&error];
    if (!child) { fprintf(errors, "exec: %s\n", error.localizedDescription.UTF8String ?: "cannot start command"); return 126; }
    double childStarted = monotonicSeconds();
    NSMutableData *pending = [NSMutableData data];
    BOOL eof = NO, closed = NO, cancelled = NO;
    for (;;) {
        int currentColumns, currentRows;
        [managedJS->job getColumns:&currentColumns rows:&currentRows];
        if (currentColumns != columns || currentRows != rows) {
            columns = currentColumns; rows = currentRows;
            [child resizeColumns:columns rows:rows];
        }
        if (commandCancelled()) {
            [child cancel]; cancelled = YES;
        }
        if (!closed && !cancelled) {
            if (!pending.length && !eof) {
                char bytes[16384]; size_t amount = fread(bytes, 1, sizeof(bytes), input);
                [pending appendBytes:bytes length:amount]; eof = amount < sizeof(bytes);
                if (ferror(input)) { [child cancel]; cancelled = YES; }
            }
            if (pending.length) {
                NSInteger amount = [child writeInput:pending];
                if (amount < 0) { closed = YES; [pending setLength:0]; }
                else if (amount) [pending replaceBytesInRange:NSMakeRange(0, amount) withBytes:NULL length:0];
            }
            if (!pending.length && eof) { [child finishInput]; closed = YES; }
        }
        NSData *out = child.readOutput, *err = child.readError;
        if ((out.length && fwrite(out.bytes, 1, out.length, output) != out.length) ||
            (err.length && fwrite(err.bytes, 1, err.length, errors) != err.length)) {
            [child cancel]; cancelled = YES;
        }
        if (child.finished && !out.length && !err.length) break;
        usleep(1000);
    }
    // Model/network latency is not JS execution time. Keep the script's own
    // watchdog, but allow long child jobs until the user cancels them.
    managedJS->deadline += monotonicSeconds() - childStarted;
    return cancelled ? 130 : child.exitStatus;
}

static JSValue commandExecute(JSContext *ctx, int argc, JSValueConst *argv, BOOL pipeline) {
    if (!argc || !JS_IsArray(ctx, argv[0])) return JS_ThrowTypeError(ctx, "exec expects an argument array; execPipeline expects arrays of arguments");
    uint32_t stageCount = 1;
    if (pipeline) {
        JSValue length = JS_GetPropertyStr(ctx, argv[0], "length");
        int converted = JS_ToUint32(ctx, &stageCount, length);
        JS_FreeValue(ctx, length);
        if (converted < 0) return JS_EXCEPTION;
        if (!stageCount || stageCount > 64) return JS_ThrowRangeError(ctx, "execPipeline expects 1..64 stages");
    }
    int counts[64] = {0};
    const char **stages[64] = {0};
    JSValue result = JS_UNDEFINED;
    const char *directory = NULL;
    char **childEnvironment = NULL;
    uint32_t environmentCount = 0;
    BOOL binary = NO;
    if (argc > 2 && !JS_IsUndefined(argv[2])) {
        if (!JS_IsObject(argv[2]) || JS_IsArray(ctx, argv[2])) {
            result = JS_ThrowTypeError(ctx, "exec options must be an object"); goto cleanup;
        }
        JSValue encoding = JS_GetPropertyStr(ctx, argv[2], "encoding");
        if (JS_IsException(encoding)) { result = JS_EXCEPTION; goto cleanup; }
        if (!JS_IsUndefined(encoding)) {
            size_t length = 0;
            const char *name = JS_IsString(encoding) ? JS_ToCStringLen(ctx, &length, encoding) : NULL;
            BOOL utf8 = name && length == 4 && !memcmp(name, "utf8", 4);
            binary = name && length == 6 && !memcmp(name, "buffer", 6);
            JS_FreeCString(ctx, name);
            if (!utf8 && !binary) {
                JS_FreeValue(ctx, encoding);
                result = JS_ThrowTypeError(ctx, "exec encoding must be 'utf8' or 'buffer'"); goto cleanup;
            }
        }
        JS_FreeValue(ctx, encoding);
        JSValue cwd = JS_GetPropertyStr(ctx, argv[2], "cwd");
        if (JS_IsException(cwd)) { result = JS_EXCEPTION; goto cleanup; }
        if (!JS_IsUndefined(cwd)) {
            if (!JS_IsString(cwd)) {
                JS_FreeValue(ctx, cwd); result = JS_ThrowTypeError(ctx, "exec cwd must be a string"); goto cleanup;
            }
            size_t length;
            directory = JS_ToCStringLen(ctx, &length, cwd);
            JS_FreeValue(ctx, cwd);
            if (!directory) { result = JS_EXCEPTION; goto cleanup; }
            if (!length || strlen(directory) != length) {
                result = JS_ThrowTypeError(ctx, "exec cwd must be nonempty and contain no NUL"); goto cleanup;
            }
        } else JS_FreeValue(ctx, cwd);
        JSValue env = JS_GetPropertyStr(ctx, argv[2], "env");
        if (JS_IsException(env)) { result = JS_EXCEPTION; goto cleanup; }
        if (!JS_IsUndefined(env)) {
            if (!JS_IsObject(env) || JS_IsArray(ctx, env)) {
                JS_FreeValue(ctx, env); result = JS_ThrowTypeError(ctx, "exec env must be an object"); goto cleanup;
            }
            JSPropertyEnum *properties = NULL;
            uint32_t length = 0;
            if (JS_GetOwnPropertyNames(ctx, &properties, &length, env,
                    JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0) {
                JS_FreeValue(ctx, env); result = JS_EXCEPTION; goto cleanup;
            }
            if (length > 4096) result = JS_ThrowRangeError(ctx, "exec env exceeds 4096 variables");
            else {
                childEnvironment = calloc(length + 1, sizeof(char *));
                if (!childEnvironment) result = JS_ThrowOutOfMemory(ctx);
                else for (uint32_t i = 0; i < length; i++) {
                    JSValue key = JS_AtomToString(ctx, properties[i].atom);
                    JSValue value = JS_GetProperty(ctx, env, properties[i].atom);
                    size_t keyLength = 0, valueLength = 0;
                    const char *name = JS_ToCStringLen(ctx, &keyLength, key);
                    const char *text = JS_IsString(value) ? JS_ToCStringLen(ctx, &valueLength, value) : NULL;
                    if (JS_IsException(value) || !name || (JS_IsString(value) && !text)) result = JS_EXCEPTION;
                    else if (!text || !keyLength || strchr(name, '=') ||
                             strlen(name) != keyLength || strlen(text) != valueLength)
                        result = JS_ThrowTypeError(ctx, "exec env needs valid names and string values without NUL");
                    else {
                        char *entry = malloc(keyLength + valueLength + 2);
                        if (!entry) result = JS_ThrowOutOfMemory(ctx);
                        else {
                            memcpy(entry, name, keyLength); entry[keyLength] = '=';
                            memcpy(entry + keyLength + 1, text, valueLength + 1);
                            childEnvironment[environmentCount++] = entry;
                        }
                    }
                    JS_FreeCString(ctx, name); JS_FreeCString(ctx, text);
                    JS_FreeValue(ctx, key); JS_FreeValue(ctx, value);
                    if (JS_IsException(result)) break;
                }
            }
            for (uint32_t i = 0; i < length; i++) JS_FreeAtom(ctx, properties[i].atom);
            js_free(ctx, properties);
        }
        JS_FreeValue(ctx, env);
        if (JS_IsException(result)) goto cleanup;
    }
    for (uint32_t stage = 0; stage < stageCount; stage++) {
        JSValue arguments = pipeline ? JS_GetPropertyUint32(ctx, argv[0], stage) : JS_DupValue(ctx, argv[0]);
        if (JS_IsException(arguments)) { result = JS_EXCEPTION; goto cleanup; }
        if (!JS_IsArray(ctx, arguments)) {
            JS_FreeValue(ctx, arguments); result = JS_ThrowTypeError(ctx, "pipeline stages must be argument arrays"); goto cleanup;
        }
        JSValue lengthValue = JS_GetPropertyStr(ctx, arguments, "length");
        uint32_t count = 0;
        int converted = JS_ToUint32(ctx, &count, lengthValue);
        JS_FreeValue(ctx, lengthValue);
        if (converted < 0) { JS_FreeValue(ctx, arguments); result = JS_EXCEPTION; goto cleanup; }
        if (!count || count > 1024) {
            JS_FreeValue(ctx, arguments); result = JS_ThrowRangeError(ctx, "commands expect 1..1024 arguments"); goto cleanup;
        }
        stages[stage] = calloc(count + 1, sizeof(char *));
        if (!stages[stage]) { JS_FreeValue(ctx, arguments); result = JS_ThrowOutOfMemory(ctx); goto cleanup; }
        counts[stage] = (int)count;
        for (uint32_t i = 0; i < count; i++) {
            JSValue value = JS_GetPropertyUint32(ctx, arguments, i);
            size_t length;
            if (JS_IsException(value)) result = JS_EXCEPTION;
            else if (!JS_IsString(value)) result = JS_ThrowTypeError(ctx, "exec arguments must be strings");
            else {
                stages[stage][i] = JS_ToCStringLen(ctx, &length, value);
                if (!stages[stage][i]) result = JS_EXCEPTION;
                else if (strlen(stages[stage][i]) != length) result = JS_ThrowTypeError(ctx, "exec arguments cannot contain NUL");
            }
            JS_FreeValue(ctx, value);
            if (JS_IsException(result)) break;
        }
        JS_FreeValue(ctx, arguments);
        if (JS_IsException(result)) goto cleanup;
    }
    if (commandCancelled()) { result = JS_ThrowInternalError(ctx, "command cancelled"); goto cleanup; }
    {
        FILE *input = tmpfile(), *output = tmpfile(), *errors = tmpfile();
        if (!input || !output || !errors) {
            if (input) fclose(input); if (output) fclose(output); if (errors) fclose(errors);
            result = JS_ThrowInternalError(ctx, "cannot create child streams"); goto cleanup;
        }
        BOOL ready = YES;
        if (argc > 1 && !JS_IsUndefined(argv[1])) {
            size_t length = 0;
            BOOL string = JS_IsString(argv[1]);
            const void *bytes = string ? (const void *)JS_ToCStringLen(ctx, &length, argv[1])
                                       : (const void *)JS_GetArrayBuffer(ctx, &length, argv[1]);
            if (!bytes) { result = JS_EXCEPTION; ready = NO; }
            else if (length > 16 * 1024 * 1024) { result = JS_ThrowRangeError(ctx, "exec stdin exceeds 16 MiB"); ready = NO; }
            else if (length && fwrite(bytes, 1, length, input) != length) { result = JS_ThrowInternalError(ctx, "cannot write child stdin"); ready = NO; }
            if (string) JS_FreeCString(ctx, bytes);
        }
        if (ready) {
            rewind(input);
            int status = managedJS
                ? runManagedChild((int)stageCount, counts, stages, input, output, errors, directory, (const char *const *)childEnvironment)
                : ios_run_pipeline_nested_options((int)stageCount, counts, stages, input, output, errors, directory, (const char *const *)childEnvironment);
            BOOL truncated = NO;
            JSValue out = capturedOutput(ctx, output, &truncated, binary);
            JSValue err = JS_IsException(out) ? JS_UNDEFINED : capturedOutput(ctx, errors, &truncated, binary);
            if (JS_IsException(out) || JS_IsException(err)) {
                JS_FreeValue(ctx, out); JS_FreeValue(ctx, err); result = JS_EXCEPTION;
            } else {
                result = JS_NewObject(ctx);
                JS_SetPropertyStr(ctx, result, "status", JS_NewInt32(ctx, status));
                JS_SetPropertyStr(ctx, result, "stdout", out);
                JS_SetPropertyStr(ctx, result, "stderr", err);
                JS_SetPropertyStr(ctx, result, "truncated", JS_NewBool(ctx, truncated));
            }
        }
        fclose(input); fclose(output); fclose(errors);
    }
cleanup:
    JS_FreeCString(ctx, directory);
    for (uint32_t i = 0; i < environmentCount; i++) free(childEnvironment[i]);
    free(childEnvironment);
    for (uint32_t stage = 0; stage < stageCount; stage++) {
        for (int i = 0; i < counts[stage]; i++) JS_FreeCString(ctx, stages[stage][i]);
        free(stages[stage]);
    }
    return result;
}
static JSValue commandExec(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return commandExecute(ctx, argc, argv, NO);
}
static JSValue commandExecPipeline(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    return commandExecute(ctx, argc, argv, YES);
}
// Select the status returned after normal completion; queued work still runs.
static JSValue commandSetExitStatus(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    double value;
    if (argc != 1 || !JS_IsNumber(argv[0]))
        return JS_ThrowTypeError(ctx, "setExitStatus requires a number");
    if (JS_ToFloat64(ctx, &value, argv[0]) < 0) return JS_EXCEPTION;
    if (!isfinite(value) || value != floor(value) || value < 0 || value > 255)
        return JS_ThrowRangeError(ctx, "exit status must be an integer from 0 to 255");
    *(int *)JS_GetContextOpaque(ctx) = (int)value;
    return JS_UNDEFINED;
}

static JSValue commandTerminalSize(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    int columns = 80, rows = 24;
    if (managedJS) [managedJS->job getColumns:&columns rows:&rows];
    else berrry_command_size(&columns, &rows);
    JSValue result = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, result, "columns", JS_NewInt32(ctx, columns));
    JS_SetPropertyStr(ctx, result, "rows", JS_NewInt32(ctx, rows));
    return result;
}
static int commandInterrupted(JSRuntime *runtime, void *opaque) {
    return commandCancelled() || monotonicSeconds() >= (managedJS ? managedJS->deadline : *(double *)opaque);
}
typedef struct PromiseRejection {
    JSValue promise, reason;
    struct PromiseRejection *next;
} PromiseRejection;
typedef struct {
    PromiseRejection *head;
    BOOL allocationFailed;
} PromiseRejections;

static void trackPromiseRejection(JSContext *ctx, JSValueConst promise,
                                  JSValueConst reason, JS_BOOL handled, void *opaque) {
    PromiseRejections *state = opaque;
    PromiseRejection **link = &state->head;
    while (*link && JS_VALUE_GET_PTR((*link)->promise) != JS_VALUE_GET_PTR(promise))
        link = &(*link)->next;
    if (handled) {
        if (*link) {
            PromiseRejection *entry = *link;
            *link = entry->next;
            JS_FreeValue(ctx, entry->promise);
            JS_FreeValue(ctx, entry->reason);
            js_free(ctx, entry);
        }
    } else if (!*link) {
        PromiseRejection *entry = js_malloc(ctx, sizeof(*entry));
        if (!entry) {
            state->allocationFailed = YES;
            JS_FreeValue(ctx, JS_GetException(ctx));
            return;
        }
        entry->promise = JS_DupValue(ctx, promise);
        entry->reason = JS_DupValue(ctx, reason);
        entry->next = NULL;
        *link = entry;
    }
}

// Report only after queued jobs have run: a later microtask may attach a catch.
static BOOL finishPromiseRejections(JSContext *ctx, PromiseRejections *state) {
    BOOL failed = state->head != NULL || state->allocationFailed;
    JS_SetHostPromiseRejectionTracker(JS_GetRuntime(ctx), NULL, NULL);
    while (state->head) {
        PromiseRejection *entry = state->head;
        state->head = entry->next;
        const char *message = JS_ToCString(ctx, entry->reason);
        fprintf(commandErrors(), "js: Unhandled promise rejection: %s\n", message ?: "<unprintable reason>");
        if (!message) JS_FreeValue(ctx, JS_GetException(ctx));
        JS_FreeCString(ctx, message);
        JS_FreeValue(ctx, entry->promise);
        JS_FreeValue(ctx, entry->reason);
        js_free(ctx, entry);
    }
    if (state->allocationFailed)
        fprintf(commandErrors(), "js: could not track promise rejection (out of memory)\n");
    return failed;
}

static void reportException(JSContext *ctx) {
    JSValue exception = JS_GetException(ctx);
    const char *message = JS_ToCString(ctx, exception);
    fprintf(commandErrors(), "js: %s\n", message ?: "JavaScript exception");
    JS_FreeCString(ctx, message);
    JS_FreeValue(ctx, exception);
}

// Module names are local paths. Bare packages and network imports need separate
// host contracts; never silently resolve them against a process-global search path.
static char *normalizeCommandModule(JSContext *ctx, const char *base, const char *name, void *opaque) {
    NSString *path = [NSString stringWithUTF8String:name];
    if (!path.isAbsolutePath && ![path hasPrefix:@"./"] && ![path hasPrefix:@"../"]) {
        JS_ThrowReferenceError(ctx, "module imports require an absolute or relative file path: %s", name);
        return NULL;
    }
    if (!path.isAbsolutePath)
        path = [[[NSString stringWithUTF8String:base] stringByDeletingLastPathComponent] stringByAppendingPathComponent:path];
    return js_strdup(ctx, path.stringByStandardizingPath.UTF8String);
}
static JSModuleDef *loadCommandModule(JSContext *ctx, const char *name, void *opaque) {
    if (commandCancelled()) { JS_ThrowInternalError(ctx, "command cancelled"); return NULL; }
    NSData *source = [NSData dataWithContentsOfFile:BerrryRealPath([NSString stringWithUTF8String:name])];
    if (!source) { JS_ThrowReferenceError(ctx, "cannot read module: %s", name); return NULL; }
    if (source.length > 16 * 1024 * 1024) { JS_ThrowRangeError(ctx, "module exceeds 16 MiB"); return NULL; }
    NSMutableData *terminated = [source mutableCopy]; [terminated appendBytes:"" length:1];
    JSValue compiled = JS_Eval(ctx, terminated.bytes, source.length, name,
                              JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(compiled)) return NULL;
    JSModuleDef *module = JS_VALUE_GET_PTR(compiled);
    JSValue meta = JS_GetImportMeta(ctx, module);
    JS_SetPropertyStr(ctx, meta, "url", JS_NewString(ctx, [NSURL fileURLWithPath:[NSString stringWithUTF8String:name]].absoluteString.UTF8String));
    JS_FreeValue(ctx, meta);
    JS_FreeValue(ctx, compiled);
    return module;
}

// `js --check file...`: compile without running, the way the engine loads a
// widget (CommonJS wrapper on the first line, so line numbers match the file),
// or as a module for .mjs. Prints file:line for each syntax error. There is no
// node on iOS; this is what agents use instead of `node --check`.
static int checkSources(int argc, char **argv) {
    JSRuntime *runtime = JS_NewRuntime();
    JSContext *ctx = runtime ? JS_NewContext(runtime) : NULL;
    if (!ctx) { if (runtime) JS_FreeRuntime(runtime); return 1; }
    int failed = 0;
    for (int i = 2; i < argc; i++) {
        NSString *filename = [NSString stringWithUTF8String:argv[i]];
        if (!filename.isAbsolutePath) filename = [BerrryVirtualPath(NSFileManager.defaultManager.currentDirectoryPath) stringByAppendingPathComponent:filename];
        NSString *text = [NSString stringWithContentsOfFile:BerrryRealPath(filename.stringByStandardizingPath) encoding:NSUTF8StringEncoding error:NULL];
        if (!text) { fprintf(commandErrors(), "js: cannot read %s\n", argv[i]); failed = 1; continue; }
        BOOL module = [filename.pathExtension isEqual:@"mjs"];
        NSString *source = module ? text : [NSString stringWithFormat:@"(function(module, exports, require) {%@\n})", text];
        const char *bytes = source.UTF8String;
        JSValue result = JS_Eval(ctx, bytes, strlen(bytes), argv[i],
                                 (module ? JS_EVAL_TYPE_MODULE : JS_EVAL_TYPE_GLOBAL) | JS_EVAL_FLAG_COMPILE_ONLY);
        if (JS_IsException(result)) {
            JSValue exception = JS_GetException(ctx);
            const char *message = JS_ToCString(ctx, exception);
            JSValue stack = JS_GetPropertyStr(ctx, exception, "stack");
            const char *where = JS_IsString(stack) ? JS_ToCString(ctx, stack) : NULL;
            fprintf(commandErrors(), "%s: %s\n%s", argv[i], message ?: "syntax error", where ?: "");
            JS_FreeCString(ctx, where); JS_FreeCString(ctx, message);
            JS_FreeValue(ctx, stack); JS_FreeValue(ctx, exception);
            failed = 1;
        } else fprintf(commandOutput(), "%s: ok\n", argv[i]);
        JS_FreeValue(ctx, result);
    }
    JS_FreeContext(ctx);
    JS_FreeRuntime(runtime);
    return failed;
}

// Exported for ios_system's MAIN/dlsym command registry.
__attribute__((visibility("default"), used))
int berrry_js_main(int argc, char **argv) {
    @autoreleasepool {
        if (argc > 2 && strcmp(argv[1], "--check") == 0) return checkSources(argc, argv);
        BOOL inlineSource = argc > 1 && strcmp(argv[1], "-e") == 0;
        BOOL explicitModule = argc > 1 && strcmp(argv[1], "--module") == 0;
        int sourceIndex = inlineSource || explicitModule ? 2 : 1;
        if (argc <= sourceIndex) {
            fprintf(commandErrors(), "Usage: js [-e source | file.js | --module file.js] [args...]\n       js --check file.js...\n");
            return 2;
        }
        NSString *filename = inlineSource ? @"<command>" : [NSString stringWithUTF8String:argv[sourceIndex]];
        if (!inlineSource && !filename.isAbsolutePath) filename = [BerrryVirtualPath(NSFileManager.defaultManager.currentDirectoryPath) stringByAppendingPathComponent:filename];
        if (!inlineSource) filename = filename.stringByStandardizingPath;
        BOOL module = explicitModule || (!inlineSource && [filename.pathExtension isEqual:@"mjs"]);
        NSData *source = inlineSource ? [[NSString stringWithUTF8String:argv[2]] dataUsingEncoding:NSUTF8StringEncoding]
            : [NSData dataWithContentsOfFile:BerrryRealPath(filename)];
        if (!source) { fprintf(commandErrors(), "js: cannot read %s\n", argv[sourceIndex]); return 1; }
        // QuickJS requires one trailing NUL even with an explicit source length.
        NSMutableData *terminated = [source mutableCopy];
        [terminated appendBytes:"" length:1];
        JSRuntime *runtime = JS_NewRuntime();
        if (!runtime) return 1;
        JS_SetModuleLoaderFunc(runtime, normalizeCommandModule, loadCommandModule, NULL);
        JS_SetMemoryLimit(runtime, 64 * 1024 * 1024);
        JS_SetMaxStackSize(runtime, 512 * 1024);
        double deadline = managedJS ? managedJS->deadline : monotonicSeconds() + 30;
        executionDeadline = managedJS ? &managedJS->deadline : &deadline;
        JS_SetInterruptHandler(runtime, commandInterrupted, &deadline);
        JSContext *ctx = JS_NewContext(runtime);
        if (!ctx) { executionDeadline = NULL; JS_FreeRuntime(runtime); return 1; }
        int requestedStatus = 0;
        JS_SetContextOpaque(ctx, &requestedStatus);
        PromiseRejections rejections = {0};
        JS_SetHostPromiseRejectionTracker(runtime, trackPromiseRejection, &rejections);
        JSValue global = JS_GetGlobalObject(ctx), args = JS_NewArray(ctx);
        int first = sourceIndex + 1;
        for (int i = first; i < argc; i++)
            JS_SetPropertyUint32(ctx, args, i - first, JS_NewString(ctx, argv[i]));
        JS_SetPropertyStr(ctx, global, "args", args);
        JSValue environment = JS_NewObject(ctx);
        NSDictionary *variables = commandEnvironment();
        for (NSString *name in variables)
            JS_SetPropertyStr(ctx, environment, name.UTF8String, JS_NewString(ctx, [variables[name] UTF8String]));
        JS_SetPropertyStr(ctx, global, "env", environment);
        JS_SetPropertyStr(ctx, global, "setExitStatus", JS_NewCFunction(ctx, commandSetExitStatus, "setExitStatus", 1));
        JS_SetPropertyStr(ctx, global, "terminalSize", JS_NewCFunction(ctx, commandTerminalSize, "terminalSize", 0));
        JS_SetPropertyStr(ctx, global, "exec", JS_NewCFunction(ctx, commandExec, "exec", 1));
        JS_SetPropertyStr(ctx, global, "execPipeline", JS_NewCFunction(ctx, commandExecPipeline, "execPipeline", 1));
        JS_SetPropertyStr(ctx, global, "print", JS_NewCFunction(ctx, commandPrint, "print", 1));
        JS_SetPropertyStr(ctx, global, "readStdin", JS_NewCFunction(ctx, commandReadStdin, "readStdin", 0));
        JS_SetPropertyStr(ctx, global, "readStdinChunk", JS_NewCFunction(ctx, commandReadStdinChunk, "readStdinChunk", 0));
        JS_SetPropertyStr(ctx, global, "writeStdout", JS_NewCFunctionMagic(ctx, commandWriteBytes, "writeStdout", 1, JS_CFUNC_generic_magic, 0));
        JS_SetPropertyStr(ctx, global, "writeStderr", JS_NewCFunctionMagic(ctx, commandWriteBytes, "writeStderr", 1, JS_CFUNC_generic_magic, 1));
        JS_FreeValue(ctx, global);
        JSValue result = JS_Eval(ctx, terminated.bytes, source.length,
                                filename.UTF8String, module ? JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY : JS_EVAL_TYPE_GLOBAL);
        if (module && !JS_IsException(result)) {
            JSValue meta = JS_GetImportMeta(ctx, JS_VALUE_GET_PTR(result));
            JS_SetPropertyStr(ctx, meta, "url", JS_NewString(ctx, [NSURL fileURLWithPath:filename].absoluteString.UTF8String));
            JS_FreeValue(ctx, meta);
            result = JS_EvalFunction(ctx, result);
        }
        int status = JS_IsException(result) ? 1 : 0;
        if (status) reportException(ctx);
        JSContext *jobContext;
        while (!status && JS_IsJobPending(runtime)) {
            if (JS_ExecutePendingJob(runtime, &jobContext) < 0) {
                reportException(jobContext); status = 1;
            }
        }
        if (module && !status && JS_PromiseState(ctx, result) == JS_PROMISE_PENDING) {
            fprintf(commandErrors(), "js: module evaluation is pending with no runnable jobs\n");
            status = 1;
        }
        JS_FreeValue(ctx, result);
        if (finishPromiseRejections(ctx, &rejections)) status = 1;
        JS_FreeContext(ctx);
        JS_FreeRuntime(runtime);
        executionDeadline = NULL;
        return status ? status : requestedStatus;
    }
}

void BerrryRegisterJSCommand(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{ replaceCommand(@"js", @"berrry_js_main", false); });
}

BerrryCommandJob *BerrryStartJSCommand(NSArray<NSString *> *arguments, NSString *directory,
                                     NSDictionary<NSString *, NSString *> *environment, NSError **error) {
    return BerrryStartJSCommandWithSize(arguments, directory, environment, 80, 24, error);
}

BerrryCommandJob *BerrryStartJSCommandWithSize(NSArray<NSString *> *arguments, NSString *directory,
                                     NSDictionary<NSString *, NSString *> *environment, int columns, int rows, NSError **error) {
    NSUInteger depth = managedJS ? managedJS->depth + 1 : 0;
    if (depth >= 16 || arguments.count > 1024 || ![arguments.firstObject isEqual:@"js"]) {
        if (error) *error = [NSError errorWithDomain:NSPOSIXErrorDomain code:EINVAL userInfo:@{NSLocalizedDescriptionKey:@"Invalid JS command or nesting exceeds 16 levels"}];
        return nil;
    }
    return [BerrryCommandJob startIsolatedArguments:arguments directory:directory environment:environment columns:columns rows:rows runner:^int(BerrryCommandJob *job, NSArray<NSString *> *argvStrings, int input, int output, int errors) {
        int descriptors[] = {dup(input), dup(output), dup(errors)};
        FILE *in = descriptors[0] < 0 ? NULL : fdopen(descriptors[0], "r");
        FILE *out = descriptors[1] < 0 ? NULL : fdopen(descriptors[1], "w");
        FILE *err = descriptors[2] < 0 ? NULL : fdopen(descriptors[2], "w");
        if (!in && descriptors[0] >= 0) close(descriptors[0]);
        if (!out && descriptors[1] >= 0) close(descriptors[1]);
        if (!err && descriptors[2] >= 0) close(descriptors[2]);
        if (!in || !out || !err) { if (in) fclose(in); if (out) fclose(out); if (err) fclose(err); return 1; }
        setvbuf(out, NULL, _IONBF, 0); setvbuf(err, NULL, _IONBF, 0);
        ManagedJS context = {job, in, out, err, depth, monotonicSeconds() + 30};
        managedJS = &context;
        char **argv = calloc(argvStrings.count + 1, sizeof(char *));
        int status = 1;
        if (argv) {
            for (NSUInteger i = 0; i < argvStrings.count; ++i) argv[i] = (char *)argvStrings[i].UTF8String;
            status = berrry_js_main((int)argvStrings.count, argv);
            free(argv);
        }
        managedJS = NULL;
        fclose(in); fclose(out); fclose(err);
        return status;
    } error:error];
}
