# Bun AOT Linux boxes

Run these from the Mac. The scripts use `BOX_API_KEY` from the environment or
`~/.box-env`, and `~/.ssh/box_id_ed25519` by default. Set `BOX_SSH_KEY` or
`BOX_KNOWN_HOSTS` to use another key or known-hosts file.

```sh
box=tools/bun-aot/box
id=$("$box/fork.sh" my-stop)
"$box/boxrun.sh" "$id" sh tools/bun-aot/box/one.sh f3013 my-stop
"$box/boxrun.sh" "$id" sh tools/bun-aot/box/try.sh capped 9000
"$box/boxrun.sh" "$id" sh tools/bun-aot/box/try.sh full
"$box/boxrun.sh" "$id" env AOT_PROGRAM=../out/full.chunks sh tools/bun-aot/box/runkg.sh prompt -p hi
"$box/delete.sh" "$id"
```

Forks start from the private saved snapshot `bun-aot-base` with a four-hour
TTL. `boxrun.sh` syncs the current worktree's raiser and host sources, rebuilds
the Linux host when its sources change, then runs the command from
`~/aot/repo`. It pulls `~/aot/out/` to
`build/claude-aot-private/fan/<BOX_ID>/` in the main checkout even when the
remote command fails. Use a separate fork per worktree and unique names for
runs whose results you want to retain.

`env.sh` supplies the paths on both machines. The snapshot stages the input
image, maps, round 26 candidate driver and summary cache, extracted files,
hot list, help trace and round 28 runtime host under `~/aot/private`.
`try.sh` raises once and runs strict and keep-going help against the same
program. A cap enables the round 28 cross-function passes by default.
`run.sh NAME ARGS...` reruns the named program in both modes. `runkg.sh`
runs only keep-going. Set `AOT_PROGRAM` to use a different chunks file.
`RAISE_RTLIB=0` disables the runtime library for an A/B run.

On Linux the runtime uses a private mount namespace with an empty `/proc` to
match the Mac baseline. Linux's `/proc/self/exe` otherwise adds a stop in
`f124`. Use `AOT_PROCFS=native` to exercise the box's normal filesystem view.

The Linux host build uses a C compiler, the pinned Zig POSIX primitives and the
repo's patches for QuickJS 2026-06-04. It supports plain HTTP. Keep the target image,
generated code, traces and snapshot private.
