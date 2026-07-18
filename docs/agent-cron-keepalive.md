# Agent Cron and Keepalive Design

Berry OS needs two related systems:

1. A cron scheduler that can wake the app at specific times and run small jobs.
2. An agent keepalive path that keeps Claude/Codex work alive while long-running sessions are active.

These should share status files and UI, but they should not be the same mechanism.

## Current Ground Truth

- JS widget timers (`env.timer`, `env.timeout`) only work while the Vibe process is alive.
- Headless JS services already auto-load from `services/` and their timers fire outside the nav stack.
- Clock alarms already use Android `AlarmManager.setAlarmClock` through `_android.scheduleAlarm`.
- `setAlarmClock` is strong enough to wake through Doze and app sleep, but it is user-visible and should be reserved for user-visible or high-priority wakes.
- Agent CLIs expose lifecycle signals:
  - Claude has first-class hook events such as `SessionStart`, `PostToolUse`, `Notification`, `Stop`, and `SessionEnd`.
  - Codex has hook loading/trust plumbing and can also be supervised through tmux pane state, session logs, and wrapper scripts.

## Non-Goals

- Do not make every widget poll in the background.
- Do not keep the app awake just because cron exists.
- Do not run long work inside hook scripts.
- Do not use `setAlarmClock` for every low-value refresh.
- Do not rely on Claude/Codex hooks to hold Android wake locks directly.

## Cron Architecture

Add `service.cron` as a headless JS service.

Responsibilities:

- Read job definitions from `vibe/data/cron/jobs.json`.
- Read and write run state in `vibe/data/cron/state.json`.
- Compute due jobs and next wake time.
- Run small in-process handlers.
- Queue larger jobs for a native runner or terminal/tmux runner.
- Arm one Android wake for the next due job.

The cron service should use a single dispatcher wake rather than one Android alarm per job. On startup, resume, boot, or cron wake, it runs all due jobs and then arms the next wake.

### Job Definition

```json
{
  "id": "box-track-status",
  "schedule": "*/1 * * * *",
  "handler": "cron.boxTrackStatus",
  "wake": "process",
  "catchUp": "skip",
  "enabled": true
}
```

Fields:

- `id`: stable job key.
- `schedule`: cron expression or interval alias.
- `handler`: JS handler name.
- `wake`: `none`, `process`, `exact`, or `alarmClock`.
- `catchUp`: `skip`, `once`, or `all`.
- `enabled`: boolean.
- `constraints`: optional network, charging, battery, or idle constraints.
- `timeoutMs`: maximum handler runtime.

### Wake Modes

- `none`: opportunistic only; run when app is already alive.
- `process`: use `env.timer` while alive; do not cold-wake Android.
- `exact`: use `AlarmManager.setExactAndAllowWhileIdle` if we add native support and permission handling.
- `alarmClock`: use `setAlarmClock`; reserved for user-visible or must-fire events.

Clock alarms remain `alarmClock`. Agent status refresh can usually be `process`. Morning brief can be `alarmClock` if the user expects a visible wake.

## Native Wake Handoff

Today alarms pass `alarm=HH:MM` into native code and JS consumes it through `env.consumeAlarmFire()`.

Cron should mirror that:

- Native stores pending cron id or wake token.
- JS gets `env.consumeCronWake()`.
- `_android.scheduleCronWake(env, id, triggerMs, mode)` creates the PendingIntent.
- `service.cron` handles the wake and re-arms the next one.

The native side should not know cron semantics. It only wakes the process and delivers the token.

## Agent Keepalive Architecture

Cron can wake Berry OS later, but it cannot keep a long agent session alive. Long-running agents need an Android foreground service.

Add a native `AgentRunnerService`.

Responsibilities:

- Start foreground notification while any agent is active.
- Optionally hold a partial wake lock while an agent is actively working.
- Drop wake lock when all agents are idle or after an idle timeout.
- Publish runner state into `vibe/data/agent-track/runner.json`.
- Stop itself when no sessions need keepalive.

### Agent State Flow

Agent lifecycle signals should go through a tiny bridge script:

```text
Claude/Codex hook or tmux probe
  -> berry-agent-event
  -> vibe/data/agent-track/events.jsonl
  -> AgentRunnerService start/extend/stop
  -> widgets read agent-track JSON
```

Hook scripts should be short and deterministic. They should never run the agent, sleep, poll, or hold locks. They only publish events.

### Useful Events

- `session_start`: start foreground service.
- `heartbeat`: extend keepalive TTL.
- `waiting`: keep service, release wake lock if safe.
- `blocked`: keep status visible, maybe release wake lock.
- `session_stop`: mark done and release when no active sessions remain.

Claude can publish these through hooks. Codex can publish them through hooks when configured, plus tmux/session-log supervision as a fallback.

## Status Data

Keep status file oriented around what UI needs:

```json
{
  "ts": 1784250000000,
  "runner": {
    "foreground": true,
    "wakeLock": true,
    "active": 3,
    "idle": 1
  },
  "tracks": [
    {
      "id": "box:emu:B",
      "provider": "codex",
      "state": "working",
      "status": "running tests",
      "lastHeartbeat": 1784250000000,
      "keepAliveUntil": 1784250300000
    }
  ]
}
```

The home widget should read this file. It should not own process lifetime.

## UI Surfaces

- Home compact widget: one-line fleet state and changed-track bolding.
- Expanded modal: paged per-track diagnostics.
- Cron app: jobs, last run, next run, error, enable toggle, run now.
- Agent runner app: active sessions, keepalive mode, wake lock status, stop all.

## Failure Handling

- If app cold-starts after missing multiple cron runs, use `catchUp`.
- If a job throws, record error and compute next run normally.
- If a hook script fails, agent process must continue.
- If AgentRunnerService dies, cron and tmux probe should reconstruct state on next tick.
- If Android kills the app despite foreground service, tmux-backed agents on-device will die; remote Box agents survive and are rediscovered by probe.

## V1 Plan

1. Add `service.cron` with process-only jobs and state files.
2. Add `_android.scheduleCronWake` using the existing alarm style for `alarmClock` wake mode.
3. Add native pending cron handoff mirroring `consumeAlarmFire`.
4. Add `AgentRunnerService` foreground notification without wake lock.
5. Add `berry-agent-event` script and Claude hook examples.
6. Add wake-lock option behind a setting.
7. Add Cron/Agent Runner UI after the state model stabilizes.

