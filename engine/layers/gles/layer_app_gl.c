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
    if (!b || !b->values || !b->count) return 0;
    if (!b->gpu_buffer) glGenBuffers(1, &b->gpu_buffer);
    if (!b->gpu_buffer) return 0;
    if (b->gpu_dirty) {
        glBindBuffer(GL_ARRAY_BUFFER, b->gpu_buffer);
        glBufferData(GL_ARRAY_BUFFER, (GLsizeiptr)(b->count * sizeof(float)),
                     b->values, GL_STATIC_DRAW);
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

/* Execute `count` four-word commands. State is deliberately explicit in the
 * stream, so a batch is self-contained and no JS-visible object ever owns
 * live GL state. `retain` copies them into the repeat buffer as they run, so
 * the batch that just drew can be drawn again. */
static int exec_app_gl_commands(LayerEngine* e, const uint32_t* cmds, int count,
                                int retain, const LayerAppGLHooks* hooks) {
    int current_surface = 0, current_program = 0;
    int changed = 0;
    if (retain) e->gl_repeat_count = 0;
    for (int ci = 0; ci < count; ci++) {
        const uint32_t* c = cmds + (size_t)ci * 4;
        if (retain && e->gl_repeat_count < GL_REPEAT_CAP) {
            memcpy(e->gl_repeat_cmds + (size_t)e->gl_repeat_count * 4, c,
                   4 * sizeof(uint32_t));
            e->gl_repeat_count++;
        }
        uint32_t op = c[0], surface = c[1];
        if ((int)surface != current_surface) {
            /* A surface that cannot be bound drops its commands. (The ring
             * tail is already past them: drain consumed the run up front.) */
            if (!begin_app_gl_surface(e, (int)surface, hooks)) continue;
            current_surface = (int)surface;
            current_program = 0;
        }
        if (op == LAYER_GL_CLEAR) {
            uint32_t off = c[2];
            if (off + 3 < GL_UNIFORM_FLOAT_CAP) {
                glClearColor(e->gl_uniform_values[off], e->gl_uniform_values[off+1],
                             e->gl_uniform_values[off+2], e->gl_uniform_values[off+3]);
                glClear(GL_COLOR_BUFFER_BIT);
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
                size >= 1 && size <= 4 && ensure_app_gl_buffer(&e->gl_buffers[id-1])) {
                AppGLProgram* p = &e->gl_programs[current_program-1];
                GLint loc = glGetAttribLocation(p->gpu_program, "a_position");
                if (loc >= 0) {
                    glBindBuffer(GL_ARRAY_BUFFER, e->gl_buffers[id-1].gpu_buffer);
                    glEnableVertexAttribArray((GLuint)loc);
                    glVertexAttribPointer((GLuint)loc, size, GL_FLOAT, GL_FALSE,
                        stride > 0 ? stride * (int)sizeof(float) : 0, (const void*)0);
                }
            }
        } else if (op == LAYER_GL_UNIFORM1 || op == LAYER_GL_UNIFORM2 ||
                   op == LAYER_GL_UNIFORM4) {
            int id = (int)c[2]; uint32_t off = c[3];
            int n = op == LAYER_GL_UNIFORM1 ? 1 : op == LAYER_GL_UNIFORM2 ? 2 : 4;
            if (id > 0 && id <= e->gl_uniform_count && off + (uint32_t)n <= GL_UNIFORM_FLOAT_CAP) {
                AppGLUniform* u = &e->gl_uniform_handles[id-1];
                int pid = u->program_handle;
                if (pid > 0 && pid <= e->gl_program_count &&
                    ensure_app_gl_program(&e->gl_programs[pid-1])) {
                    AppGLProgram* p = &e->gl_programs[pid-1];
                    if (!u->resolved) {
                        u->location = glGetUniformLocation(p->gpu_program, u->name);
                        u->resolved = 1;
                    }
                    if (current_program != pid) { glUseProgram(p->gpu_program); current_program = pid; }
                    if (u->location >= 0) {
                        const float* v = e->gl_uniform_values + off;
                        if (n == 1) glUniform1fv(u->location, 1, v);
                        else if (n == 2) glUniform2fv(u->location, 1, v);
                        else glUniform4fv(u->location, 1, v);
                    }
                }
            }
        } else if (op == LAYER_GL_DRAW && current_program > 0) {
            uint32_t mode = c[2] >> 24;
            uint32_t first = c[2] & 0x00ffffffu;
            glDrawArrays(app_gl_mode(mode), (GLint)first, (GLsizei)c[3]);
        }
        changed = 1;
    }
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glBindBuffer(GL_ARRAY_BUFFER, 0);
    if (e->fb) glViewport(0, 0, e->fb->w, e->fb->h);
    return changed;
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
