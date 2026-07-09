# Compared

## Chords Audio
- realtime JS PCM producer
- JNI carries raw chunks
- AudioTrack deadline misses become clicks/glitches
- UI must check live audio handles

## Radio App
- native/media stack owns decode + timing
- JS sends play/stop/volume
- delays become buffering, not clicks
- failures are network/codec/player state

## Terminal App
- PTY produces text bytes
- JS renders snapshots
- delays become stale UI, not sound defects
- cache can preserve PTY handles

## Key Difference
- chords is a realtime producer
- radio is a native streaming consumer
- terminal is an event/render surface
