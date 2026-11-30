// Berrry iOS: gh as an in-process command (GhEmbedded.framework, see
// tools/ios/build-gh-framework.sh). Copied into the gh source tree as
// cmd/gh-ios so it can reach internal/ghcmd, built with -buildmode=c-archive
// and linked into a dylib next to tools/ios/gh-embedded/gh-embedded.c, which
// owns the C entry point (berrry_gh_run) and calls berrry_gh_go_main below on
// a thread of its own.
//
// One gh run at a time (the C side serializes): gh keeps package-level state
// (os.Args, the environment, root.HasFailed), so each run replaces it whole.
package main

/*
extern int berrry_gh_shim_cancelled(void);
*/
import "C"

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	surveyCore "github.com/AlecAivazis/survey/v2/core"
	"github.com/cli/cli/v2/internal/ghcmd"
	"github.com/cli/cli/v2/pkg/cmd/root"
	ghConfig "github.com/cli/go-gh/v2/pkg/config"
	"github.com/mgutz/ansi"
)

// Go's os.Setenv/Clearenv also call the C library's setenv/unsetenv when
// cgo is linked in, which would rewrite the whole app's environment. With
// these nil the runtime keeps the change to Go's own copy.
//
//go:linkname cgoSetenv runtime._cgo_setenv
var cgoSetenv unsafe.Pointer

//go:linkname cgoUnsetenv runtime._cgo_unsetenv
var cgoUnsetenv unsafe.Pointer

// go-gh reads the config files once per process (sync.Once). Each run is a
// new gh process as far as the user can tell (HOME may differ, another
// process may have written hosts.yml), so the cache is dropped per run.
//
//go:linkname ghConfigOnce github.com/cli/go-gh/v2/pkg/config.once
var ghConfigOnce sync.Once

//go:linkname ghConfigCached github.com/cli/go-gh/v2/pkg/config.cfg
var ghConfigCached *ghConfig.Config

//go:linkname ghConfigLoadErr github.com/cli/go-gh/v2/pkg/config.loadErr
var ghConfigLoadErr error

// Package state a previous run may have left behind.
func resetProcessState() {
	ghConfigOnce = sync.Once{}
	ghConfigCached, ghConfigLoadErr = nil, nil
	root.ResetForEmbeddedRun()
	surveyCore.DisableColor = false
	ansi.DisableColors(false)
}

// Ctrl-C has to stop a run that is waiting on the network, but parts of gh
// make requests with a context of their own (the device-flow login polls
// with context.TODO for up to 15 minutes). Every gh HTTP client is built on
// http.DefaultTransport, so requests also end when the run is cancelled.
var runContext atomic.Pointer[context.Context]

type runTransport struct{ base http.RoundTripper }

type cancelOnClose struct {
	io.ReadCloser
	done func()
}

func (b cancelOnClose) Close() error {
	err := b.ReadCloser.Close()
	b.done()
	return err
}

func (t runTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	run := runContext.Load()
	if run == nil {
		return t.base.RoundTrip(r)
	}
	if err := (*run).Err(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(r.Context())
	stop := context.AfterFunc(*run, cancel)
	done := func() { stop(); cancel() }
	resp, err := t.base.RoundTrip(r.WithContext(ctx))
	if err != nil {
		done()
		return nil, err
	}
	resp.Body = cancelOnClose{resp.Body, done}
	return resp, nil
}

func init() {
	http.DefaultTransport = runTransport{http.DefaultTransport}
}

func goStrings(list **C.char, count int) []string {
	var out []string
	for i := 0; count < 0 || i < count; i++ {
		p := *(**C.char)(unsafe.Pointer(uintptr(unsafe.Pointer(list)) + uintptr(i)*unsafe.Sizeof(list)))
		if p == nil {
			break
		}
		out = append(out, C.GoString(p))
	}
	return out
}

// berrry_gh_go_main runs `gh` once. argv includes argv[0]; envp is the
// complete, NULL-terminated environment of the run; in/out/errfd are the
// run's own descriptors (dups this function closes). Returns gh's
// exit status, or 101 when gh panicked.
//
//export berrry_gh_go_main
func berrry_gh_go_main(argc C.int, argv **C.char, envp **C.char, infd, outfd, errfd C.int) (status C.int) {
	cgoSetenv, cgoUnsetenv = nil, nil
	resetProcessState()
	os.Args = goStrings(argv, int(argc))
	os.Clearenv()
	for _, entry := range goStrings(envp, -1) {
		if i := strings.IndexByte(entry, '='); i > 0 {
			os.Setenv(entry[:i], entry[i+1:])
		}
	}
	stdin, stdout, stderr := os.Stdin, os.Stdout, os.Stderr
	os.Stdin = os.NewFile(uintptr(infd), "/dev/stdin")
	os.Stdout = os.NewFile(uintptr(outfd), "/dev/stdout")
	os.Stderr = os.NewFile(uintptr(errfd), "/dev/stderr")

	// Ctrl-C: cancel the context every command runs under.
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		tick := time.NewTicker(100 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-done:
				return
			case <-tick.C:
				if C.berrry_gh_shim_cancelled() != 0 {
					cancel()
					return
				}
			}
		}
	}()
	ghcmd.BaseContext = func() context.Context { return ctx }
	runContext.Store(&ctx)

	defer func() {
		if r := recover(); r != nil {
			fmt.Fprintf(os.Stderr, "gh: panic: %v\n%s", r, debug.Stack())
			status = 101
		}
		close(done)
		runContext.Store(nil)
		cancel()
		ghcmd.BaseContext = context.Background
		// The descriptors are dups made for this run: closing the Files here
		// also clears their finalizers, which would otherwise close a reused
		// number later.
		os.Stdin.Close()
		os.Stdout.Close()
		os.Stderr.Close()
		os.Stdin, os.Stdout, os.Stderr = stdin, stdout, stderr
	}()
	return C.int(ghcmd.Main())
}

func main() {}
