# Agent Terminal Keepalive

V1 starts with local terminal sessions:

- Terminal detects active Claude/Codex tabs.
- Agent Runner keeps the Android process eligible to run.
- Widgets only read status files.

Cron is future work. It can wake Berry OS later, but it should not be used to keep an active agent alive.

Hooks can improve status later. They should only publish short lifecycle events, not hold wake locks.

Open this deck with:

`app.pager@full(path~str)`

Runtime mirror path:

`ui/agent-cron-keepalive/pages.json`

Committed source:

`docs/ui/agent-cron-keepalive/`
