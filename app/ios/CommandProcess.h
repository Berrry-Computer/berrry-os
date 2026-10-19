#ifndef BERRRY_COMMAND_PROCESS_H
#define BERRRY_COMMAND_PROCESS_H
#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif
typedef struct BerrryProcess {
    uint64_t id; // Berrry handle; never an operating-system PID.
    int input_fd, output_fd, error_fd;
} BerrryProcess;
typedef int (*BerrryPipelineStart)(int, const int *, const char *const *const *,
                                  const char *const *, const char *, BerrryProcess *);
// Called concurrently on relay threads before forwarding intermediate bytes.
// Return nonzero to admit the chunk, zero to cancel the whole job. Context must
// remain valid until wait returns, and the callback must be thread-safe.
typedef int (*BerrryPipelineCharge)(void *context, size_t bytes);
typedef int (*BerrryMeteredPipelineStart)(int, const int *, const char *const *const *,
    const char *const *, const char *, BerrryPipelineCharge, void *, BerrryProcess *);
typedef struct BerrryProcessAPI {
    int (*start)(int, const char *const *, const char *const *, const char *, BerrryProcess *);
    int (*cancel)(uint64_t);
    int (*wait)(uint64_t, int *);
} BerrryProcessAPI;

// Spawn a registered command with exact argv and a complete envp. Arrays and
// strings are copied before return. cwd must be absolute. On success the caller
// owns three blocking descriptors and must close them, then reap the handle.
// Returns 0 or a POSIX error code. No shell expansion or OS process is involved.
int berrry_process_start(int argc, const char *const *argv,
                        const char *const *envp, const char *cwd, BerrryProcess *result);
// Runs 1..64 stages together as one job. Each stage has argc[i] arguments in
// argv[i]; all stages share cwd/envp. Only stdout is piped; stderr is shared.
// Same descriptor ownership/cancel/wait contract as start. Status is that of
// the last stage, or 130 on cancellation. Copies every stage before return.
int berrry_process_start_pipeline(int count, const int *argc,
                                 const char *const *const *argv,
                                 const char *const *envp, const char *cwd,
                                 BerrryProcess *result);
int berrry_process_start_metered_pipeline(int count, const int *argc,
    const char *const *const *argv, const char *const *envp, const char *cwd,
    BerrryPipelineCharge charge, void *context, BerrryProcess *result);
// Explicit initial terminal size, installed before command execution. Pipeline
// charge may be NULL for an unmetered pipeline. Existing entry points use 80x24.
int berrry_process_start_with_size(int argc, const char *const *argv,
    const char *const *envp, const char *cwd, int columns, int rows, BerrryProcess *result);
int berrry_process_start_pipeline_with_size(int count, const int *argc,
    const char *const *const *argv, const char *const *envp, const char *cwd,
    BerrryPipelineCharge charge, void *context, int columns, int rows, BerrryProcess *result);
// Nonblocking cooperative cancellation; caller must still wait/reap.
int berrry_process_cancel(uint64_t id);
// Waits/reaps and returns command status through status. Dedicated caller thread
// only: never invoke from the UI thread or from an ios_system command worker.
int berrry_process_wait(uint64_t id, int *status);
#ifdef __cplusplus
}
#endif

#ifdef __OBJC__
@class BerrryCommandJob;
// Attach a live parent size source to an existing child handle. No ownership
// of descriptors changes; the parent is retained until the child is reaped.
int BerrryProcessInheritTerminalSize(uint64_t id, BerrryCommandJob *parent);
// Register an already-started job as a process handle (descriptors handed off
// as for berrry_process_start). On failure the job is cancelled and reaped.
int BerrryProcessAdoptJob(BerrryCommandJob *job, BerrryProcess *result);
#endif

#endif
