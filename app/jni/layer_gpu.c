/* GLES compositor. A worker thread owns the EGL context and draws the scene
 * at each Choreographer vsync; JS never touches GL. Android only. */
#include "layer_internal.h"

#include <android/choreographer.h>
#include <android/looper.h>
#include <android/native_window.h>
#include <sys/system_properties.h>
#include <EGL/egl.h>
#include <GLES3/gl3.h>
#include <android/log.h>
#include <stdarg.h>

/* layer_surface.h: the shared layer engine logs here. */
void layer_log(char level, const char* fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    __android_log_vprint(level == 'E' ? ANDROID_LOG_ERROR : ANDROID_LOG_INFO,
                         "VibeLayers", fmt, ap);
    va_end(ap);
}

#ifndef EGL_OPENGL_ES3_BIT_KHR
#define EGL_OPENGL_ES3_BIT_KHR 0x0040
#endif

static GLuint compile_shader(GLenum type, const char* source) {
    GLuint shader = glCreateShader(type);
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
    GLuint vs = compile_shader(GL_VERTEX_SHADER, p->vertex_source);
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, p->fragment_source);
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

static int begin_app_gl_surface(LayerEngine* e, int surface_id) {
    if (!e || surface_id <= 0 || surface_id > e->gl_surface_count) return 0;
    AppGLSurface* s = &e->gl_surfaces[surface_id - 1];
    if (s->texture_handle <= 0 || s->texture_handle > e->texture_handle_count) return 0;
    LayerTexture* t = e->texture_handles[s->texture_handle - 1];
    if (!t) return 0;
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
    if (!s->framebuffer) glGenFramebuffers(1, &s->framebuffer);
    glBindFramebuffer(GL_FRAMEBUFFER, s->framebuffer);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0,
                           GL_TEXTURE_2D, t->gpu_texture, 0);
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

/* Replay newly published commands with EGL current on the render worker.
 * State is deliberately explicit in the stream, so a batch is self-contained
 * and no JS-visible object ever owns live GL state. */
/* Execute `count` four-word commands. `retain` copies them into the repeat
 * buffer as they run, so the batch that just drew can be drawn again. */
static int exec_app_gl_commands(LayerEngine* e, const uint32_t* cmds, int count,
                                int retain) {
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
            if (!begin_app_gl_surface(e, (int)surface)) {
                e->gl_command_tail++;
                continue;
            }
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

static int drain_app_gl_commands(LayerEngine* e) {
    if (!e || !e->gpu_ready) return 0;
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
    int changed = exec_app_gl_commands(e, linear, n, e->gl_repeat_enabled);
    e->gl_control_words[2] = e->gl_command_tail;
    e->gl_dirty = 0;
    return changed;
}

/* Re-run the retained batch with the engine's clock in the time slot. Called
 * every vsync while repeat is on: no JS, no commit, no input required. */
static int replay_app_gl_commands(LayerEngine* e, int64_t now_ms) {
    if (!e || !e->gpu_ready || !e->gl_repeat_enabled || e->gl_repeat_count <= 0)
        return 0;
    if (!e->gl_time_origin_ms) e->gl_time_origin_ms = now_ms;
    e->gl_uniform_values[GL_TIME_SLOT] =
        (float)(now_ms - e->gl_time_origin_ms) / 1000.0f;
    e->gl_uniform_values[GL_TIME_SLOT + 1] =
        (float)((now_ms / 16) & 1);
    return exec_app_gl_commands(e, e->gl_repeat_cmds, e->gl_repeat_count, 0);
}

static int create_gpu_program(LayerEngine* e) {
    static const char* vertex_source =
        "attribute vec2 a_pos;\n"
        "attribute vec2 a_uv;\n"
        "varying vec2 v_uv;\n"
        "void main(){ v_uv=a_uv; gl_Position=vec4(a_pos,0.0,1.0); }\n";
    static const char* fragment_source =
        "precision mediump float;\n"
        "uniform sampler2D u_tex;\n"
        "uniform float u_opacity;\n"
        "uniform float u_filter;\n"
        "uniform vec2 u_texel;\n"
        "varying vec2 v_uv;\n"
        "void main(){\n"
        " vec4 c=texture2D(u_tex,v_uv);\n"
        " if(u_filter>0.5){\n"
        "  c=vec4(0.0);\n"
        "  for(int iy=-2;iy<=2;iy++){\n"
        "   for(int ix=-2;ix<=2;ix++){\n"
        "    c+=texture2D(u_tex,v_uv+vec2(float(ix),float(iy))*u_texel*1.5)*0.04;\n"
        "   }\n"
        "  }\n"
        " }\n"
        " gl_FragColor=vec4(c.rgb,c.a*u_opacity);\n"
        "}\n";
    GLuint vs = compile_shader(GL_VERTEX_SHADER, vertex_source);
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, fragment_source);
    if (!vs || !fs) { if (vs) glDeleteShader(vs); if (fs) glDeleteShader(fs); return 0; }
    e->gpu_program = glCreateProgram();
    glAttachShader(e->gpu_program, vs);
    glAttachShader(e->gpu_program, fs);
    glLinkProgram(e->gpu_program);
    glDeleteShader(vs); glDeleteShader(fs);
    GLint ok = 0;
    glGetProgramiv(e->gpu_program, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[512] = {0};
        glGetProgramInfoLog(e->gpu_program, sizeof(log), NULL, log);
        LOGE("GL program link failed: %s", log);
        glDeleteProgram(e->gpu_program); e->gpu_program = 0;
        return 0;
    }
    e->gpu_pos = glGetAttribLocation(e->gpu_program, "a_pos");
    e->gpu_uv = glGetAttribLocation(e->gpu_program, "a_uv");
    e->gpu_sampler = glGetUniformLocation(e->gpu_program, "u_tex");
    e->gpu_opacity = glGetUniformLocation(e->gpu_program, "u_opacity");
    e->gpu_filter = glGetUniformLocation(e->gpu_program, "u_filter");
    e->gpu_texel = glGetUniformLocation(e->gpu_program, "u_texel");
    return 1;
}

static int create_instance_program(LayerEngine* e) {
    const char* version = (const char*)glGetString(GL_VERSION);
    if (!version || !strstr(version, "OpenGL ES 3.")) return 0;
    static const char* vertex_source =
        "#version 300 es\n"
        "layout(location=0) in vec2 a_corner;\n"
        "layout(location=1) in vec4 a_center_axis_x;\n"
        "layout(location=2) in vec4 a_axis_y_opacity;\n"
        "uniform vec2 u_viewport;\n"
        "uniform float u_offset_x;\n"
        "out vec2 v_uv;\n"
        "out float v_opacity;\n"
        "void main(){\n"
        " vec2 center=a_center_axis_x.xy+vec2(u_offset_x,0.0);\n"
        " vec2 p=center+a_corner.x*a_center_axis_x.zw+a_corner.y*a_axis_y_opacity.xy;\n"
        " gl_Position=vec4(p.x*2.0/u_viewport.x-1.0,1.0-p.y*2.0/u_viewport.y,0.0,1.0);\n"
        " v_uv=a_corner*0.5+0.5; v_opacity=a_axis_y_opacity.z;\n"
        "}\n";
    static const char* fragment_source =
        "#version 300 es\n"
        "precision mediump float;\n"
        "uniform sampler2D u_tex;\n"
        "uniform float u_filter;\n"
        "uniform vec2 u_texel;\n"
        "in vec2 v_uv;\n"
        "in float v_opacity;\n"
        "out vec4 frag_color;\n"
        "void main(){\n"
        " vec4 c=texture(u_tex,v_uv);\n"
        " if(u_filter>0.5){\n"
        "  c=vec4(0.0);\n"
        "  for(int iy=-2;iy<=2;iy++){\n"
        "   for(int ix=-2;ix<=2;ix++){\n"
        "    c+=texture(u_tex,v_uv+vec2(float(ix),float(iy))*u_texel*1.5)*0.04;\n"
        "   }\n"
        "  }\n"
        " }\n"
        " frag_color=vec4(c.rgb,c.a*v_opacity);\n"
        "}\n";
    GLuint vs = compile_shader(GL_VERTEX_SHADER, vertex_source);
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, fragment_source);
    if (!vs || !fs) {
        if (vs) glDeleteShader(vs);
        if (fs) glDeleteShader(fs);
        return 0;
    }
    e->gpu_instance_program = glCreateProgram();
    glAttachShader(e->gpu_instance_program, vs);
    glAttachShader(e->gpu_instance_program, fs);
    glLinkProgram(e->gpu_instance_program);
    glDeleteShader(vs);
    glDeleteShader(fs);
    GLint ok = 0;
    glGetProgramiv(e->gpu_instance_program, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[512] = {0};
        glGetProgramInfoLog(e->gpu_instance_program, sizeof(log), NULL, log);
        LOGE("GL instance program link failed: %s", log);
        glDeleteProgram(e->gpu_instance_program);
        e->gpu_instance_program = 0;
        return 0;
    }
    e->gpu_instance_sampler = glGetUniformLocation(e->gpu_instance_program, "u_tex");
    e->gpu_instance_filter = glGetUniformLocation(e->gpu_instance_program, "u_filter");
    e->gpu_instance_texel = glGetUniformLocation(e->gpu_instance_program, "u_texel");
    e->gpu_instance_viewport = glGetUniformLocation(e->gpu_instance_program, "u_viewport");
    e->gpu_instance_offset_x = glGetUniformLocation(e->gpu_instance_program, "u_offset_x");
    static const GLfloat corners[8] = { -1,-1, -1,1, 1,-1, 1,1 };
    glGenBuffers(1, &e->gpu_corner_vbo);
    glBindBuffer(GL_ARRAY_BUFFER, e->gpu_corner_vbo);
    glBufferData(GL_ARRAY_BUFFER, sizeof(corners), corners, GL_STATIC_DRAW);
    glGenBuffers(1, &e->gpu_instance_vbo);
    glBindBuffer(GL_ARRAY_BUFFER, 0);
    if (!e->gpu_corner_vbo || !e->gpu_instance_vbo || glGetError() != GL_NO_ERROR)
        return 0;
    e->gpu_instancing = 1;
    return 1;
}

static void gpu_detach_current(LayerEngine* e) {
    if (!e) return;
    if (e->egl_display != EGL_NO_DISPLAY) {
        eglMakeCurrent(e->egl_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        if (e->egl_context != EGL_NO_CONTEXT) {
            /* Make it current once more while deleting objects. Some drivers
             * tolerate deletes after unbind, but GLES does not promise it. */
            if (e->egl_surface != EGL_NO_SURFACE)
                eglMakeCurrent(e->egl_display, e->egl_surface, e->egl_surface, e->egl_context);
            for (LayerTexture* texture = e->textures; texture; texture = texture->next) {
                if (texture->gpu_texture) glDeleteTextures(1, &texture->gpu_texture);
                texture->gpu_texture = 0;
                texture->gpu_dirty = 1;
            }
            for (int i = 0; i < e->gl_surface_count; i++) {
                if (e->gl_surfaces[i].framebuffer)
                    glDeleteFramebuffers(1, &e->gl_surfaces[i].framebuffer);
                e->gl_surfaces[i].framebuffer = 0;
            }
            for (int i = 0; i < e->gl_buffer_count; i++) {
                if (e->gl_buffers[i].gpu_buffer)
                    glDeleteBuffers(1, &e->gl_buffers[i].gpu_buffer);
                e->gl_buffers[i].gpu_buffer = 0;
                e->gl_buffers[i].gpu_dirty = 1;
            }
            for (int i = 0; i < e->gl_program_count; i++) {
                if (e->gl_programs[i].gpu_program)
                    glDeleteProgram(e->gl_programs[i].gpu_program);
                e->gl_programs[i].gpu_program = 0;
                e->gl_programs[i].gpu_dirty = 1;
                e->gl_programs[i].failed = 0;
            }
            for (int i = 0; i < e->gl_uniform_count; i++) {
                e->gl_uniform_handles[i].resolved = 0;
                e->gl_uniform_handles[i].location = -1;
            }
            if (e->gpu_delete_count > 0)
                glDeleteTextures(e->gpu_delete_count, e->gpu_delete_queue);
            e->gpu_delete_count = 0;
            if (e->gpu_base_texture) glDeleteTextures(1, &e->gpu_base_texture);
            if (e->gpu_swipe_texture) glDeleteTextures(1, &e->gpu_swipe_texture);
            if (e->gpu_corner_vbo) glDeleteBuffers(1, &e->gpu_corner_vbo);
            if (e->gpu_regular_vbo) glDeleteBuffers(1, &e->gpu_regular_vbo);
            if (e->gpu_instance_vbo) glDeleteBuffers(1, &e->gpu_instance_vbo);
            if (e->gpu_instance_program) glDeleteProgram(e->gpu_instance_program);
            if (e->gpu_program) glDeleteProgram(e->gpu_program);
            eglMakeCurrent(e->egl_display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
        }
        if (e->egl_surface != EGL_NO_SURFACE) eglDestroySurface(e->egl_display, e->egl_surface);
        if (e->egl_context != EGL_NO_CONTEXT) eglDestroyContext(e->egl_display, e->egl_context);
        eglTerminate(e->egl_display);
    }
    e->gpu_window = NULL;
    e->egl_display = EGL_NO_DISPLAY;
    e->egl_surface = EGL_NO_SURFACE;
    e->egl_context = EGL_NO_CONTEXT;
    e->gpu_program = 0;
    e->gpu_instance_program = 0;
    e->gpu_corner_vbo = 0;
    e->gpu_regular_vbo = 0;
    e->gpu_instance_vbo = 0;
    e->gpu_instancing = 0;
    e->gpu_base_texture = 0;
    e->gpu_swipe_texture = 0;
    e->gpu_base_w = e->gpu_base_h = 0;
    e->gpu_ready = 0;
    e->swipe_x = 0;
    e->swipe_sample_x = 0;
    e->swipe_velocity_x = 0;
    e->swipe_sample_ms = 0;
    e->swipe_has_sample = 0;
    e->swipe_anim.active = 0;
    e->swipe_dragging = 0;
    e->swipe_snapshot_valid = 0;
    e->swipe_commit_pending = 0;
    e->swipe_base_ready = 0;
    e->swipe_transition_active = 0;
    e->swipe_y = e->swipe_h = 0;
    e->swipe_cancel_repaint = 0;
    e->repaint_requested = 0;
    e->render_when_idle = 0;
    e->swipe_cleanup_on_render = 0;
    e->swipe_link_count = 0;
}

static int gpu_attach_current(LayerEngine* e, ANativeWindow* window) {
    if (!e || !window) return 0;
    if (e->gpu_ready && e->gpu_window == window) return 1;
    gpu_detach_current(e);
    e->egl_display = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    if (e->egl_display == EGL_NO_DISPLAY || !eglInitialize(e->egl_display, NULL, NULL)) goto fail;
    const EGLint config_attrs3[] = {
        EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
        EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT_KHR,
        EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
        EGL_NONE
    };
    const EGLint config_attrs2[] = {
        EGL_SURFACE_TYPE, EGL_WINDOW_BIT,
        EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
        EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 8,
        EGL_NONE
    };
    EGLConfig config = NULL;
    EGLint count = 0;
    int es_version = 3;
    if (!eglChooseConfig(e->egl_display, config_attrs3, &config, 1, &count) || count < 1) {
        count = 0; es_version = 2;
        if (!eglChooseConfig(e->egl_display, config_attrs2, &config, 1, &count) || count < 1)
            goto fail;
    }
    EGLint context_attrs[] = { EGL_CONTEXT_CLIENT_VERSION, es_version, EGL_NONE };
    e->egl_context = eglCreateContext(e->egl_display, config, EGL_NO_CONTEXT, context_attrs);
    if (e->egl_context == EGL_NO_CONTEXT) goto fail;
    e->egl_surface = eglCreateWindowSurface(e->egl_display, config, window, NULL);
    if (e->egl_surface == EGL_NO_SURFACE) goto fail;
    if (!eglMakeCurrent(e->egl_display, e->egl_surface, e->egl_surface, e->egl_context)) goto fail;
    if (!create_gpu_program(e)) goto fail;
    glGenBuffers(1, &e->gpu_regular_vbo);
    if (!e->gpu_regular_vbo) goto fail;
    if (!create_instance_program(e))
        LOGI("GPU instancing unavailable; using one quad per layer");
    glGenTextures(1, &e->gpu_base_texture);
    if (!e->gpu_base_texture) goto fail;
    e->gpu_window = window;
    e->gpu_ready = 1;
    eglSwapInterval(e->egl_display, 1);
    for (LayerTexture* texture = e->textures; texture; texture = texture->next)
        texture->gpu_dirty = 1;
    LOGI("GPU compositor ready: GLES %s, instancing=%d",
         glGetString(GL_VERSION), e->gpu_instancing);
    return 1;
fail:
    LOGE("GPU compositor unavailable (EGL 0x%x), using software", eglGetError());
    gpu_detach_current(e);
    return 0;
}

int layer_engine_gpu_ready(const LayerEngine* e) { return e && e->gpu_ready; }

static int upload_base(LayerEngine* e) {
    if (!e || !e->gpu_ready || !e->fb || !e->fb->pixels) return 0;
    glBindTexture(GL_TEXTURE_2D, e->gpu_base_texture);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, e->fb->w, e->fb->h, 0,
                 GL_RGBA, GL_UNSIGNED_BYTE, e->fb->pixels);
    e->gpu_base_w = e->fb->w; e->gpu_base_h = e->fb->h;
    return glGetError() == GL_NO_ERROR;
}

static int upload_texture(LayerTexture* texture) {
    if (!texture) return 0;
    if (!texture->pixels) return texture->gpu_texture != 0;
    if (!texture->gpu_texture) glGenTextures(1, &texture->gpu_texture);
    glBindTexture(GL_TEXTURE_2D, texture->gpu_texture);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, texture->w, texture->h, 0,
                 GL_RGBA, GL_UNSIGNED_BYTE, texture->pixels);
    texture->gpu_dirty = 0;
    return glGetError() == GL_NO_ERROR;
}

#define GPU_STREAM_QUADS 2048
#define GPU_QUAD_BYTES ((int)(16 * sizeof(GLfloat)))
#define GPU_STREAM_BYTES (GPU_STREAM_QUADS * GPU_QUAD_BYTES)

/* Program/buffer/attrib setup is per-STATE, not per-draw. Only an instanced
 * group in between can invalidate it, and that group says so. */
static void gpu_use_regular(LayerEngine* e) {
    if (e->gpu_regular_bound) return;
    glUseProgram(e->gpu_program);
    glBindBuffer(GL_ARRAY_BUFFER, e->gpu_regular_vbo);
    if (e->gpu_instancing) {
        glVertexAttribDivisor(0, 0);
        glVertexAttribDivisor(1, 0);
        glVertexAttribDivisor(2, 0);
        glDisableVertexAttribArray(2);
    }
    glEnableVertexAttribArray((GLuint)e->gpu_pos);
    glEnableVertexAttribArray((GLuint)e->gpu_uv);
    glActiveTexture(GL_TEXTURE0);
    glUniform1i(e->gpu_sampler, 0);
    e->gpu_regular_bound = 1;
}

static void draw_texture_uv(LayerEngine* e, GLuint texture, const GLfloat pos[8],
                            const GLfloat uv[8], float opacity, int blend,
                            int filter, int texture_w, int texture_h) {
    gpu_use_regular(e);
    if (blend) {
        glEnable(GL_BLEND);
        glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);
    } else glDisable(GL_BLEND);
    glBindTexture(GL_TEXTURE_2D, texture);
    glUniform1f(e->gpu_opacity, opacity);
    glUniform1f(e->gpu_filter, filter == LAYER_FILTER_BLUR ? 1.0f : 0.0f);
    glUniform2f(e->gpu_texel,
                texture_w > 0 ? 1.0f / texture_w : 0.0f,
                texture_h > 0 ? 1.0f / texture_h : 0.0f);
    GLfloat vertices[16];
    for (int i = 0; i < 4; i++) {
        vertices[i*4] = pos[i*2]; vertices[i*4+1] = pos[i*2+1];
        vertices[i*4+2] = uv[i*2]; vertices[i*4+3] = uv[i*2+1];
    }
    /* Measured, and the obvious optimisation is the wrong one: writing quads
     * into one streamed buffer with glBufferSubData took the frame from 12ms
     * to 185ms. Each write has to sync against quads the GPU is still reading.
     * A fresh glBufferData per quad lets the driver orphan the storage instead,
     * which is exactly what it wants to do. Leave it alone. */
    glBufferData(GL_ARRAY_BUFFER, sizeof(vertices), vertices, GL_STREAM_DRAW);
    glVertexAttribPointer((GLuint)e->gpu_pos, 2, GL_FLOAT, GL_FALSE,
                          4 * sizeof(GLfloat), (const void*)0);
    glVertexAttribPointer((GLuint)e->gpu_uv, 2, GL_FLOAT, GL_FALSE,
                          4 * sizeof(GLfloat), (const void*)(2 * sizeof(GLfloat)));
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
    e->gpu_draw_calls++;
}

static void draw_texture(LayerEngine* e, GLuint texture, const GLfloat pos[8],
                         float opacity, int blend) {
    static const GLfloat uv[8] = { 0,0, 0,1, 1,0, 1,1 };
    draw_texture_uv(e, texture, pos, uv, opacity, blend,
                    LAYER_FILTER_NONE, 0, 0);
}

static void full_scene_vertices(const LayerEngine* e, float offset_x, GLfloat out[8]) {
    float dx = offset_x * 2.0f / e->fb->w;
    const GLfloat p[8] = { -1,1, -1,-1, 1,1, 1,-1 };
    for (int i = 0; i < 4; i++) {
        out[i * 2] = p[i * 2] + dx;
        out[i * 2 + 1] = p[i * 2 + 1];
    }
}

static void layer_vertices(const LayerEngine* e, const Layer* l, float offset_x,
                           GLfloat out[8]) {
    int slot = (int)(l - e->layers);
    const float local[8] = { 0,0, 0,(float)l->h, (float)l->w,0,
                             (float)l->w,(float)l->h };
    for (int i = 0; i < 4; i++) {
        float x, y;
        project_layer_point(e, slot, local[i*2], local[i*2+1], &x, &y);
        x += offset_x;
        out[i*2] = x * 2.0f / e->fb->w - 1.0f;
        out[i*2+1] = 1.0f - y * 2.0f / e->fb->h;
    }
}

static int layer_is_affine(const LayerEngine* e, int slot) {
    const float* p = e->present_fields;
    if (e->layers[slot].parent_slot >= 0) return 0;
    for (int q = slot, depth = 0; q >= 0 && depth < 64;
         q = e->layers[q].parent_slot, depth++) if (e->layers[q].clip_enabled) return 0;
    return fabsf(SOA(p, LAYER_FIELD_MAT_3, slot)) < 1e-6f &&
           fabsf(SOA(p, LAYER_FIELD_MAT_7, slot)) < 1e-6f &&
           fabsf(SOA(p, LAYER_FIELD_MAT_15, slot) - 1.0f) < 1e-6f;
}

static int layer_screen_clip(const LayerEngine* e, int slot, int out[4]) {
    int have = 0;
    float left=0, top=0, right=(float)e->fb->w, bottom=(float)e->fb->h;
    for (int p=slot,depth=0;p>=0&&depth<64;p=e->layers[p].parent_slot,depth++) {
        const Layer* l=&e->layers[p]; if(!l->clip_enabled) continue;
        float xs[4],ys[4];
        project_layer_point(e,p,l->clip_x,l->clip_y,&xs[0],&ys[0]);
        project_layer_point(e,p,l->clip_x+l->clip_w,l->clip_y,&xs[1],&ys[1]);
        project_layer_point(e,p,l->clip_x,l->clip_y+l->clip_h,&xs[2],&ys[2]);
        project_layer_point(e,p,l->clip_x+l->clip_w,l->clip_y+l->clip_h,&xs[3],&ys[3]);
        float a=xs[0],b=xs[0],c=ys[0],d=ys[0];
        for(int i=1;i<4;i++){if(xs[i]<a)a=xs[i];if(xs[i]>b)b=xs[i];
                             if(ys[i]<c)c=ys[i];if(ys[i]>d)d=ys[i];}
        if(a>left)left=a;if(b<right)right=b;if(c>top)top=c;if(d<bottom)bottom=d;
        have=1;
    }
    out[0]=(int)floorf(left);out[1]=(int)floorf(top);
    out[2]=(int)ceilf(right);out[3]=(int)ceilf(bottom);
    if (!have) return 0;
    return out[2]>out[0] && out[3]>out[1] ? 1 : -1;
}

static void gpu_set_scissor(LayerEngine* e, int on, GLint x, GLint y,
                            GLint w, GLint h) {
    if (on) {
        glEnable(GL_SCISSOR_TEST);
        glScissor(x, y, w, h);
        e->gpu_scissor_on = 1;
        e->gpu_scissor_box[0] = x; e->gpu_scissor_box[1] = y;
        e->gpu_scissor_box[2] = w; e->gpu_scissor_box[3] = h;
    } else {
        glDisable(GL_SCISSOR_TEST);
        e->gpu_scissor_on = 0;
    }
}

static int gpu_prepare_draw(LayerEngine* e) {
    if (!e || !e->gpu_ready) return 0;
    if (!eglMakeCurrent(e->egl_display, e->egl_surface, e->egl_surface, e->egl_context))
        return 0;
    glViewport(0, 0, e->fb->w, e->fb->h);
    e->gpu_regular_bound = 0;
    gpu_use_regular(e);
    e->gpu_draw_calls = 0;
    e->gpu_instance_batches = 0;
    e->gpu_instances = 0;
    return 1;
}

static int draw_instanced_group(LayerEngine* e, int first, int end,
                                float offset_x) {
    if (!e->gpu_instancing || first >= end) return 0;
    Layer* source = &e->layers[e->order[first]];
    LayerTexture* texture = source->content;
    if (!texture) return 0;
    if ((texture->gpu_dirty || !texture->gpu_texture) &&
        !upload_texture(texture)) return 0;
    int count = 0;
    for (int oi = first; oi < end; oi++) {
        Layer* l = &e->layers[e->order[oi]];
        int slot = e->order[oi];
        float opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY, slot);
        if (opacity <= .001f) continue;
        if (!layer_is_affine(e, slot)) return 0;
        float x0,y0,xx,yx,xy,yy;
        project_layer_point(e, slot, 0, 0, &x0, &y0);
        project_layer_point(e, slot, l->w, 0, &xx, &yx);
        project_layer_point(e, slot, 0, l->h, &xy, &yy);
        GLfloat* d = e->instance_data + (size_t)count * INSTANCE_FLOATS;
        d[2] = (xx-x0)*.5f; d[3] = (yx-y0)*.5f;
        d[4] = (xy-x0)*.5f; d[5] = (yy-y0)*.5f;
        d[0] = x0+d[2]+d[4]; d[1] = y0+d[3]+d[5];
        d[6] = opacity;
        d[7] = 0;
        count++;
    }
    if (count < 2) return 0;

    glUseProgram(e->gpu_instance_program);
    e->gpu_regular_bound = 0;
    glActiveTexture(GL_TEXTURE0);
    glBindTexture(GL_TEXTURE_2D, texture->gpu_texture);
    glUniform1i(e->gpu_instance_sampler, 0);
    glUniform1f(e->gpu_instance_filter,
                source->filter == LAYER_FILTER_BLUR ? 1.0f : 0.0f);
    glUniform2f(e->gpu_instance_texel, 1.0f / texture->w, 1.0f / texture->h);
    glUniform2f(e->gpu_instance_viewport, (float)e->fb->w, (float)e->fb->h);
    glUniform1f(e->gpu_instance_offset_x, offset_x);
    glEnable(GL_BLEND);
    glBlendFunc(GL_SRC_ALPHA, GL_ONE_MINUS_SRC_ALPHA);

    glBindBuffer(GL_ARRAY_BUFFER, e->gpu_corner_vbo);
    glEnableVertexAttribArray(0);
    glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 0, (const void*)0);
    glVertexAttribDivisor(0, 0);
    glBindBuffer(GL_ARRAY_BUFFER, e->gpu_instance_vbo);
    glBufferData(GL_ARRAY_BUFFER, (GLsizeiptr)((size_t)count * INSTANCE_FLOATS *
                 sizeof(GLfloat)), e->instance_data, GL_STREAM_DRAW);
    glEnableVertexAttribArray(1);
    glEnableVertexAttribArray(2);
    glVertexAttribPointer(1, 4, GL_FLOAT, GL_FALSE,
                          INSTANCE_FLOATS * sizeof(GLfloat), (const void*)0);
    glVertexAttribPointer(2, 4, GL_FLOAT, GL_FALSE,
                          INSTANCE_FLOATS * sizeof(GLfloat),
                          (const void*)(4 * sizeof(GLfloat)));
    glVertexAttribDivisor(1, 1);
    glVertexAttribDivisor(2, 1);
    glDrawArraysInstanced(GL_TRIANGLE_STRIP, 0, 4, count);
    e->gpu_draw_calls++;
    e->gpu_instance_batches++;
    e->gpu_instances += count;
    return 1;
}

static int gl_query_scissor_enabled(void);

static void gpu_draw_scene(LayerEngine* e, float offset_x, int include_layers,
                           int clear) {
    if (clear) {
        glClearColor(1, 1, 1, 1);
        glClear(GL_COLOR_BUFFER_BIT);
    }
    GLfloat base_pos[8];
    full_scene_vertices(e, offset_x, base_pos);
    draw_texture(e, e->gpu_base_texture, base_pos, 1.0f, 0);
    if (include_layers) {
        int n = layer_order(e);
        for (int oi = 0; oi < n;) {
            Layer* first = &e->layers[e->order[oi]];
            int end = oi + 1;
            while (end < n) {
                Layer* candidate = &e->layers[e->order[end]];
                if (candidate->content != first->content ||
                    candidate->filter != first->filter) break;
                end++;
            }
            if (end - oi > 1 && draw_instanced_group(e, oi, end, offset_x)) {
                oi = end;
                continue;
            }
            for (; oi < end; oi++) {
                Layer* l = &e->layers[e->order[oi]];
                int slot = e->order[oi];
                float opacity = SOA(e->present_fields, LAYER_FIELD_OPACITY,
                                    slot);
                if (opacity <= .001f) continue;
                LayerTexture* texture = l->content;
                if (!texture) continue;
                if ((texture->gpu_dirty || !texture->gpu_texture) &&
                    !upload_texture(texture)) continue;
                GLfloat pos[8];
                layer_vertices(e, l, offset_x, pos);
                static const GLfloat layer_uv[8] = { 0,0, 0,1, 1,0, 1,1 };
                static const GLfloat fbo_uv[8] = { 0,1, 0,0, 1,1, 1,0 };
                int prior_scissor;
                GLint prior_box[4] = {0,0,e->fb->w,e->fb->h};
                if (gl_query_scissor_enabled()) {
                    prior_scissor = glIsEnabled(GL_SCISSOR_TEST);
                    if (prior_scissor) glGetIntegerv(GL_SCISSOR_BOX, prior_box);
                } else
                prior_scissor = e->gpu_scissor_on;
                if (prior_scissor && !gl_query_scissor_enabled()) {
                    prior_box[0]=e->gpu_scissor_box[0]; prior_box[1]=e->gpu_scissor_box[1];
                    prior_box[2]=e->gpu_scissor_box[2]; prior_box[3]=e->gpu_scissor_box[3];
                }
                int clip[4];
                int clip_state = layer_screen_clip(e, slot, clip);
                if (clip_state < 0) continue;
                if (clip_state > 0) {
                    int sx=clip[0], sy=e->fb->h-clip[3], sw=clip[2]-clip[0], sh=clip[3]-clip[1];
                    if(prior_scissor){int px=prior_box[0],py=prior_box[1],pr=px+prior_box[2],pt=py+prior_box[3];
                        if(sx<px){sw-=px-sx;sx=px;}if(sy<py){sh-=py-sy;sy=py;}
                        if(sx+sw>pr)sw=pr-sx;if(sy+sh>pt)sh=pt-sy;}
                    gpu_set_scissor(e, 1, sx, sy, sw>0?sw:0, sh>0?sh:0);
                }
                draw_texture_uv(e, texture->gpu_texture, pos,
                                texture->gl_surface_handle ? fbo_uv : layer_uv,
                                opacity, 1, l->filter, l->w, l->h);
                /* Only restore when this layer actually changed the state. */
                if (clip_state > 0) {
                    if (prior_scissor)
                        gpu_set_scissor(e, 1, prior_box[0], prior_box[1],
                                        prior_box[2], prior_box[3]);
                    else gpu_set_scissor(e, 0, 0, 0, 0, 0);
                }
            }
        }
    }
}

static void gpu_finish_draw(LayerEngine* e) {
    if (e->gpu_instancing) {
        glVertexAttribDivisor(0, 0);
        glVertexAttribDivisor(1, 0);
        glVertexAttribDivisor(2, 0);
        glDisableVertexAttribArray(2);
    }
    glDisableVertexAttribArray((GLuint)e->gpu_pos);
    glDisableVertexAttribArray((GLuint)e->gpu_uv);
    glBindBuffer(GL_ARRAY_BUFFER, 0);
}

static int gpu_capture_swipe_snapshot(LayerEngine* e) {
    if (!gpu_prepare_draw(e) || !e->gpu_base_texture) return 0;
    gpu_draw_scene(e, 0, 1, 1);
    if (!e->gpu_swipe_texture) glGenTextures(1, &e->gpu_swipe_texture);
    glBindTexture(GL_TEXTURE_2D, e->gpu_swipe_texture);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    /* Drain stale errors without risking an unbounded loop on a lost context. */
    for (int i = 0; i < 8 && glGetError() != GL_NO_ERROR; i++) {}
    glCopyTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, 0, 0, e->fb->w, e->fb->h, 0);
    gpu_finish_draw(e);
    e->swipe_snapshot_valid = glGetError() == GL_NO_ERROR;
    return e->swipe_snapshot_valid;
}

static int64_t probe_us(void);
static int frame_probe_enabled(void);

/* A/B switch for the fix below: `setprop debug.vibe.glquery 1` restores the
 * old per-layer glIsEnabled/glGetIntegerv, so the two paths can be measured on
 * the same scene instead of across builds. */
static int gl_query_scissor_enabled(void) {
    static int cached = -1;
    if (cached < 0) {
        char value[PROP_VALUE_MAX] = {0};
        cached = __system_property_get("debug.vibe.glquery", value) > 0 &&
                 value[0] && value[0] != '0';
    }
    return cached;
}

static int gpu_draw(LayerEngine* e, int include_layers) {
    int probe0 = frame_probe_enabled();
    int64_t t_p0 = probe0 ? probe_us() : 0;
    if (!gpu_prepare_draw(e)) return 0;
    /* A texture reaches the GPU the first time a layer draws it, which puts the
     * whole upload cost on the frame a page arrives. A widget that painted
     * ahead of time can ask for the upload to happen on an idle frame instead;
     * this is where that request is paid. */
    if (e->pending_uploads) {
        for (LayerTexture* t = e->textures; t; t = t->next) {
            if (!t->want_upload) continue;
            t->want_upload = 0;
            if (t->pixels && (t->gpu_dirty || !t->gpu_texture)) upload_texture(t);
        }
        e->pending_uploads = 0;
    }
    if (probe0) e->probe_prepare_us = probe_us() - t_p0;
    int swipe_visible = e->swipe_dragging || e->swipe_anim.active ||
                        e->swipe_commit_pending || e->swipe_transition_active;
    if (swipe_visible) {
        /* Chrome is always drawn from the live scene at rest. Only the page
         * viewport below the header and above the pager is replaced by the
         * interactive pair. GL scissor uses a bottom-left origin. */
        gpu_draw_scene(e, 0, include_layers, 1);
        int sy = e->fb->h - (e->swipe_y + e->swipe_h);
        if (sy < 0) sy = 0;
        int sh = e->swipe_h;
        if (e->swipe_y < 0) sh += e->swipe_y;
        if (sy + sh > e->fb->h) sh = e->fb->h - sy;
        if (sh < 0) sh = 0;
        gpu_set_scissor(e, 1, 0, sy, e->fb->w, sh);
        glClearColor(1, 1, 1, 1);
        glClear(GL_COLOR_BUFFER_BIT);
    }
    if (e->swipe_transition_active && e->swipe_snapshot_valid) {
        GLfloat old_pos[8];
        full_scene_vertices(e, e->swipe_x, old_pos);
        /* glCopyTexImage2D stores framebuffer row zero at texture v=0, while
         * CPU-uploaded textures store the visual top there. Flip only the
         * copied outgoing scene when drawing it back. */
        static const GLfloat copied_uv[8] = { 0,1, 0,0, 1,1, 1,0 };
        draw_texture_uv(e, e->gpu_swipe_texture, old_pos, copied_uv, 1.0f, 0,
                        LAYER_FILTER_NONE, 0, 0);
        float incoming_x = e->swipe_x + e->swipe_direction * e->fb->w;
        gpu_draw_scene(e, incoming_x, include_layers, 0);
    } else if (swipe_visible) {
        gpu_draw_scene(e, e->swipe_x, include_layers, 0);
    } else {
        gpu_draw_scene(e, e->swipe_x, include_layers, 1);
    }
    if (swipe_visible) gpu_set_scissor(e, 0, 0, 0, 0, 0);
    int probe = frame_probe_enabled();
    int64_t t_gl = probe ? probe_us() : 0;
    gpu_finish_draw(e);
    /* Swap blocks on the display's back pressure — most of a frame interval at
     * cadence. The JS/UI thread takes this same mutex for every card(), slot(),
     * present() and commit(), so holding it here makes ordinary widget calls
     * wait on vsync and turns a busy JS render into visible jank. Nothing the
     * swap touches is shared: the EGL context belongs to this thread, and
     * detach joins it rather than tearing EGL down underneath. */
    layer_engine_app_unlock(e);
    int64_t t_swap0 = probe ? probe_us() : 0;
    EGLBoolean swapped = eglSwapBuffers(e->egl_display, e->egl_surface);
    if (swapped) e->present_frames++;
    if (probe) {
        int64_t t_swap1 = probe_us();
        e->probe_gl_us = t_gl ? t_swap0 - t_gl : 0;
        e->probe_swap_us = t_swap1 - t_swap0;
    }
    layer_engine_app_lock(e);
    if (!swapped) return 0;
    e->fb->dirty = 0;
    return 1;
}

static int render_debug_interval_ms(void) {
    char value[PROP_VALUE_MAX] = {0};
    if (__system_property_get("debug.vibe.layer_fps", value) <= 0) return 0;
    long fps = strtol(value, NULL, 10);
    if (fps <= 0) return 0;
    if (fps > 240) fps = 240;
    return (int)(1000 / fps);
}

/* Frame-cost probe. Enabled with `setprop debug.vibe.frameprobe 1`; logs a
 * breakdown for any worker frame over the threshold, so a slow frame can be
 * attributed to lock wait, patch drain, layer advance or the draw itself
 * instead of guessed at from FPS. */
static int64_t probe_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

static int frame_probe_enabled(void) {
    static int cached = -1;
    if (cached < 0) {
        char value[PROP_VALUE_MAX] = {0};
        cached = __system_property_get("debug.vibe.frameprobe", value) > 0 &&
                 value[0] && value[0] != '0';
    }
    return cached;
}

static void render_frame(long frame_time_nanos, void* data) {
    LayerEngine* e = (LayerEngine*)data;
    int probe = frame_probe_enabled();
    int64_t t_enter = probe ? probe_us() : 0;
    layer_engine_app_lock(e);
    int64_t t_locked = probe ? probe_us() : 0;
    int64_t t_patches = t_locked, t_advance = t_locked;
    if (!e->render_thread_running) {
        layer_engine_app_unlock(e);
        return;
    }
    int64_t now_ms = frame_time_nanos / 1000000;
    sample_rates(e, now_ms);
    int interval = render_debug_interval_ms();
    int skip = interval > 0 && e->fps_last_frame_ms > 0 &&
               now_ms - e->fps_last_frame_ms < interval;
    /* INK: frames C makes on its own wait out the panel's refresh. A JS render
     * (new base, full damage) is never held back. */
    int ink = layer_ink(e);
    int hold = ink && !e->damage_full && !e->gpu_base_pending &&
               e->ink_min_frame_ms > 0 &&
               now_ms - e->ink_last_present_ms < e->ink_min_frame_ms;

    if (e->gpu_capture_swipe_pending) {
        gpu_capture_swipe_snapshot(e);
        e->gpu_capture_swipe_pending = 0;
        e->gpu_capture_done = e->gpu_capture_serial;
        pthread_cond_broadcast(&e->render_cond);
    }
    if (e->gpu_ready && e->gpu_delete_count > 0) {
        glDeleteTextures(e->gpu_delete_count, e->gpu_delete_queue);
        e->gpu_delete_count = 0;
    }
    if (!skip && e->gpu_ready && e->gl_dirty) {
        if (drain_app_gl_commands(e)) e->dirty = e->gl_frame_ran = 1;
    } else if (!skip && !ink && e->gpu_ready && e->gl_repeat_enabled) {
        /* Nothing new from the app: draw the same scene again at the next
         * instant of engine time. This is the frame the app never asked for.
         * Not under INK: a free-running scene is a panel that never settles. */
        if (replay_app_gl_commands(e, now_ms)) e->dirty = e->gl_frame_ran = 1;
    }
    if (!skip && e->gpu_base_pending) {
        if (!upload_base(e)) {
            e->gpu_ready = 0;
            e->render_thread_running = 0;
        }
        e->gpu_base_pending = 0;
    }
    if (!skip && e->gpu_ready && e->gpu_present_base_pending) {
        e->gpu_present_base_pending = 0;
        int box[4];
        layer_damage_full(e);
        take_damage(e, box);
        e->damage_stale = 1;
        e->ink_last_present_ms = now_ms;
        gpu_draw(e, 0);
    } else if (!skip && !hold && e->gpu_ready && e->gpu_base_texture &&
               (e->dirty || any_active(e))) {
        /* No pending app change means this frame exists purely to advance
         * animation in C -- the case the engine is for. */
        if (!e->dirty) e->animate_frames++;
        e->dirty |= sample_fps(e, now_ms);
        drain_field_patches(e, now_ms);
        advance_field_anims(e, now_ms);
        if (probe) t_patches = probe_us();
        /* Copying legacy state into the SoA arrays costs ~8 scattered writes
         * per layer, at a 64KB stride. Doing that for every layer every frame
         * was 3.5ms of an 11ms budget in a 16K scene, nearly all of it for
         * layers that had not moved. Sync only what the tick changed or what
         * JS just redeclared. */
        for (int i = 0; i < e->count; i++) {
            int slot = e->active_slots[i];
            Layer* l = &e->layers[slot];
            if (advance_layer(l, now_ms) || l->legacy_dirty) {
                sync_legacy_fields(e, slot);
                l->legacy_dirty = 0;
            }
        }
        /* Only once the incoming page's base is on the GPU: a frame that runs
         * between the reveal and that JS render would otherwise show the
         * outgoing page in the neighbor's place. */
        if (e->swipe_commit_pending && e->swipe_base_ready) {
            e->swipe_commit_pending = 0;
            e->swipe_base_ready = 0;
            e->swipe_transition_active = 1;
        }
        advance_swipe(e, now_ms);
        e->dirty = 0;
        /* Only INK needs to know what changed: it skips frames that changed
         * nothing, and step 3 hands the rect to the panel. A VSYNC frame just
         * leaves the next collection to start from scratch. */
        int draw = 1;
        if (ink) {
            int box[4];
            collect_damage(e);
            draw = take_damage(e, box);
            if (draw) e->ink_last_present_ms = now_ms;
        } else {
            e->damage_stale = 1;
        }
        if (probe) t_advance = probe_us();
        if (draw && !gpu_draw(e, 1)) {
            e->gpu_ready = 0;
            e->render_thread_running = 0;
        }
        if (probe) {
            int64_t t_end = probe_us();
            if (t_end - t_enter > 12000)
                LOGI("frameprobe total=%lldus lock=%lldus patch=%lldus adv=%lldus draw=%lldus (prep=%lldus swap=%lldus) layers=%d swipe=%d",
                     (long long)(t_end - t_enter), (long long)(t_locked - t_enter),
                     (long long)(t_patches - t_locked), (long long)(t_advance - t_patches),
                     (long long)(t_end - t_advance), (long long)e->probe_prepare_us,
                     (long long)e->probe_swap_us, e->count,
                     e->swipe_dragging || e->swipe_transition_active);
        }
    }
    int running = e->render_thread_running;
    AChoreographer* choreographer = e->choreographer;
    layer_engine_app_unlock(e);
    if (running && choreographer)
        AChoreographer_postFrameCallback(choreographer, render_frame, e);
}

static void* render_thread_main(void* data) {
    LayerEngine* e = (LayerEngine*)data;
    ALooper* looper = ALooper_prepare(ALOOPER_PREPARE_ALLOW_NON_CALLBACKS);
    AChoreographer* choreographer = AChoreographer_getInstance();
    layer_engine_app_lock(e);
    e->render_looper = looper;
    e->choreographer = choreographer;
    e->render_init_ok = choreographer && gpu_attach_current(e, e->requested_window);
    e->render_init_done = 1;
    pthread_cond_broadcast(&e->render_cond);
    int running = e->render_thread_running && e->render_init_ok;
    layer_engine_app_unlock(e);
    if (running) AChoreographer_postFrameCallback(choreographer, render_frame, e);
    while (running) {
        ALooper_pollOnce(-1, NULL, NULL, NULL);
        layer_engine_app_lock(e);
        running = e->render_thread_running;
        layer_engine_app_unlock(e);
    }
    layer_engine_app_lock(e);
    gpu_detach_current(e);
    e->render_looper = NULL;
    e->choreographer = NULL;
    layer_engine_app_unlock(e);
    return NULL;
}

int layer_engine_gpu_attach(LayerEngine* e, ANativeWindow* window) {
    if (!e || !window) return 0;
    layer_engine_app_lock(e);
    if (e->render_thread_started) {
        int ready = e->gpu_ready && e->gpu_window == window;
        layer_engine_app_unlock(e);
        if (ready) return 1;
        layer_engine_gpu_detach(e);
        return layer_engine_gpu_attach(e, window);
    }
    ANativeWindow_acquire(window);
    e->requested_window = window;
    e->render_thread_running = 1;
    e->render_init_done = e->render_init_ok = 0;
    if (pthread_create(&e->render_thread, NULL, render_thread_main, e) != 0) {
        e->render_thread_running = 0;
        e->requested_window = NULL;
        ANativeWindow_release(window);
        layer_engine_app_unlock(e);
        return 0;
    }
    e->render_thread_started = 1;
    while (!e->render_init_done) pthread_cond_wait(&e->render_cond, &e->mutex);
    int ok = e->render_init_ok;
    layer_engine_app_unlock(e);
    if (!ok) layer_engine_gpu_detach(e);
    return ok;
}

void layer_engine_gpu_detach(LayerEngine* e) {
    if (!e) return;
    layer_engine_app_lock(e);
    if (!e->render_thread_started) {
        gpu_detach_current(e);
        layer_engine_app_unlock(e);
        return;
    }
    e->render_thread_running = 0;
    ALooper* looper = e->render_looper;
    layer_engine_app_unlock(e);
    if (looper) ALooper_wake(looper);
    pthread_join(e->render_thread, NULL);
    layer_engine_app_lock(e);
    e->render_thread_started = 0;
    ANativeWindow* window = e->requested_window;
    e->requested_window = NULL;
    layer_engine_app_unlock(e);
    if (window) ANativeWindow_release(window);
}

/* Pause / TERM_WINDOW: ask the render thread to stop, never wait for it. A
 * thread drawing into a window that has just been hidden can block on a
 * buffer while holding e->mutex, and only the surface's destruction (after
 * TERM_WINDOW returns) frees it. So: try the lock; if it is busy the thread is
 * mid-frame, sees the flag when the frame ends and posts no further frame.
 * The next attach, or layer_engine_gpu_detach at shutdown, reaps the thread. */
void layer_engine_gpu_stop(LayerEngine* e) {
    if (!e) return;
    if (pthread_mutex_trylock(&e->mutex) != 0) {
        __atomic_store_n(&e->render_thread_running, 0, __ATOMIC_SEQ_CST);
        return;
    }
    ALooper* looper = e->render_thread_started ? e->render_looper : NULL;
    if (e->render_thread_started) e->render_thread_running = 0;
    pthread_mutex_unlock(&e->mutex);
    if (looper) ALooper_wake(looper);
}

int request_gpu_swipe_capture(LayerEngine* e) {
    if (!e) return 0;
    if (!e->gpu_ready || !e->render_thread_started) {
        return 0;
    }
    uint32_t serial = ++e->gpu_capture_serial;
    e->gpu_capture_swipe_pending = 1;
    while (e->render_thread_running && e->gpu_capture_done != serial)
        pthread_cond_wait(&e->render_cond, &e->mutex);
    int ok = e->gpu_capture_done == serial && e->swipe_snapshot_valid;
    return ok;
}

int layer_engine_gpu_capture_and_present(LayerEngine* e, int64_t now_ms) {
    (void)now_ms;
    if (!e) return 0;
    layer_engine_app_lock(e);
    if (!e->gpu_ready) { layer_engine_app_unlock(e); return 0; }
    /* A context can still be lost at any swap. Retain the immediate base only
     * on JS renders so software fallback can take over without a blank frame. */
    if (ensure_base(e)) {
        memcpy(e->base, e->fb->pixels, (size_t)e->fb->w * e->fb->h * sizeof(uint32_t));
        e->base_valid = 1;
    }
    e->gpu_base_pending = 1;
    if (e->swipe_commit_pending) e->swipe_base_ready = 1;
    e->dirty = 1;
    layer_damage_full(e);
    e->update_events++;
    layer_engine_app_unlock(e);
    return 1;
}

int layer_engine_gpu_animate_and_present(LayerEngine* e, int64_t now_ms) {
    (void)now_ms;
    return e && e->gpu_ready;
}

int layer_engine_gpu_present_base(LayerEngine* e) {
    if (!e) return 0;
    layer_engine_app_lock(e);
    int ok = e->gpu_ready;
    if (ok) {
        e->gpu_base_pending = 1;
        e->gpu_present_base_pending = 1;
    }
    layer_engine_app_unlock(e);
    return ok;
}
