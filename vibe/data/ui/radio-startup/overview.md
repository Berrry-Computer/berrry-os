# Why Radio Takes A Few Seconds

Short answer: station startup waits inside Android MediaPlayer.prepare().

The radio widget tap path is:

- set UI state to ~TUNING
- create android.media.MediaPlayer
- set the station HTTPS URL
- call prepare()
- call start() only after prepare() returns

prepare() is the slow part. For an internet station, Android has to connect to the server, follow/settle the stream URL, read headers and audio data, choose the decoder, and fill enough buffer to avoid immediate underrun.

The JS/UI work is not the main delay. The code already marks buffering immediately, so the app knows it is tuning while MediaPlayer is doing network and decoder setup.

Relevant code:

- vibe/android/eink/minimal_phone/controls/input/radio@full/index.js calls android.radioPlay()
- vibe/android/eink/minimal_phone/lib/_android.js calls MediaPlayer.prepare() before start()

Potential fix direction:

- switch to prepareAsync() and native/JNI event callbacks, so the JS bridge is not waiting on a long synchronous prepare call
- optionally prewarm or keep the previous player alive briefly when skipping stations
- show a clearer "connecting / buffering" state if prepareAsync exposes progress later

Drop/restart behavior:

- the widget polls MediaPlayer.isPlaying() every 3 seconds
- if it returns false while radio state says playing, the widget assumes a silent stream drop
- it calls radioPlay() for the same station again
- it tries up to 6 reconnects before showing "stream dropped"
