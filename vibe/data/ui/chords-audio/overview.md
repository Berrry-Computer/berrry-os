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
- two chunk startup prebuffer
- UI follows playback head with display refresh lead
- late writes use urgent refill after finishing any short-write tail

## Still Watch
- tune envelope/click shape if clicks remain
- measure whether short writes or blocked writes still appear in logs
