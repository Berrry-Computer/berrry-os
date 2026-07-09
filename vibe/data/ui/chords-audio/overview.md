# Audio Review

## Original Issues
- progression glitches when chunks missed deadlines
- clicks between generated segments
- slow first sound after starting playback
- visual state drifting from audio truth
- metronome and progression not sharing one timing path
- hot reload keeping state while live handles reset

## Current Direction
- one audio path for one-shot, progression, and metronome
- reusable buffers on JS and native sides
- JS produces ahead of AudioTrack drain
- UI asks live audio resources for playback truth
- diagrams list cost on each message

## Open Decisions
- how much queue depth is enough
- which synth work should move native
- whether to prerender more harmonic data
- what UX should show when audio repairs state
