# Background jobs

One registry for everything that keeps working after the user leaves an app:
music and radio playback, album downloads, a running Claude/Codex agent, a
countdown timer. Widgets publish jobs; a headless service polls them, advances
them, and drives Android keepalive; the home launcher and `app.jobs@full` show
them. Nothing else polls in the background.

```
 widget  --jobs.set/remove-->  cacheShared('jobs')  <--read--  home strip, app.jobs
                                     |
                              service.jobs  (tick(env) every 1s while jobs exist)
                                     |  media: player.poll  download: DownloadManager
                                     |  timer: countdown   agent: staleness
                                     v
                     VibeNativeActivity.agentRunnerSync(wake, status)
                     -> AgentRunnerService: foreground notification (+ wake lock)
```

## Registry: `lib/_jobs.js`

`cacheShared('jobs')` holds `{ [id]: job }` (process lifetime, survives hot
reload, dies with the process — which is right, since every handle it points at
dies too).

```js
var jobs = require('./_jobs.js');   // from apps: require('../../lib/_jobs.js') is
                                    // NOT needed; require resolves lib/ names
                                    // the same way _android.js is found.
job = {
  id,        // 'media' | 'dl:<group>' | 'agent:<provider:session>' | 'timer'
  kind,      // 'media' | 'download' | 'agent' | 'timer'
  label,     // one line, user-facing: track name, album, "claude: notes@full"
  detail,    // short right-aligned status: "01:34 / 04:59", "12/31", "working 4m"
  progress,  // 0..1 or null
  state,     // 'running' | 'paused' | 'waiting' | 'done' | 'failed'
  wake,      // true = needs the CPU with the screen off (agent working, download)
  owner,     // spec to navigate to on tap, e.g. 'app.music@full()'
  meta,      // kind-specific, see below
  updatedAt  // epoch ms, set by jobs.set
}

jobs.set(env, id, fields)   // upsert + merge, bumps updatedAt, emits 'jobs_changed'
jobs.get(env, id)
jobs.remove(env, id)
jobs.list(env)              // array, ordered media, download, agent, timer, then label
jobs.byKind(env, kind)
jobs.active(env)            // list minus done/failed
jobs.icon(kind)             // '>' media, 'v' download, '*' agent, '(o)' timer
jobs.statusLine(env)        // "Aria 01:34 | Art of Fugue 58% | claude working"
```

`jobs.set` also dispatches `__bus.emit('jobs_changed')`, which is how the
service learns it has to start ticking. Everything is guarded on
`env.cacheShared` existing, so the Kindle host (no jobs service, no JNI) just
sees an empty list.

## Kinds

**media** (id `media`, one at a time). Owned by `lib/_player.js`, the single
MediaPlayer for Music and Radio. `meta = { source: 'music'|'radio' }`. The
service calls `player.poll(env)` each tick: it refreshes position, advances the
queue at the end of a track, and updates the job's detail/progress. Music and
Radio never talk to MediaPlayer directly.

**download** (id `dl:<group>`, e.g. `dl:goldberg`). The owner enqueues files
through `android.downloadStart` (system DownloadManager, so it survives the
screen and the process) and records them:

```js
meta = { downloads: [ { dmId: 123, dest: '/sdcard/.../01 Aria.mp3', done: false } ] }
```

The service polls every not-done entry with `android.downloadQuery`, sets
`progress = done / total` and `detail = "12/31"`, and marks the job `done` or
`failed`. The owner only needs `env.fileExists(dest)` to know what it has.

**agent** (id `agent:<provider>:<sessionId>`). The terminal publishes one per
live agent tab with `state` = working | waiting | auth | blocked and `wake =
state === 'working'`, and removes it when the tab's process exits. The service
drops any agent job not updated for 90 s (the terminal was not rendering, so
nobody knows if the agent is still there).

**timer** (id `timer`). The clock publishes `meta = { endsAt }` when a
countdown starts and removes it on pause/reset. The service writes the
remaining time into `detail`; when `endsAt` passes it vibrates, sets `state =
'done'` and `label = 'Timer finished'`. The clock also arms an AlarmManager
alarm for `endsAt` so a screen-off phone still rings.

## Keepalive

`services/jobs/index.js` is the only caller of `agentRunnerSync` /
`agentRunnerStop` (the terminal used to call them directly). Every tick:

```
foreground = any active job of kind media | download | agent
wake       = any active job with wake === true
```

It syncs on change and every 30 s (the Java side has a 90 s watchdog), and
stops the service when nothing is active. Media needs no wake lock: MediaPlayer
holds its own while decoding.

That is Android (the JNI foreground service in `lib/_android.js`). A host with
a `BerrryHost.keepalive` hook gets `env.keepalive(foreground, wake, status)`
instead, called on the same schedule (and once with `false` when the last job
ends). What each host keeps running is in `env.capabilities`:

```
            bgTimer   bgAgent   bgDownload   how
Android     (unset = yes)                    foreground service + wake lock
iPad DIY    yes       yes       no           timer: local notification (env.alarms)
                                             agent: background task + looped
                                             silent audio (Main.m keepalive_apply)
iPad Store  yes       no        no           background task only (~30 s);
                                             BERRRY_STORE=1 scripts/build-ios.sh
Kindle      yes       yes       no           berrry-os-kual.sh holds powerd's
                                             preventScreenSaver for the whole run
```

The iPad keeps ticking JS in the background only while a job runs: the
display link stops, and the tick watchdog (`Runtime.m`) beats every 250 ms
instead of sleeping. Not done yet: BGContinuedProcessingTask for the Store
agent (iOS 26 SDK), a background URLSession for downloads, and a Live
Activity showing the status line.

## Native

`engine/services.c` (moved from `hosts/android/jni/host_android.c`; originally
`jsc_check_timers` in the deleted JSC runtime) runs the `service.*` widgets on
every host: the host calls `services_start` after loading the app,
`services_tick` from its loop (waking by `services_next_due_ms`),
`services_save_all` with its saves and `services_stop` before freeing the
context; `reload_js_app` restarts them in the new context. `services_tick`
calls `tick(env)` on a service whose timer fired.
Before this, a service timer only repainted the nav top and the service itself
never ran. `VibeNativeActivity` gained `downloadStart/downloadQuery/
downloadCancel` over the system DownloadManager.

## UI

- Home launcher: a strip under the status line, one row per active job
  (max 3, then "+N more"), tap = navigate to `job.owner`. Hidden when empty.
- `app.jobs@full` (Settings -> Jobs, and the strip's "+N more"): every job
  grouped by kind with Pause/Stop/Cancel/Open actions.
- Music keeps a ">" on the queue that is playing, and comes back to the same
  position because the state lives in the player, not the widget.
