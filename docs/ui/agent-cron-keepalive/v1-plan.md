# V1 Plan

1. Add native `AgentRunnerService`.
2. Add JS bridge calls from terminal.
3. Detect live Claude/Codex tabs.
4. Publish `terminal-runner.json`.
5. Hold wake lock only while working.
6. Release wake lock while waiting/auth/idle.
7. Add stop-all and diagnostics in expanded modal.

Track states:

- `working`
- `waiting`
- `auth`
- `blocked`
- `done`

Cron stays future work.
