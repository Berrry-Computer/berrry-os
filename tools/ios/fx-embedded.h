#ifndef BERRRY_FX_EMBEDDED_H
#define BERRRY_FX_EMBEDDED_H
#include <stddef.h>

// Experimental Fx ABI. All calls must be serialized; keep the library loaded.
// Run on a dedicated native thread with an 8 MiB stack. Full ask execution
// overflows the roughly 512 KiB dispatch-worker stack; do not use that pool.
// argv contains argc valid NUL-terminated strings; envp is a NULL-terminated
// array of NUL-terminated KEY=VALUE strings. Both remain valid until return.
// Fx's raw environment lookup treats envp as the complete job environment;
// it does not fall back to the containing process's environment in library mode.
// The borrowed-stream entry preserves ask exit status, including 130 on cancel.
// Streams are borrowed blocking descriptors >= 3, owned by the caller. No
// dup2/process-wide redirection is performed. Status 2 rejects invalid counts
// or standard descriptor numbers. This is not yet safe for arbitrary Fx paths:
// subprocess, signal, raw-terminal and other process-global behavior still
// require adapters before registration as a Berrry command.
#ifdef __cplusplus
extern "C" {
#endif
int berrry_fx_run(int argc, char **argv, char **envp,
                 int input_fd, int output_fd, int error_fd);
// The host latches cancellation in each job. It also calls berrry_fx_cancel_ask
// only while that same job owns the active Fx invocation, never for a queued
// job while another is running. The entry checks the flag after resetting invocation
// state, so cancellation before/during startup cannot be erased. The predicate
// runs synchronously once at entry; it must not block. All calls stay serialized.
int berrry_fx_run_cancellable(int argc, char **argv, char **envp,
                             int input_fd, int output_fd, int error_fd,
                             int (*cancelled)(void *), void *context);
int berrry_fx_main(int argc, char **argv, char **envp);
// Thread-safe request for an active headless ask; does not send OS signals.
// With run_cancellable, first latch cancellation in host job state, then call.
// The legacy run entry only retains requests arriving after invocation starts.
void berrry_fx_cancel_ask(void);
struct BerrryProcessAPI;
// Copy callbacks between serialized invocations, with no outstanding children.
// Defined by hosts/ios/CommandProcess.h. NULL restores the unadapted I/O backend.
void berrry_fx_set_process_api(const struct BerrryProcessAPI *api);
struct BerrryProcess;
// Optional pipeline callback; configure alongside process callbacks, before
// any invocation. Existing process callback ABI remains unchanged. NULL disables.
// A pipeline shares cwd/environment and returns one cancellable job handle.
void berrry_fx_set_pipeline_start(int (*start)(int, const int *,
    const char *const *const *, const char *const *, const char *, struct BerrryProcess *));
// Metered pipeline callback admits intermediate chunks through a thread-safe
// caller callback. Required for multi-stage read-only foreground plans.
void berrry_fx_set_metered_pipeline_start(int (*start)(int, const int *,
    const char *const *const *, const char *const *, const char *,
    int (*charge)(void *, size_t), void *, struct BerrryProcess *));
#ifdef __cplusplus
}
#endif
#endif
