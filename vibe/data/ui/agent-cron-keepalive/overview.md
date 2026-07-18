# Agent Cron + Keepalive

Two systems:

- Cron wakes Berry OS later.
- Agent Runner keeps active sessions alive now.

Cron should be a headless JS service backed by Android wake intents. Agent Runner should be a native foreground service with optional wake lock.

Hooks from Claude/Codex should only publish short lifecycle events. They should not poll, sleep, or hold Android resources.

Open this deck with:

`app.pager@full(path~str)`

Path:

`ui/agent-cron-keepalive/pages.json`

