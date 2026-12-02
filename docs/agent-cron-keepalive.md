# Agent Terminal Keepalive Design

Berry OS needs two related systems, but the first useful piece is agent keepalive for terminal sessions.

V1 keeps Claude and Codex sessions alive while they are running in the terminal. Cron is future work: it can wake Berry OS later for scheduled jobs, but it is not the right primitive for keeping an already-running agent alive.

## Current Ground Truth

- JS widget timers (`env.timer`, `env.timeout`) only work while the Vibe process is alive.
- Headless JS services already auto-load from `services/` and their timers fire outside the nav stack, but they still depend on the process staying alive.
- Terminal keeps live tab state in `env.cacheShared('sessionTabs')`.
- Terminal already has native PTY controls such as `env.termAlive()` and `env.termKill()`.
- Claude and Codex are launched through terminal wrappers and can also be observed through tmux/session state.
- Android wake locks require native code. `WAKE_LOCK` is already declared in `hosts/android/src/main/AndroidManifest.xml`.
- Clock alarms already use Android `AlarmManager.setAlarmClock` through `_android.scheduleAlarm`; that path is useful for future cron wakes, not V1 keepalive.

## Non-Goals

- Do not build cron first.
- Do not make every widget poll in the background.
- Do not keep the app awake just because a historical agent track exists.
- Do not run long work inside Claude/Codex hook scripts.
- Do not use `setAlarmClock` as an agent keepalive mechanism.
- Do not rely on hooks to hold Android wake locks directly.

## V1: Terminal Agent Keepalive

Add a native `AgentRunnerService` that is started by the terminal when active agent tabs exist.

Responsibilities:

- Start a foreground notification while any local terminal agent is alive.
- Optionally hold a partial wake lock while at least one agent is actively working.
- Release the wake lock when agents are waiting for input, blocked on auth, or idle past a timeout.
- Stop the service when no agent tabs are alive.
- Publish runner state into `vibe/data/agent-track/terminal-runner.json`.

The terminal owns detection. The native service owns Android lifetime.

## Agent Detection

Terminal can derive V1 state from existing local process state:

1. Read `env.cacheShared('sessionTabs')`.
2. Filter tabs whose provider or launch command is `claude` or `codex`.
3. Check each tab with `env.termAlive(tab.termId)`.
4. Sample screen text for coarse state:
   - `working`: command is running and output changed recently.
   - `waiting`: prompt/input marker visible.
   - `auth`: device-auth/login text visible.
   - `blocked`: repeated error or same status for a long interval.
   - `done`: terminal process exited.

This is enough for keepalive. Hooks can improve precision later, but they are not required to start.

## Native Bridge

Expose a small bridge from JS to native:

```text
env.agentRunnerStart(payload)
env.agentRunnerHeartbeat(payload)
env.agentRunnerStop(reason)
```

`payload` should contain only aggregate state and track ids. Native should not parse terminal screens or know Claude/Codex details.

Example payload:

```json
{
  "active": 2,
  "working": 1,
  "waiting": 1,
  "tracks": ["local:codex:repo-a", "local:claude:repo-b"],
  "idleTimeoutMs": 600000,
  "wakeLock": "working-only"
}
```

## Wake Policy

Default policy:

- No agent tabs: service stopped, no wake lock.
- Agent alive and working: foreground service on, partial wake lock held.
- Agent alive but waiting/auth/blocked: foreground service on, wake lock released after a short grace period.
- No visible state change for idle timeout: wake lock released, status stays visible.
- Manual stop: release wake lock and optionally stop all tracked terminal tabs.

Keepalive must be user-controlled. Add settings before enabling broadly:

- Keep agents alive: on/off.
- Wake lock mode: `off`, `working-only`, `always-while-active`.
- Charging only: on/off.
- Idle timeout.
- Stop all active agents.

## Status Data

Keep status files oriented around what UI needs:

```json
{
  "ts": 1784250000000,
  "runner": {
    "foreground": true,
    "wakeLock": true,
    "active": 2,
    "working": 1,
    "waiting": 1,
    "idleTimeoutMs": 600000
  },
  "tracks": [
    {
      "id": "local:codex:berry-os",
      "provider": "codex",
      "state": "working",
      "name": "berry-os",
      "status": "running tests",
      "cwd": "/storage/emulated/0/berry-os",
      "termId": 17,
      "lastVisibleChange": 1784250000000,
      "keepAliveUntil": 1784250600000
    }
  ]
}
```

The home widget and expanded modal should read this file. They should not own process lifetime.

## Hooks Later

Claude/Codex hooks should publish lifecycle events through a short script:

```text
Claude/Codex hook or tmux probe
  -> berry-agent-event
  -> vibe/data/agent-track/events.jsonl
  -> terminal-runner.json
  -> widgets read status JSON
```

Hook scripts should never run the agent, sleep, poll, or hold locks. They only publish events. Terminal supervision remains the source of truth for V1 because the sessions are running inside terminal/tmux.

## Future: Cron

Cron is postponed until terminal keepalive works.

The future cron design is still useful:

- Add `service.cron` as a headless JS service.
- Read job definitions from `vibe/data/cron/jobs.json`.
- Read and write run state in `vibe/data/cron/state.json`.
- Use a single dispatcher wake rather than one Android alarm per job.
- Mirror the alarm handoff with `env.consumeCronWake()`.
- Add `_android.scheduleCronWake(env, id, triggerMs, mode)`.

Wake modes should remain explicit:

- `none`: opportunistic only.
- `process`: use `env.timer` while alive.
- `exact`: future native `setExactAndAllowWhileIdle`.
- `alarmClock`: user-visible or must-fire jobs only.

## Review Deck

The committed pager deck source lives in `docs/ui/agent-cron-keepalive/`.

The on-device pager currently reads from `vibe/data`, so use an ignored runtime mirror at `vibe/data/ui/agent-cron-keepalive/` when opening the deck:

```text
app.pager@full(path=ui/agent-cron-keepalive/pages.json)
```

## Implementation Files

- `hosts/android/src/main/AndroidManifest.xml`: declare `AgentRunnerService`.
- `hosts/android/java/com/vibe/os/AgentRunnerService.java`: foreground service, notification, wake lock.
- `vibe/android/eink/minimal_phone/lib/_android.js`: JS wrapper for native bridge calls.
- `vibe/android/eink/minimal_phone/apps/system/terminal@full/index.js`: detect agent tabs and send runner heartbeats.
- `vibe/android/eink/minimal_phone/services/agent_runner/`: optional headless publisher if terminal logic needs to be shared.

## Failure Handling

- If `AgentRunnerService` dies, terminal should reconstruct service state on the next heartbeat.
- If the app process dies despite the foreground service, local terminal agents die too; remote Box/tmux agents survive and are rediscovered by the Box probe.
- If auth is required, release the wake lock and keep the state visible as `auth`.
- If hooks fail, agent processes must continue.
- If cron misses future scheduled runs, use explicit catch-up policy per job.

## V1 Plan

1. Add native `AgentRunnerService` foreground notification without wake lock.
2. Add JS/native runner bridge.
3. Teach terminal to publish agent tab aggregate status.
4. Write `terminal-runner.json`.
5. Add wake-lock support behind settings.
6. Add stop-all and per-track diagnostics to the expanded modal.
7. Return to cron after terminal keepalive is stable.
