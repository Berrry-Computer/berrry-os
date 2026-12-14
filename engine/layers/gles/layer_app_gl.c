/* App shader layers: replay the env.layers.gl command stream into GL
 * surfaces (see layer_app_gl.h). Moved out of hosts/android/jni/layer_gpu.c so the iOS
 * GL thread runs the same executor as Android's compositor worker. */
#include "layer_app_gl.h"
#include "layer_gles.h"

unsigned int layer_gl_compile_shader(unsigned int type, const char* source) {
    GLuint shader = glCreateShader((GLenum)type);
    glShaderSource(shader, 1, &source, NULL);
    glCompileShader(shader);
    GLint ok = 0;
    glGetShaderiv(shader, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[512] = {0};
        glGetShaderInfoLog(shader, sizeof(log), NULL, log);
        LOGE("GL shader compile failed: %s", log);
        glDeleteShader(shader);
        return 0;
    }
    return shader;
}

static int ensure_app_gl_program(AppGLProgram* p) {
    if (!p || p->failed) return 0;
    if (p->gpu_program && !p->gpu_dirty) return 1;
    if (p->gpu_program) glDeleteProgram(p->gpu_program);
    p->gpu_program = 0;
    GLuint vs = layer_gl_compile_shader(GL_VERTEX_SHADER, p->vertex_source);
    GLuint fs = layer_gl_compile_shader(GL_FRAGMENT_SHADER, p->fragment_source);
    if (!vs || !fs) {
        if (vs) glDeleteShader(vs);
        if (fs) glDeleteShader(fs);
        p->failed = 1;
        return 0;
    }
    GLuint program = glCreateProgram();
    glAttachShader(program, vs); glAttachShader(program, fs);
    glLinkProgram(program);
    glDeleteShader(vs); glDeleteShader(fs);
    GLint ok = 0; glGetProgramiv(program, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[512] = {0};
        glGetProgramInfoLog(program, sizeof(log), NULL, log);
        LOGE("app GL program link failed: %s", log);
        glDeleteProgram(program); p->failed = 1;
        return 0;
    }
    p->gpu_program = program;
    p->gpu_dirty = 0;
    return 1;
}

static int ensure_app_gl_buffer(AppGLBuffer* b) {
    if (!b || !b->count || (!b->values && !b->indices)) return 0;
    if (!b->gpu_buffer) glGenBuffers(1, &b->gpu_buffer);
    if (!b->gpu_buffer) return 0;
    if (b->gpu_dirty) {
        GLenum target = b->indices ? GL_ELEMENT_ARRAY_BUFFER : GL_ARRAY_BUFFER;
        glBindBuffer(target, b->gpu_buffer);
        if (b->indices)
            glBufferData(target, (GLsizeiptr)(b->count * sizeof(uint16_t)), b->indices, GL_STATIC_DRAW);
        else
            glBufferData(target, (GLsizeiptr)(b->count * sizeof(float)), b->values, GL_STATIC_DRAW);
        b->gpu_dirty = 0;
    }
    return glGetError() == GL_NO_ERROR;
}

/* The engine-owned texture a GL compositor samples (Android). */
static GLuint own_surface_texture(LayerTexture* t, const AppGLSurface* s) {
    if (!t->gpu_texture) {
        glGenTextures(1, &t->gpu_texture);
        glBindTexture(GL_TEXTURE_2D, t->gpu_texture);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, s->w, s->h, 0,
                     GL_RGBA, GL_UNSIGNED_BYTE, NULL);
        t->gpu_dirty = 0;
    }
    return t->gpu_texture;
}

static int begin_app_gl_surface(LayerEngine* e, int surface_id,
                                const LayerAppGLHooks* hooks) {
    if (!e || surface_id <= 0 || surface_id > e->gl_surface_count) return 0;
    AppGLSurface* s = &e->gl_surfaces[surface_id - 1];
    if (s->texture_handle <= 0 || s->texture_handle > e->texture_handle_count) return 0;
    LayerTexture* t = e->texture_handles[s->texture_handle - 1];
    if (!t) return 0;
    GLuint texture = hooks && hooks->surface_target
        ? hooks->surface_target(hooks->user, e, surface_id, s->w, s->h)
        : own_surface_texture(t, s);
    if (!texture) return 0;
    if (!s->framebuffer) glGenFramebuffers(1, &s->framebuffer);
    glBindFramebuffer(GL_FRAMEBUFFER, s->framebuffer);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
                           GL_TEXTURE_2D, texture, 0);
    if (s->depth) {
        if (!s->depth_rb || s->depth_w != s->w || s->depth_h != s->h) {
            if (!s->depth_rb) glGenRenderbuffers(1, &s->depth_rb);
            glBindRenderbuffer(GL_RENDERBUFFER, s->depth_rb);
            glRenderbufferStorage(GL_RENDERBUFFER, GL_DEPTH_COMPONENT24, s->w, s->h);
            glBindRenderbuffer(GL_RENDERBUFFER, 0);
            s->depth_w = s->w; s->depth_h = s->h;
        }
        glFramebufferRenderbuffer(GL_FRAMEBUFFER, GL_DEPTH_ATTACHMENT,
                                  GL_RENDERBUFFER, s->depth_rb);
    }
    if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
        LOGE("app GL surface %d framebuffer incomplete", surface_id);
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        return 0;
    }
    glViewport(0, 0, s->w, s->h);
    /* App GL surfaces draw before the scene and share the context, so the
     * shadow has to learn about this too or the scene will trust a stale one. */
    glDisable(GL_SCISSOR_TEST);
    e->gpu_scissor_on = 0;
    return 1;
}

static GLenum app_gl_mode(uint32_t id) {
    if (id == LAYER_GL_TRIANGLE_STRIP) return GL_TRIANGLE_STRIP;
    if (id == LAYER_GL_LINES) return GL_LINES;
    return GL_TRIANGLES;
}

/* The state a batch (and every surface switch in it) starts from, and leaves
 * behind for the compositor that shares the context: no depth test, no cull,
 * no blend, depth writes on, no vertex arrays the batch enabled. */
static void reset_app_gl_state(uint32_t* attrib_mask) {
    glDisable(GL_DEPTH_TEST);
    glDepthMask(GL_TRUE);
    glDisable(GL_CULL_FACE);
    glDisable(GL_BLEND);
    for (int i = 0; i < 32 && *attrib_mask; i++)
        if (*attrib_mask & (1u << i)) {
            glDisableVertexAttribArray((GLuint)i);
            *attrib_mask &= ~(1u << i);
        }
}

static void app_gl_enable(uint32_t cap, uint32_t arg, int on) {
    if (cap == LAYER_GL_CAP_DEPTH_TEST) {
        if (on) { glEnable(GL_DEPTH_TEST); glDepthFunc(GL_LEQUAL);
                  glDepthMask((arg & 1u) ? GL_FALSE : GL_TRUE); }
        else { glDisable(GL_DEPTH_TEST); glDepthMask(GL_TRUE); }
    } else if (cap == LAYER_GL_CAP_CULL_FACE) {
        if (on) { glEnable(GL_CULL_FACE); glFrontFace(GL_CCW);
                  glCullFace(arg == 1 ? GL_FRONT : GL_BACK); }
        else glDisable(GL_CULL_FACE);
    } else if (cap == LAYER_GL_CAP_BLEND) {
        if (!on) { glDisable(GL_BLEND); return; }
        glEnable(GL_BLEND);
        if (arg == LAYER_GL_BLEND_ADDITIVE) glBlendFunc(GL_SRC_ALPHA, GL_ONE);
        else if (arg == LAYER_GL_BLEND_PREMULTIPLIED) glBlendFunc(GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
        else glBlendFuncSeparate(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA, GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
    }
}

/* Render to texture: the GL texture holding another app GL surface's
 * pixels, to sample while drawing `current` (0 when it is `current` itself:
 * a feedback loop GL leaves undefined). Surfaces sample linear and clamped
 * whatever the flags ask: the same texture is what the compositor shows. */
static GLuint surface_texture(LayerEngine* e, LayerTexture* t, int current,
                              const LayerAppGLHooks* hooks) {
    int sid = t->gl_surface_handle;
    if (sid <= 0 || sid > e->gl_surface_count || sid == current) return 0;
    if (hooks && hooks->surface_sample) return hooks->surface_sample(hooks->user, e, sid);
    if (hooks && hooks->surface_target) return 0;   /* a host without the hook */
    return t->gpu_texture;
}

/* The GL texture holding painted texture `id`, uploaded or refreshed when its
 * pixels changed. 0 = no such live texture (or a GL surface: see
 * surface_texture). */
static GLuint sampled_texture(LayerEngine* e, int id, int flags) {
    LayerTexture* t = layer_texture_by_id(e, id);
    if (!t || !t->pixels || t->gl_surface_handle || t->w <= 0 || t->h <= 0) return 0;
    AppGLSampled* slot = NULL;
    for (int i = 0; i < e->gl_sampled_count; i++)
        if (e->gl_sampled[i].handle == id) { slot = &e->gl_sampled[i]; break; }
    if (!slot) {
        if (e->gl_sampled_count >= GL_SAMPLED_CAP) return 0;
        slot = &e->gl_sampled[e->gl_sampled_count++];
        memset(slot, 0, sizeof(*slot));
        slot->handle = id;
    }
    if (!slot->gl) {
        glGenTextures(1, &slot->gl);
        slot->serial = 0;
    }
    glBindTexture(GL_TEXTURE_2D, slot->gl);
    if (slot->serial != t->serial || slot->version != t->version ||
        slot->w != t->w || slot->h != t->h) {
        glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, t->w, t->h, 0, GL_RGBA,
                     GL_UNSIGNED_BYTE, t->pixels);
        slot->serial = t->serial; slot->version = t->version;
        slot->w = t->w; slot->h = t->h;
        slot->flags = -1;
    }
    if (slot->flags != flags) {
        GLint f = (flags & LAYER_GL_TEX_NEAREST) ? GL_NEAREST : GL_LINEAR;
        GLint wrap = (flags & LAYER_GL_TEX_REPEAT) ? GL_REPEAT : GL_CLAMP_TO_EDGE;
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, f);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, f);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, wrap);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, wrap);
        slot->flags = flags;
    }
    return slot->gl;
}

/* Sampled textures whose id died (freeTexture, or the owner went) go now. */
static void collect_sampled(LayerEngine* e) {
    int n = 0;
    for (int i = 0; i < e->gl_sampled_count; i++) {
        AppGLSampled* s = &e->gl_sampled[i];
        LayerTexture* t = layer_texture_by_id(e, s->handle);
        if (!t || t->serial != s->serial) {
            if (s->gl) glDeleteTextures(1, &s->gl);
            continue;
        }
        if (n != i) e->gl_sampled[n] = *s;
        n++;
    }
    e->gl_sampled_count = n;
}

/* Resolve a uniform (or attribute) handle and make its program current.
 * Returns its location, -1 when it has none. */
static GLint app_gl_location(LayerEngine* e, int id, int attrib, int* current_program) {
    if (id <= 0 || id > e->gl_uniform_count) return -1;
    AppGLUniform* u = &e->gl_uniform_handles[id-1];
    if (u->attrib != attrib) return -1;
    int pid = u->program_handle;
    if (pid <= 0 || pid > e->gl_program_count ||
        !ensure_app_gl_program(&e->gl_programs[pid-1])) return -1;
    AppGLProgram* p = &e->gl_programs[pid-1];
    if (!u->resolved) {
        u->location = attrib ? glGetAttribLocation(p->gpu_program, u->name)
                             : glGetUniformLocation(p->gpu_program, u->name);
        u->resolved = 1;
    }
    if (!attrib && *current_program != pid) {
        glUseProgram(p->gpu_program);
        *current_program = pid;
    }
    return u->location;
}

/* Execute `count` four-word commands. State is deliberately explicit in the
 * stream, so a batch is self-contained and no JS-visible object ever owns
 * live GL state. `retain` copies them into the repeat buffer as they run, so
 * the batch that just drew can be drawn again. */
static int exec_app_gl_commands(LayerEngine* e, const uint32_t* cmds, int count,
                                int retain, const LayerAppGLHooks* hooks) {
    int current_surface = 0, current_program = 0;
    int changed = 0, index_buffer = 0;
    uint32_t attrib_mask = 0, unit_mask = 0;
    if (retain) e->gl_repeat_count = 0;
    if (e->gl_sampled_count) collect_sampled(e);
    reset_app_gl_state(&attrib_mask);
    for (int ci = 0; ci < count; ci++) {
        const uint32_t* c = cmds + (size_t)ci * 4;
        if (retain && e->gl_repeat_count < GL_REPEAT_CAP) {
            memcpy(e->gl_repeat_cmds + (size_t)e->gl_repeat_count * 4, c,
                   4 * sizeof(uint32_t));
            e->gl_repeat_count++;
        }
        uint32_t op = c[0], surface = c[1];
        if ((int)surface != current_surface) {
            /* Textures bound for the last surface could be the next one's
             * target (render to texture): drop them before switching. */
            for (int u = 0; unit_mask && u < LAYER_GL_TEXTURE_UNITS; u++)
                if (unit_mask & (1u << u)) {
                    glActiveTexture(GL_TEXTURE0 + (GLenum)u);
                    glBindTexture(GL_TEXTURE_2D, 0);
                    unit_mask &= ~(1u << u);
                }
            glActiveTexture(GL_TEXTURE0);
            /* A surface that cannot be bound drops its commands. (The ring
             * tail is already past them: drain consumed the run up front.) */
            if (!begin_app_gl_surface(e, (int)surface, hooks)) continue;
            current_surface = (int)surface;
            current_program = 0;
            index_buffer = 0;
            reset_app_gl_state(&attrib_mask);
        }
        if (op == LAYER_GL_CLEAR) {
            uint32_t off = c[2];
            if (off + 3 < GL_UNIFORM_FLOAT_CAP) {
                AppGLSurface* s = &e->gl_surfaces[current_surface - 1];
                glClearColor(e->gl_uniform_values[off], e->gl_uniform_values[off+1],
                             e->gl_uniform_values[off+2], e->gl_uniform_values[off+3]);
                if (s->depth) {
                    glDepthMask(GL_TRUE);
                    glClearDepthf(1.0f);
                    glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
                } else {
                    glClear(GL_COLOR_BUFFER_BIT);
                }
            }
        } else if (op == LAYER_GL_USE_PROGRAM) {
            int id = (int)c[2];
            if (id > 0 && id <= e->gl_program_count &&
                ensure_app_gl_program(&e->gl_programs[id-1])) {
                glUseProgram(e->gl_programs[id-1].gpu_program);
                current_program = id;
            }
        } else if (op == LAYER_GL_BIND_BUFFER) {
            int id = (int)c[2];
            int size = (int)(c[3] & 0xffffu);
            int stride = (int)(c[3] >> 16);
            if (id > 0 && id <= e->gl_buffer_count && current_program > 0 &&
                !e->gl_buffers[id-1].indices &&
                size >= 1 && size <= 4 && ensure_app_gl_buffer(&e->gl_buffers[id-1])) {
                AppGLProgram* p = &e->gl_programs[current_program-1];
                GLint loc = glGetAttribLocation(p->gpu_program, "a_position");
                if (loc >= 0) {
                    glBindBuffer(GL_ARRAY_BUFFER, e->gl_buffers[id-1].gpu_buffer);
                    glEnableVertexAttribArray((GLuint)loc);
                    if (loc < 32) attrib_mask |= 1u << loc;
                    glVertexAttribPointer((GLuint)loc, size, GL_FLOAT, GL_FALSE,
                        stride > 0 ? stride * (int)sizeof(float) : 0, (const void*)0);
                }
            }
        } else if (op == LAYER_GL_ATTRIB) {
            int id = (int)(c[2] & 0xffffu), aid = (int)(c[2] >> 16);
            int size = (int)(c[3] & 0xffu), stride = (int)((c[3] >> 8) & 0xffu);
            int offset = (int)(c[3] >> 16);
            if (id > 0 && id <= e->gl_buffer_count && !e->gl_buffers[id-1].indices &&
                size >= 1 && size <= 4 && ensure_app_gl_buffer(&e->gl_buffers[id-1])) {
                GLint loc = app_gl_location(e, aid, 1, &current_program);
                if (loc >= 0) {
                    glBindBuffer(GL_ARRAY_BUFFER, e->gl_buffers[id-1].gpu_buffer);
                    glEnableVertexAttribArray((GLuint)loc);
                    if (loc < 32) attrib_mask |= 1u << loc;
                    glVertexAttribPointer((GLuint)loc, size, GL_FLOAT, GL_FALSE,
                        stride * (int)sizeof(float),
                        (const void*)((size_t)offset * sizeof(float)));
                }
            }
        } else if (op == LAYER_GL_BIND_INDEX) {
            int id = (int)c[2];
            if (id > 0 && id <= e->gl_buffer_count && e->gl_buffers[id-1].indices &&
                ensure_app_gl_buffer(&e->gl_buffers[id-1])) {
                glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, e->gl_buffers[id-1].gpu_buffer);
                index_buffer = id;
            }
        } else if (op == LAYER_GL_UNIFORM1 || op == LAYER_GL_UNIFORM2 ||
                   op == LAYER_GL_UNIFORM3 || op == LAYER_GL_UNIFORM4 ||
                   op == LAYER_GL_UNIFORM_MAT4) {
            uint32_t off = c[3];
            int n = op == LAYER_GL_UNIFORM1 ? 1 : op == LAYER_GL_UNIFORM2 ? 2
                  : op == LAYER_GL_UNIFORM3 ? 3 : op == LAYER_GL_UNIFORM4 ? 4 : 16;
            if (off + (uint32_t)n <= GL_UNIFORM_FLOAT_CAP) {
                GLint loc = app_gl_location(e, (int)c[2], 0, &current_program);
                if (loc >= 0) {
                    const float* v = e->gl_uniform_values + off;
                    if (n == 1) glUniform1fv(loc, 1, v);
                    else if (n == 2) glUniform2fv(loc, 1, v);
                    else if (n == 3) glUniform3fv(loc, 1, v);
                    else if (n == 4) glUniform4fv(loc, 1, v);
                    else glUniformMatrix4fv(loc, 1, GL_FALSE, v);
                }
            }
        } else if (op == LAYER_GL_TEXTURE) {
            int uid = (int)(c[3] & 0xffffu);
            int unit = (int)((c[3] >> 16) & 0xffu), flags = (int)(c[3] >> 24);
            if (unit < LAYER_GL_TEXTURE_UNITS) {
                glActiveTexture(GL_TEXTURE0 + (GLenum)unit);
                LayerTexture* st = layer_texture_by_id(e, (int)c[2]);
                GLuint tex = st && st->gl_surface_handle
                    ? surface_texture(e, st, current_surface, hooks)
                    : sampled_texture(e, (int)c[2], flags);
                glBindTexture(GL_TEXTURE_2D, tex);
                unit_mask |= 1u << unit;
                glActiveTexture(GL_TEXTURE0);
                GLint loc = app_gl_location(e, uid, 0, &current_program);
                if (loc >= 0) glUniform1i(loc, unit);
            }
        } else if (op == LAYER_GL_ENABLE || op == LAYER_GL_DISABLE) {
            app_gl_enable(c[2], c[3], op == LAYER_GL_ENABLE);
        } else if (op == LAYER_GL_DRAW && current_program > 0) {
            uint32_t mode = c[2] >> 24;
            uint32_t first = c[2] & 0x00ffffffu;
            glDrawArrays(app_gl_mode(mode), (GLint)first, (GLsizei)c[3]);
        } else if (op == LAYER_GL_DRAW_ELEMENTS && current_program > 0 && index_buffer > 0) {
            uint32_t mode = c[2] >> 24;
            uint32_t first = c[2] & 0x00ffffffu;
            uint32_t n = c[3];
            if ((size_t)first + n <= e->gl_buffers[index_buffer-1].count)
                glDrawElements(app_gl_mode(mode), (GLsizei)n, GL_UNSIGNED_SHORT,
                               (const void*)((size_t)first * sizeof(uint16_t)));
        }
        changed = 1;
    }
    reset_app_gl_state(&attrib_mask);
    for (int u = 0; u < LAYER_GL_TEXTURE_UNITS; u++)
        if (unit_mask & (1u << u)) {
            glActiveTexture(GL_TEXTURE0 + (GLenum)u);
            glBindTexture(GL_TEXTURE_2D, 0);
        }
    glActiveTexture(GL_TEXTURE0);
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glBindBuffer(GL_ARRAY_BUFFER, 0);
    glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, 0);
    if (e->fb) glViewport(0, 0, e->fb->w, e->fb->h);
    return changed;
}

/* Delete what the executor allocated beyond the engine's own tables (depth
 * buffers, sampled textures). The host's GL context must be current. */
void layer_app_gl_release(LayerEngine* e) {
    if (!e) return;
    for (int i = 0; i < e->gl_surface_count; i++) {
        AppGLSurface* s = &e->gl_surfaces[i];
        if (s->depth_rb) glDeleteRenderbuffers(1, &s->depth_rb);
        s->depth_rb = 0; s->depth_w = s->depth_h = 0;
    }
    for (int i = 0; i < e->gl_sampled_count; i++)
        if (e->gl_sampled[i].gl) glDeleteTextures(1, &e->gl_sampled[i].gl);
    e->gl_sampled_count = 0;
}

int layer_app_gl_pending(const LayerEngine* e) {
    if (!e) return 0;
    if (e->gl_dirty) return 1;
    return e->gl_repeat_enabled && e->gl_repeat_count > 0;
}

int layer_app_gl_drain(LayerEngine* e, const LayerAppGLHooks* hooks) {
    if (!e) return 0;
    uint32_t head = __atomic_load_n(&e->gl_control_words[1], __ATOMIC_ACQUIRE);
    uint32_t pending = head - e->gl_command_tail;
    if (pending > GL_COMMAND_CAP) {
        e->gl_command_tail = head - GL_COMMAND_CAP;
        pending = GL_COMMAND_CAP;
        LOGE("app GL command ring overflow; retained newest %u entries", pending);
    }
    /* The ring is circular and the executor wants a flat run, so linearise the
     * pending window first. It is the same memory either way. */
    static uint32_t linear[GL_COMMAND_CAP * 4];
    int n = 0;
    while (e->gl_command_tail != head && n < GL_COMMAND_CAP) {
        memcpy(linear + (size_t)n * 4,
               e->gl_commands + (size_t)(e->gl_command_tail & (GL_COMMAND_CAP - 1u)) * 4,
               4 * sizeof(uint32_t));
        e->gl_command_tail++;
        n++;
    }
    /* Retain only a real batch: a drain woken by a resource creation alone
     * (gl_dirty, no commands) must not wipe the batch that is repeating. */
    int changed = exec_app_gl_commands(e, linear, n, n > 0 && e->gl_repeat_enabled, hooks);
    e->gl_control_words[2] = e->gl_command_tail;
    e->gl_dirty = 0;
    return changed;
}

/* Called every vsync while repeat is on: no JS, no commit, no input required. */
int layer_app_gl_replay(LayerEngine* e, int64_t now_ms, const LayerAppGLHooks* hooks) {
    if (!e || !e->gl_repeat_enabled || e->gl_repeat_count <= 0) return 0;
    if (!e->gl_time_origin_ms) e->gl_time_origin_ms = now_ms;
    e->gl_uniform_values[GL_TIME_SLOT] =
        (float)(now_ms - e->gl_time_origin_ms) / 1000.0f;
    e->gl_uniform_values[GL_TIME_SLOT + 1] =
        (float)((now_ms / 16) & 1);
    return exec_app_gl_commands(e, e->gl_repeat_cmds, e->gl_repeat_count, 0, hooks);
}
