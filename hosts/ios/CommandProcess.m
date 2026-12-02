#import "CommandProcess.h"
#import "VirtualPaths.h"
#import "CommandJob.h"
#import "CommandRipgrep.h"
#include <errno.h>
#include <string.h>

static NSMutableDictionary<NSNumber *, BerrryCommandJob *> *processes(void) {
    static NSMutableDictionary *jobs;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ jobs = [NSMutableDictionary dictionary]; });
    return jobs;
}

static int startJob(int count, const int *argc, const char *const *const *argv,
                    BOOL pipeline, const char *const *envp, const char *cwd,
                    BerrryPipelineCharge charge, void *context, int columns, int rows, BerrryProcess *result) {
    @autoreleasepool {
        if (!result) return EINVAL;
        *result = (BerrryProcess){.id = 0, .input_fd = -1, .output_fd = -1, .error_fd = -1};
        if (count < 1 || count > 64 || !argc || !argv || !envp || !cwd) return EINVAL;
        NSString *directory = [NSString stringWithUTF8String:cwd];
        if (!directory) return EINVAL;
        NSMutableArray *stages = [NSMutableArray arrayWithCapacity:count];
        for (int stage = 0; stage < count; stage++) {
            if (argc[stage] < 1 || argc[stage] > 1024 || !argv[stage]) return EINVAL;
            NSMutableArray *arguments = [NSMutableArray arrayWithCapacity:argc[stage]];
            for (int i = 0; i < argc[stage]; i++) {
                NSString *argument = argv[stage][i] ? [NSString stringWithUTF8String:argv[stage][i]] : nil;
                if (!argument) return EINVAL;
                // A program that found a command through BerrryCommandStubDirectory()
                // on its PATH runs it by that path (virtual or real); ios_system wants the name.
                if (!i && [argument hasPrefix:@"/"] &&
                    [BerrryRealPath(argument.stringByDeletingLastPathComponent).stringByStandardizingPath
                        isEqual:BerrryCommandStubDirectory().stringByStandardizingPath])
                    argument = argument.lastPathComponent;
                [arguments addObject:argument];
            }
            [stages addObject:arguments];
        }
        NSMutableDictionary *environment = [NSMutableDictionary dictionary];
        for (size_t i = 0; envp[i]; i++) {
            if (i >= 8192) return E2BIG;
            NSString *entry = [NSString stringWithUTF8String:envp[i]];
            if (!entry) return EINVAL;
            NSRange equals = [entry rangeOfString:@"="];
            if (equals.location == NSNotFound || equals.location == 0) return EINVAL;
            environment[[entry substringToIndex:equals.location]] = [entry substringFromIndex:equals.location + 1];
        }
        NSError *error;
        BerrryCommandJob *job = pipeline
            ? [BerrryCommandJob startPipeline:stages directory:directory environment:environment columns:columns rows:rows charge:charge context:context error:&error]
            : [BerrryCommandJob startArguments:stages.firstObject directory:directory environment:environment columns:columns rows:rows error:&error];
        if (!job) return (int)(error.code ?: EIO);
        return BerrryProcessAdoptJob(job, result);
    }
}
int BerrryProcessAdoptJob(BerrryCommandJob *job, BerrryProcess *result) {
    @autoreleasepool {
        if (!job || !result) return EINVAL;
        *result = (BerrryProcess){.id = 0, .input_fd = -1, .output_fd = -1, .error_fd = -1};
        NSError *error;
        int descriptors[3];
        if (![job takeBlockingStandardDescriptors:descriptors error:&error]) {
            [job cancel];
            [job waitUntilFinished]; // borrowed meter context cannot outlive a failed start
            return (int)(error.code ?: EIO);
        }
        NSMutableDictionary *jobs = processes();
        @synchronized (jobs) {
            static uint64_t nextID = 1;
            do { result->id = nextID++; } while (!result->id || jobs[@(result->id)]);
            jobs[@(result->id)] = job;
        }
        result->input_fd = descriptors[0]; result->output_fd = descriptors[1]; result->error_fd = descriptors[2];
        return 0;
    }
}
int berrry_process_start(int argc, const char *const *argv,
                        const char *const *envp, const char *cwd, BerrryProcess *result) {
    const char *const *stages[] = {argv};
    return startJob(1, &argc, stages, NO, envp, cwd, NULL, NULL, 80, 24, result);
}
int berrry_process_start_pipeline(int count, const int *argc,
                                 const char *const *const *argv,
                                 const char *const *envp, const char *cwd,
                                 BerrryProcess *result) {
    return startJob(count, argc, argv, YES, envp, cwd, NULL, NULL, 80, 24, result);
}
int berrry_process_start_metered_pipeline(int count, const int *argc,
    const char *const *const *argv, const char *const *envp, const char *cwd,
    BerrryPipelineCharge charge, void *context, BerrryProcess *result) {
    return startJob(count, argc, argv, YES, envp, cwd, charge, context, 80, 24, result);
}
int berrry_process_start_with_size(int argc, const char *const *argv,
    const char *const *envp, const char *cwd, int columns, int rows, BerrryProcess *result) {
    const char *const *stages[] = {argv};
    return startJob(1, &argc, stages, NO, envp, cwd, NULL, NULL, columns, rows, result);
}
int berrry_process_start_pipeline_with_size(int count, const int *argc,
    const char *const *const *argv, const char *const *envp, const char *cwd,
    BerrryPipelineCharge charge, void *context, int columns, int rows, BerrryProcess *result) {
    return startJob(count, argc, argv, YES, envp, cwd, charge, context, columns, rows, result);
}
int berrry_process_cancel(uint64_t identifier) {
    @autoreleasepool {
        NSMutableDictionary *jobs = processes();
        BerrryCommandJob *job;
        @synchronized (jobs) { job = jobs[@(identifier)]; }
        if (!job) return ESRCH;
        [job cancel];
        return 0;
    }
}
int berrry_process_wait(uint64_t identifier, int *status) {
    @autoreleasepool {
        if (!status) return EINVAL;
        NSMutableDictionary *jobs = processes();
        BerrryCommandJob *job;
        @synchronized (jobs) { job = jobs[@(identifier)]; }
        if (!job) return ESRCH;
        *status = [job waitUntilFinished];
        @synchronized (jobs) { [jobs removeObjectForKey:@(identifier)]; }
        return 0;
    }
}

int BerrryProcessInheritTerminalSize(uint64_t identifier, BerrryCommandJob *parent) {
    NSMutableDictionary *jobs = processes();
    BerrryCommandJob *job;
    @synchronized (jobs) { job = jobs[@(identifier)]; }
    if (!job) return ESRCH;
    return [job inheritTerminalSizeFrom:parent] ? 0 : EINVAL;
}
