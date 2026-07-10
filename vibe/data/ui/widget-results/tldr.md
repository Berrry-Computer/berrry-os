# TLDR

- Inline widget return: no direct return
- Best child API: emitEmbedResult({type,value})
- Embedder API: takeEmbedResult(embedId)
- Terminal adapter: result value -> termWrite
- App adapter: result value -> state/cache
- Modal adapter: result value -> returnResult

Rule: child emits intent. Embedder chooses delivery.
