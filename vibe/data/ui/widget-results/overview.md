# Widget Results

- env.render does not return child data
- child emits a generic embed result
- embedder reads that result after render
- terminal adapts it into typed PTY input
- app parent adapts it into state/cache
- modal parent adapts it into returnResult

Use cacheShared as the transport, not as the child-facing design.
