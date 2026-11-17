/* engine/midi.c's synths for C callers (the wine guest's native mixer,
 * engine/wine/wine_audio.c): the same operations env.midi exposes, by the
 * id env.midi.load returned, from any thread (they take the synth lock). */
#ifndef BERRRY_MIDI_H
#define BERRRY_MIDI_H

#include <stddef.h>
#include <stdint.h>

/* A channel message (0x80..0xEF); anything else is ignored. */
void berrry_midi_send(int id, int status, int d1, int d2);
/* GM/GS/XG reset or GM master volume (leading F0 / trailing F7 optional):
 * 1 if understood. */
int berrry_midi_sysex(int id, const uint8_t *p, size_t n);
/* Add `frames` of the synth's output at 44.1 kHz mono into out. Returns its
 * active voice count after (0: nothing was added). */
int berrry_midi_render(int id, float *out, int frames);

#endif
