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
- smooth note attacks to reduce start clicks
- UI should follow playback head, not write callback timing

## Open Decisions
- prebuffer 1 chunk or 2 chunks before play
- drive chord highlight from AudioTrack playback head
- recover when write callbacks run late
- tune envelope/click shape if clicks remain
