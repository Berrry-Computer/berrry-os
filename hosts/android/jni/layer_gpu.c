/* GLES compositor. A worker thread owns the EGL context and draws the scene
 * at each Choreographer vsync; JS never touches GL. Android only. */
#include "layer_internal.h"
#include "gles/layer_app_gl.h"

#include <android/choreographer.h>
#include <android/looper.h>
#include <android/native_window.h>
#include <sys/system_properties.h>
#include <EGL/egl.h>
#include <GLES3/gl3.h>
#include <android/log.h>
#include <errno.h>
#include <stdarg.h>

/* host_android.c: end the JS thread's idle sleep (host_android.h). */
void android_wake_js(void);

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

/* layer_gl_compile_shader and the app GL executor (env.layers.gl) live in
 * engine/layers/gles/layer_app_gl.c, shared with the iOS GL thread. */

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
    GLuint vs = layer_gl_compile_shader(GL_VERTEX_SHADER, vertex_source);
    GLuint fs = layer_gl_compile_shader(GL_FRAGMENT_SHADER, fragment_source);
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
    GLuint vs = layer_gl_compile_shader(GL_VERTEX_SHADER, vertex_source);
    GLuint fs = layer_gl_compile_shader(GL_FRAGMENT_SHADER, fragment_source);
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
                texture->rows_partial = 0;
                texture->gpu_w = texture->gpu_h = 0;
            }
            layer_app_gl_release(e);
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
    e->gpu_swipe_w = e->gpu_swipe_h = 0;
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
    for (LayerTexture* texture = e->textures; texture; texture = texture->next) {
        texture->gpu_dirty = 1;
        texture->rows_partial = 0;
        texture->gpu_w = texture->gpu_h = 0;
    }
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
    /* The copy taken at present (gpu_stage_base): JS may be drawing the next
     * frame into fb->pixels right now (a render does not hold the lock
     * throughout). Without one, fb is all there is. */
    int w = e->fb->w, h = e->fb->h;
    int have_base = e->base && e->base_w == w && e->base_h == h;
    const uint32_t* src = have_base ? e->base : e->fb->pixels;
    int y0 = e->gpu_base_dirty_y0, y1 = e->gpu_base_dirty_y1;
    e->gpu_base_dirty_y0 = h;
    e->gpu_base_dirty_y1 = 0;
    if (have_base && e->gpu_base_w == w && e->gpu_base_h == h) {
        /* Only the rows that changed, into the storage the texture has: a
         * whole 1080x1920 glTexImage2D was 5-13 ms of the render thread on
         * the Nexus 5X for every JS render, even one that moved a clock. */
        if (y0 < 0) y0 = 0;
        if (y1 > h) y1 = h;
        if (y1 > y0)
            glTexSubImage2D(GL_TEXTURE_2D, 0, 0, y0, w, y1 - y0, GL_RGBA,
                            GL_UNSIGNED_BYTE, src + (size_t)y0 * w);
        return glGetError() == GL_NO_ERROR;
    }
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, w, h, 0,
                 GL_RGBA, GL_UNSIGNED_BYTE, src);
    e->gpu_base_w = have_base ? w : 0;   /* from fb: next time, all of it again */
    e->gpu_base_h = have_base ? h : 0;
    return glGetError() == GL_NO_ERROR;
}

static int64_t probe_us(void);
static int frame_probe_enabled(void);

static int upload_texture_now(LayerTexture* texture);
static int64_t upload_px(const LayerTexture* t);
/* Every layer texture upload goes through here: the probe counts them, so a
 * slow frame says whether pixels moved to the GPU on it. */
static int upload_texture_e(LayerEngine* e, LayerTexture* texture) {
    if (!e || !frame_probe_enabled() || !texture || !texture->pixels)
        return upload_texture_now(texture);
    int64_t t0 = probe_us();
    int64_t px = upload_px(texture);
    int ok = upload_texture_now(texture);
    e->probe_upload_us += probe_us() - t0;
    e->probe_uploads++;
    e->probe_upload_px += px;
    return ok;
}

/* Upload budget (VSYNC only). One full page of layer textures is ~2 MPx and
 * 13 ms of glTexImage2D on a Nexus 5X: paid in the frame a page arrives, it
 * drops two. Uploads that nothing on screen needs yet (the incoming page
 * while the outgoing snapshot still covers it, a layer wholly off screen) are
 * spread at UPLOAD_BUDGET_PX a frame; what is visible always uploads, so the
 * screen never shows a hole. `setprop debug.vibe.upload_kpx N` (0 = off). */
#define UPLOAD_BUDGET_PX_DEFAULT (640 * 1024)
static int upload_budget_px(void) {
    static int cached = -1;
    if (cached < 0) {
        char value[PROP_VALUE_MAX] = {0};
        cached = UPLOAD_BUDGET_PX_DEFAULT;
        if (__system_property_get("debug.vibe.upload_kpx", value) > 0 && value[0])
            cached = (int)strtol(value, NULL, 10) * 1024;
    }
    return cached;
}
static int64_t g_upload_spent_px;   /* this frame (render thread only) */
static int g_upload_deferred;       /* an upload waits for a later frame */

/* Pixels the next upload of t sends. */
static int64_t upload_px(const LayerTexture* t) {
    if (t->gpu_texture && t->rows_partial && t->gpu_w == t->w && t->gpu_h == t->h)
        return (int64_t)t->w * (t->up_y1 - t->up_y0);
    return (int64_t)t->w * t->h;
}
static int upload_counted(LayerEngine* e, LayerTexture* t) {
    g_upload_spent_px += upload_px(t);
    return upload_texture_e(e, t);
}
/* May this not-yet-needed upload run in this frame? */
static int upload_fits(const LayerTexture* t) {
    int budget = upload_budget_px();
    if (budget <= 0) return 1;
    if (g_upload_spent_px > 0 &&
        g_upload_spent_px + upload_px(t) > budget) {
        g_upload_deferred = 1;
        return 0;
    }
    return 1;
}

static int upload_texture_now(LayerTexture* texture) {
    if (!texture) return 0;
    if (!texture->pixels) return texture->gpu_texture != 0;
    if (!texture->gpu_texture) {
        glGenTextures(1, &texture->gpu_texture);
        texture->gpu_w = texture->gpu_h = 0;
    }
    glBindTexture(GL_TEXTURE_2D, texture->gpu_texture);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    /* Same size as the GPU copy: overwrite in place (no reallocation, and
     * only the changed rows when the repaint said which). */
    if (texture->gpu_w == texture->w && texture->gpu_h == texture->h) {
        int y0 = 0, y1 = texture->h;
        if (texture->rows_partial && texture->up_y0 >= 0 && texture->up_y1 <= texture->h &&
            texture->up_y0 < texture->up_y1) {
            y0 = texture->up_y0; y1 = texture->up_y1;
        }
        glTexSubImage2D(GL_TEXTURE_2D, 0, 0, y0, texture->w, y1 - y0,
                        GL_RGBA, GL_UNSIGNED_BYTE, texture->pixels + (size_t)y0 * texture->w);
    } else {
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, texture->w, texture->h, 0,
                     GL_RGBA, GL_UNSIGNED_BYTE, texture->pixels);
        texture->gpu_w = texture->w; texture->gpu_h = texture->h;
    }
    texture->gpu_dirty = 0;
    texture->rows_partial = 0;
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
        !upload_counted(e, texture)) return 0;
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

/* Where nothing is drawn: the screen background (paper on an LCD), not a
 * raw white. layer_engine_set_background, from THEME.bg. */
static void gpu_clear_background(LayerEngine* e) {
    uint32_t c = e->background_abgr ? e->background_abgr : 0xffffffffu;
    glClearColor((c & 0xff) / 255.0f, ((c >> 8) & 0xff) / 255.0f,
                 ((c >> 16) & 0xff) / 255.0f, 1.0f);
    glClear(GL_COLOR_BUFFER_BIT);
}

static void gpu_draw_scene(LayerEngine* e, float offset_x, int include_layers,
                           int clear) {
    if (clear) gpu_clear_background(e);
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
                GLfloat pos[8];
                layer_vertices(e, l, offset_x, pos);
                if (texture->gpu_dirty || !texture->gpu_texture) {
                    /* Wholly off screen (the incoming page before it slides
                     * in): draws nothing, so its upload can wait its turn. */
                    float minx = pos[0], maxx = pos[0], miny = pos[1], maxy = pos[1];
                    for (int k = 1; k < 4; k++) {
                        minx = fminf(minx, pos[k*2]); maxx = fmaxf(maxx, pos[k*2]);
                        miny = fminf(miny, pos[k*2+1]); maxy = fmaxf(maxy, pos[k*2+1]);
                    }
                    int off = minx >= 1.0f || maxx <= -1.0f || miny >= 1.0f || maxy <= -1.0f;
                    if (off && !layer_ink(e) && !upload_fits(texture)) continue;
                    if (!upload_counted(e, texture)) continue;
                }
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
    /* Into the storage it already has: a fresh glCopyTexImage2D allocated
     * 8 MB on the frame a swipe starts. */
    if (e->gpu_swipe_w == e->fb->w && e->gpu_swipe_h == e->fb->h) {
        glCopyTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, 0, 0, e->fb->w, e->fb->h);
    } else {
        glCopyTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, 0, 0, e->fb->w, e->fb->h, 0);
        e->gpu_swipe_w = e->fb->w; e->gpu_swipe_h = e->fb->h;
    }
    gpu_finish_draw(e);
    e->swipe_snapshot_valid = glGetError() == GL_NO_ERROR;
    if (!e->swipe_snapshot_valid) e->gpu_swipe_w = e->gpu_swipe_h = 0;
    return e->swipe_snapshot_valid;
}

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
    e->probe_upload_us = 0; e->probe_uploads = 0; e->probe_upload_px = 0;
    g_upload_spent_px = 0;
    g_upload_deferred = 0;
    if (!gpu_prepare_draw(e)) return 0;
    /* A texture reaches the GPU the first time a layer draws it, which puts the
     * whole upload cost on the frame a page arrives. A widget that painted
     * ahead of time can ask for the upload to happen on an idle frame instead;
     * this is where that request is paid. */
    if (e->pending_uploads) {
        for (LayerTexture* t = e->textures; t; t = t->next) {
            if (!t->want_upload) continue;
            t->want_upload = 0;
            if (t->pixels && (t->gpu_dirty || !t->gpu_texture)) upload_texture_e(e, t);
        }
        e->pending_uploads = 0;
    }
    if (probe0) e->probe_prepare_us = probe_us() - t_p0;
    /* A nav push/pop between its reveal and the incoming page's first
     * presented frame: JS is still declaring that page, so the live scene is
     * half old, half new. Hold the outgoing snapshot (what was on screen) and
     * move the new page's textures to the GPU under the budget meanwhile, so
     * the slide's first frames do not pay for them. */
    if (include_layers && e->swipe_commit_pending && !e->swipe_dragging &&
        !e->swipe_transition_active && e->swipe_snapshot_valid && e->gpu_swipe_texture &&
        fabsf(e->swipe_x) < 0.5f && !layer_ink(e)) {
        gpu_clear_background(e);
        GLfloat snap_pos[8];
        full_scene_vertices(e, 0, snap_pos);
        static const GLfloat snap_uv[8] = { 0,1, 0,0, 1,1, 1,0 };
        draw_texture_uv(e, e->gpu_swipe_texture, snap_pos, snap_uv, 1.0f, 0,
                        LAYER_FILTER_NONE, 0, 0);
        int n = layer_order(e);
        for (int oi = 0; oi < n; oi++) {
            LayerTexture* t = e->layers[e->order[oi]].content;
            if (!t || !t->pixels || !(t->gpu_dirty || !t->gpu_texture)) continue;
            if (!upload_fits(t)) break;
            upload_counted(e, t);
        }
        goto finish;
    }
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
        gpu_clear_background(e);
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
    } else if (swipe_visible && include_layers && e->swipe_dragging && e->swipe_commit_pending &&
               e->swipe_snapshot_valid && e->gpu_swipe_texture && !layer_ink(e)) {
        /* A page drag between its reveal and the incoming page's first
         * presented frame: JS is re-declaring the band's cards for the
         * neighbour, so the live scene is half old, half new (a home-screen
         * tile vanished for one frame as the drag began, 5X 2026-12-11). Slide
         * the snapshot the reveal took, which is what was on screen, and move
         * the new page's textures to the GPU under the budget meanwhile. */
        GLfloat old_pos[8];
        full_scene_vertices(e, e->swipe_x, old_pos);
        static const GLfloat snap_uv[8] = { 0,1, 0,0, 1,1, 1,0 };
        draw_texture_uv(e, e->gpu_swipe_texture, old_pos, snap_uv, 1.0f, 0,
                        LAYER_FILTER_NONE, 0, 0);
        int n = layer_order(e);
        for (int oi = 0; oi < n; oi++) {
            LayerTexture* t = e->layers[e->order[oi]].content;
            if (!t || !t->pixels || !(t->gpu_dirty || !t->gpu_texture)) continue;
            if (!upload_fits(t)) break;
            upload_counted(e, t);
        }
    } else if (swipe_visible) {
        gpu_draw_scene(e, e->swipe_x, include_layers, 0);
    } else {
        gpu_draw_scene(e, e->swipe_x, include_layers, 1);
    }
    if (swipe_visible) gpu_set_scissor(e, 0, 0, 0, 0, 0);
finish:;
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

/* 1 = frames over 12 ms, 2 = every drawn frame (a transition's timeline). */
static int frame_probe_level(void) {
    static int cached = -1;
    if (cached < 0) {
        char value[PROP_VALUE_MAX] = {0};
        cached = __system_property_get("debug.vibe.frameprobe", value) > 0 &&
                 value[0] && value[0] != '0' ? (value[0] == '2' ? 2 : 1) : 0;
    }
    return cached;
}

static int frame_probe_enabled(void) { return frame_probe_level() > 0; }

/* Parking (2026-12-03): a frame callback every vsync cost the A142 ~100
 * wakeups and ~4% of a core with nothing changing. render_frame posts the
 * next one only while layer_engine_wants_frames (or a touch came in);
 * otherwise the thread parks in ALooper_pollOnce until another thread's
 * unlock leaves work (frame_kick, lock held) or a touch arrives
 * (touch_kick), and render_thread_main posts a frame again. */
static void frame_kick(LayerEngine* e) {
    if (pthread_equal(pthread_self(), e->render_thread)) return;
    if (e->render_looper) ALooper_wake(e->render_looper);
}

/* g_touch_mutex held (layer_touch_post / layer_touch_set_kick), which also
 * keeps the thread from clearing the hook under us. */
static void touch_kick(void* arg) {
    LayerEngine* e = (LayerEngine*)arg;
    __atomic_store_n(&e->touch_kicked, 1, __ATOMIC_RELEASE);
    ALooper* looper = __atomic_load_n(&e->render_looper, __ATOMIC_ACQUIRE);
    if (looper) ALooper_wake(looper);
}

static void render_frame(long frame_time_nanos, void* data) {
    LayerEngine* e = (LayerEngine*)data;
    __atomic_store_n(&e->touch_kicked, 0, __ATOMIC_RELEASE);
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

    e->probe_base_us = e->probe_base_rows = e->probe_capture_us = 0;
    if (e->gpu_capture_swipe_pending) {
        int64_t t_c0 = probe ? probe_us() : 0;
        gpu_capture_swipe_snapshot(e);
        if (probe) e->probe_capture_us = probe_us() - t_c0;
        e->gpu_capture_swipe_pending = 0;
        e->gpu_capture_done = e->gpu_capture_serial;
        pthread_cond_broadcast(&e->render_cond);
    }
    if (e->gpu_ready && e->gpu_delete_count > 0) {
        glDeleteTextures(e->gpu_delete_count, e->gpu_delete_queue);
        e->gpu_delete_count = 0;
    }
    if (!skip && e->gpu_ready && e->gl_dirty) {
        if (layer_app_gl_drain(e, NULL)) e->dirty = e->gl_frame_ran = 1;
    } else if (!skip && !ink && e->gpu_ready && e->gl_repeat_enabled) {
        /* Nothing new from the app: draw the same scene again at the next
         * instant of engine time. This is the frame the app never asked for.
         * Not under INK: a free-running scene is a panel that never settles. */
        if (layer_app_gl_replay(e, now_ms, NULL)) e->dirty = e->gl_frame_ran = 1;
    }
    /* A finger moving sideways in a pager band starts its drag here, even
     * mid-render: the slide uses the base texture, not the framebuffer. */
    if (!skip) layer_engine_swipe_poll(e, now_ms);
    /* Two fingers in a declared view move its layers here, from the pinch
     * mailbox, also mid-render: JS only rebases and reads the result. */
    if (!skip) layer_engine_view_poll(e, now_ms);
    int fresh_base = !skip && e->gpu_base_pending;
    if (fresh_base) {
        int64_t t_b0 = probe ? probe_us() : 0;
        if (probe) e->probe_base_rows = e->gpu_base_dirty_y1 > e->gpu_base_dirty_y0
                                      ? e->gpu_base_dirty_y1 - e->gpu_base_dirty_y0 : 0;
        int based = upload_base(e);
        if (probe) e->probe_base_us = probe_us() - t_b0;
        if (!based) {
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
               (e->in_render ? fresh_base || any_active(e) : e->dirty || any_active(e))) {
        /* Mid-render, only a finished frame (the base presented before this
         * render began) or what moves by itself (a swipe under the finger, a
         * tween) is drawn; the rest of a half-declared scene waits for
         * end_render. */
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
            if (t_end - t_enter > 12000 || frame_probe_level() > 1)
                LOGI("frameprobe total=%lldus late=%lldus base=%lldus/%lldrows cap=%lldus lock=%lldus patch=%lldus adv=%lldus draw=%lldus (prep=%lldus swap=%lldus up=%lldus/%d/%lldkpx calls=%d) layers=%d swipe=%d x=%.0f age=%lldms native=%d pend=%d",
                     (long long)(t_end - t_enter),
                     (long long)(t_enter - frame_time_nanos / 1000),
                     (long long)e->probe_base_us, (long long)e->probe_base_rows,
                     (long long)e->probe_capture_us,
                     (long long)(t_locked - t_enter),
                     (long long)(t_patches - t_locked), (long long)(t_advance - t_patches),
                     (long long)(t_end - t_advance), (long long)e->probe_prepare_us,
                     (long long)e->probe_swap_us, (long long)e->probe_upload_us,
                     e->probe_uploads, (long long)(e->probe_upload_px / 1000),
                     e->gpu_draw_calls, e->count,
                     e->swipe_dragging || e->swipe_transition_active, e->swipe_x,
                     (long long)(e->swipe_has_sample ? now_ms - e->swipe_sample_ms : -1),
                     e->swipe_native, e->swipe_commit_pending);
        }
    }
    int running = e->render_thread_running;
    int wake = e->repaint_requested;
    AChoreographer* choreographer = e->choreographer;
    int more = layer_engine_wants_frames(e) || __atomic_load_n(&e->touch_kicked, __ATOMIC_ACQUIRE);
    if (running && !more) e->frame_parked = 1;
    layer_engine_app_unlock(e);
    /* A settle or commit that needs JS: an idle JS thread sleeps up to
     * 100 ms (js_idle_wait_ms), so end that sleep now. */
    if (wake) android_wake_js();
    if (running && more && choreographer)
        AChoreographer_postFrameCallback(choreographer, render_frame, e);
}

static void* render_thread_main(void* data) {
    LayerEngine* e = (LayerEngine*)data;
    /* Made on the JS thread: without a name it reads as a second "berrry.js". */
    pthread_setname_np(pthread_self(), "berrry.gl");
    ALooper* looper = ALooper_prepare(ALOOPER_PREPARE_ALLOW_NON_CALLBACKS);
    AChoreographer* choreographer = AChoreographer_getInstance();
    layer_engine_app_lock(e);
    e->render_looper = looper;
    e->choreographer = choreographer;
    e->render_init_ok = choreographer && gpu_attach_current(e, e->requested_window);
    e->render_init_done = 1;
    e->frame_parked = 0;
    e->frame_kick = frame_kick;
    pthread_cond_broadcast(&e->render_cond);
    int running = e->render_thread_running && e->render_init_ok;
    layer_engine_app_unlock(e);
    if (running) {
        layer_touch_set_kick(touch_kick, e);
        AChoreographer_postFrameCallback(choreographer, render_frame, e);
    }
    while (running) {
        ALooper_pollOnce(-1, NULL, NULL, NULL);
        layer_engine_app_lock(e);
        running = e->render_thread_running;
        /* A nav push/pop waits for this snapshot with JS stopped: take it
         * now, not at the next vsync (up to a frame later). It draws into
         * the back buffer, which the next frame clears before it swaps. */
        if (running && e->gpu_capture_swipe_pending && e->gpu_ready) {
            gpu_capture_swipe_snapshot(e);
            e->gpu_capture_swipe_pending = 0;
            e->gpu_capture_done = e->gpu_capture_serial;
            pthread_cond_broadcast(&e->render_cond);
        }
        int post = running && e->frame_parked &&
                   (layer_engine_wants_frames(e) || __atomic_load_n(&e->touch_kicked, __ATOMIC_ACQUIRE));
        if (post) e->frame_parked = 0;
        layer_engine_app_unlock(e);
        if (post) AChoreographer_postFrameCallback(choreographer, render_frame, e);
    }
    layer_touch_set_kick(NULL, e);
    layer_engine_app_lock(e);
    e->frame_kick = NULL;
    e->frame_parked = 0;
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
    /* A parked GL thread only wakes on app_unlock's kick, and this wait
     * releases e->mutex through pthread_cond_wait, not app_unlock: without
     * the kick it slept until some unrelated wakeup (a touch, ~5-10 s later)
     * while JS held the layers lock, the glue thread blocked on that lock and
     * the main thread on the glue thread (ANR on BACK, A142 2026-12-10).
     * The deadline keeps a dead or stalled frame clock from hanging JS. */
    if (e->frame_kick) e->frame_kick(e);
    struct timespec deadline;
    clock_gettime(CLOCK_REALTIME, &deadline);
    deadline.tv_nsec += 500 * 1000000L;
    if (deadline.tv_nsec >= 1000000000L) { deadline.tv_sec++; deadline.tv_nsec -= 1000000000L; }
    while (e->render_thread_running && e->gpu_capture_done != serial) {
        if (pthread_cond_timedwait(&e->render_cond, &e->mutex, &deadline) == ETIMEDOUT) {
            LOGI("swipe capture: GL thread did not answer in 500 ms");
            break;
        }
    }
    int ok = e->gpu_capture_done == serial && e->swipe_snapshot_valid;
    if (!ok) e->gpu_capture_swipe_pending = 0;
    return ok;
}

/* JS thread. The rows of the new frame that differ from the kept base.
 * Read-only on both, so it runs outside the lock: the render thread only
 * reads base (upload_base) and nothing else writes it on the GL path.
 * Returns 0 when there is no comparable base (copy and upload everything). */
static int gpu_base_diff_rows(LayerEngine* e, int* y0_out, int* y1_out) {
    if (!e->base || e->base_w != e->fb->w || e->base_h != e->fb->h) return 0;
    int w = e->fb->w, h = e->fb->h;
    size_t row = (size_t)w * sizeof(uint32_t);
    const uint32_t* a = e->fb->pixels;
    const uint32_t* b = e->base;
    int y0 = 0;
    while (y0 < h && !memcmp(a + (size_t)y0 * w, b + (size_t)y0 * w, row)) y0++;
    int y1 = h;
    while (y1 > y0 && !memcmp(a + (size_t)(y1 - 1) * w, b + (size_t)(y1 - 1) * w, row)) y1--;
    *y0_out = y0;
    *y1_out = y1;
    return 1;
}

/* Lock held. Bring base up to the presented frame (rows [y0, y1) when
 * `diffed`, all of it otherwise) and widen the rows the texture still has
 * to take. A context can still be lost at any swap, so the base also lets
 * the software fallback take over without a blank frame. */
static void gpu_stage_base(LayerEngine* e, int diffed, int y0, int y1) {
    int w = e->fb->w, h = e->fb->h;
    if (!diffed || !e->base || e->base_w != w || e->base_h != h) {
        if (!ensure_base(e)) return;
        memcpy(e->base, e->fb->pixels, (size_t)w * h * sizeof(uint32_t));
        y0 = 0; y1 = h;
    } else if (y1 > y0) {
        memcpy(e->base + (size_t)y0 * w, e->fb->pixels + (size_t)y0 * w,
               (size_t)(y1 - y0) * w * sizeof(uint32_t));
    }
    e->base_valid = 1;
    if (y1 > y0) {
        if (y0 < e->gpu_base_dirty_y0) e->gpu_base_dirty_y0 = y0;
        if (y1 > e->gpu_base_dirty_y1) e->gpu_base_dirty_y1 = y1;
    }
}

int layer_engine_gpu_capture_and_present(LayerEngine* e, int64_t now_ms) {
    (void)now_ms;
    if (!e) return 0;
    int y0 = 0, y1 = 0;
    int diffed = e->gpu_ready && gpu_base_diff_rows(e, &y0, &y1);
    layer_engine_app_lock(e);
    if (!e->gpu_ready) { layer_engine_app_unlock(e); return 0; }
    gpu_stage_base(e, diffed, y0, y1);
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
    int y0 = 0, y1 = 0;
    int diffed = e->gpu_ready && gpu_base_diff_rows(e, &y0, &y1);
    layer_engine_app_lock(e);
    int ok = e->gpu_ready;
    if (ok) {
        gpu_stage_base(e, diffed, y0, y1);
        e->gpu_base_pending = 1;
        e->gpu_present_base_pending = 1;
    }
    layer_engine_app_unlock(e);
    return ok;
}
