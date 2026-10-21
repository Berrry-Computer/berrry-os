/* The IME half of jni_bridge_qjs.c, as the harness needs it: the InputState
 * the host hands over, and a commit that writes into it the way the Java UI
 * thread does (text + raw text, then the pulse). Its own TU because input.h
 * and engine.h cannot meet. */
#include <pthread.h>
#include <string.h>
#include "input.h"
#include "jni_bridge_qjs.h"

static InputState *g_ime_input;
static int *g_ime_needs_render;
static int g_ime_pulse;
static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;

void jni_bridge_set_input(InputState *input, int *needs_render) {
    pthread_mutex_lock(&g_mu);
    g_ime_input = input;
    g_ime_needs_render = needs_render;
    pthread_mutex_unlock(&g_mu);
}
void jni_bridge_lock_input(void) { pthread_mutex_lock(&g_mu); }
void jni_bridge_unlock_input(void) { pthread_mutex_unlock(&g_mu); }
int jni_bridge_take_ime_pulse(void) { return __atomic_exchange_n(&g_ime_pulse, 0, __ATOMIC_ACQ_REL); }

int harness_ime_attached(void) { return g_ime_input != NULL; }

void harness_ime_commit(const char *text) {
    pthread_mutex_lock(&g_mu);
    if (g_ime_input) {
        size_t n = strlen(text);
        if ((size_t)g_ime_input->text_len + n < sizeof(g_ime_input->text)) {
            memcpy(g_ime_input->text + g_ime_input->text_len, text, n + 1);
            g_ime_input->text_len += (int)n;
        }
        if ((size_t)g_ime_input->raw_text_len + n < sizeof(g_ime_input->raw_text)) {
            memcpy(g_ime_input->raw_text + g_ime_input->raw_text_len, text, n + 1);
            g_ime_input->raw_text_len += (int)n;
        }
        if (g_ime_needs_render) *g_ime_needs_render = 1;
    }
    pthread_mutex_unlock(&g_mu);
    __atomic_store_n(&g_ime_pulse, 1, __ATOMIC_RELEASE);
}
