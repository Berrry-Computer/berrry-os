/* engine/modules.c -- Widget/module resolution (spec <-> path), the CommonJS loader and require(), JS call helpers.
 * Part of the Berrry widget engine; see docs/architecture.md. */
#include "engine.h"
#include "boot.h"

static char *try_module_file(const char *base);
static const char *fixup_name(const char *dir_name);
static void derive_spec(const char *rel_path, char *spec, size_t spec_size);
static char *find_widget_file_rec(const char *base_dir, const char *rel_prefix,
                                  const char *target_spec, const char *filename);
static PathCacheEntry *path_cache_find(Runner *r, const char *spec, const char *filename);
static void path_cache_add(Runner *r, const char *spec, const char *filename, const char *path);
static void build_widget_file_index_rec(Runner *r, const char *rel_prefix);
static void ensure_widget_file_index(Runner *r);
static char *resolve_module_path(Runner *r, const char *base_dir, const char *raw_id);
static ModuleEntry *find_module(Runner *r, const char *path);
static ModuleEntry *cache_module(Runner *r, const char *path, JSContext *ctx, JSValueConst exports);
static JSValue js_require_data(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic, JSValue *func_data);

static char *try_module_file(const char *base) {
    if (file_exists(base)) {
        return realpath_or_dup(base);
    }
    if (!ends_with(base, ".js")) {
        size_t n = strlen(base);
        char *with_js = (char *)malloc(n + 4);
        if (!with_js) {
            die("out of memory");
        }
        memcpy(with_js, base, n);
        memcpy(with_js + n, ".js", 4);
        if (file_exists(with_js)) {
            char *out = realpath_or_dup(with_js);
            free(with_js);
            return out;
        }
        free(with_js);
    }

    char *index_path = join_path(base, "index.js");
    if (file_exists(index_path)) {
        char *out = realpath_or_dup(index_path);
        free(index_path);
        return out;
    }
    free(index_path);
    return NULL;
}

static const char *fixup_name(const char *dir_name) {
    static const struct { const char *from; const char *to; } fixups[] = {
        {"notes_editor",    "notes.editor"},
        {"multi_counter",   "multi-counter"},
        {"home_launcher",   "home.launcher"},
        {"todos_checklist", "todos.checklist"},
        {"timer_pomodoro",  "timer.pomodoro"},
        {"egl_service",     "egl-service"},
        {"gl_iframe",       "gl-iframe"},
        {"kindle_unsupported", "kindle.unsupported"},
        {"sms_convo",       "sms.convo"},
        {"sms_compose",     "sms.compose"},
        {"gallery_image",   "gallery.image"},
        {"reader_book",     "reader.book"},
        {NULL, NULL}
    };
    for (int i = 0; fixups[i].from; i++) {
        if (strcmp(dir_name, fixups[i].from) == 0) {
            return fixups[i].to;
        }
    }
    return dir_name;
}

static void derive_spec(const char *rel_path, char *spec, size_t spec_size) {
    if (!rel_path || !*rel_path || !spec || spec_size == 0) {
        return;
    }
    char buf[512];
    snprintf(buf, sizeof(buf), "%s", rel_path);

    char *segments[16];
    int nseg = 0;
    char *save = NULL;
    char *tok = strtok_r(buf, "/", &save);
    while (tok && nseg < 16) {
        segments[nseg++] = tok;
        tok = strtok_r(NULL, "/", &save);
    }
    if (nseg < 2) {
        snprintf(spec, spec_size, "%s", rel_path);
        return;
    }

    const char *entity = segments[0];
    const char *leaf = segments[nseg - 1];
    const char *at = strchr(leaf, '@');
    char name_buf[128];
    if (at) {
        size_t n = (size_t)(at - leaf);
        if (n >= sizeof(name_buf)) n = sizeof(name_buf) - 1;
        memcpy(name_buf, leaf, n);
        name_buf[n] = '\0';
    } else {
        snprintf(name_buf, sizeof(name_buf), "%s", leaf);
    }
    const char *fixed_name = fixup_name(name_buf);

    char suffix[256] = "";
    if (at) {
        char at_buf[256];
        snprintf(at_buf, sizeof(at_buf), "%s", at);
        char *dunder = strstr(at_buf, "__");
        if (dunder) {
            *dunder = '(';
            memmove(dunder + 1, dunder + 2, strlen(dunder + 2) + 1);
            snprintf(suffix, sizeof(suffix), "%s)", at_buf);
        } else {
            snprintf(suffix, sizeof(suffix), "%s()", at_buf);
        }
    }

    if (strcmp(entity, "apps") == 0) {
        snprintf(spec, spec_size, "app.%s%s", fixed_name, suffix);
    } else if (strcmp(entity, "widgets") == 0 || strcmp(entity, "controls") == 0) {
        char prefix[256] = "";
        for (int i = 1; i < nseg - 1; i++) {
            if (prefix[0]) {
                strncat(prefix, ".", sizeof(prefix) - strlen(prefix) - 1);
            }
            strncat(prefix, segments[i], sizeof(prefix) - strlen(prefix) - 1);
        }
        snprintf(spec, spec_size, "%s.%s%s", prefix, fixed_name, suffix);
    } else if (strcmp(entity, "dev") == 0) {
        if (strcmp(name_buf, "egl_service") == 0 || strcmp(name_buf, "gl_iframe") == 0) {
            snprintf(spec, spec_size, "test.%s%s", fixed_name, suffix);
        } else if (strcmp(name_buf, "fonttest") == 0) {
            snprintf(spec, spec_size, "tool.%s%s", fixed_name, suffix);
        } else {
            snprintf(spec, spec_size, "app.%s%s", fixed_name, suffix);
        }
    } else {
        snprintf(spec, spec_size, "%s", leaf);
    }
}

static char *find_widget_file_rec(const char *base_dir, const char *rel_prefix,
                                  const char *target_spec, const char *filename) {
    char *dir_path = rel_prefix && *rel_prefix ? join_path(base_dir, rel_prefix) : xstrdup(base_dir);
    DIR *d = opendir(dir_path);
    if (!d) {
        free(dir_path);
        return NULL;
    }

    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.') {
            continue;
        }
        char child_rel[512];
        if (rel_prefix && *rel_prefix) {
            snprintf(child_rel, sizeof(child_rel), "%s/%s", rel_prefix, ent->d_name);
        } else {
            snprintf(child_rel, sizeof(child_rel), "%s", ent->d_name);
        }

        char *child_full = join_path(base_dir, child_rel);
        struct stat st;
        if (stat(child_full, &st) != 0) {
            free(child_full);
            continue;
        }

        if (S_ISDIR(st.st_mode)) {
            char *found = find_widget_file_rec(base_dir, child_rel, target_spec, filename);
            free(child_full);
            if (found) {
                closedir(d);
                free(dir_path);
                return found;
            }
        } else if (S_ISREG(st.st_mode) && strcmp(ent->d_name, filename) == 0) {
            char parent_rel[512];
            snprintf(parent_rel, sizeof(parent_rel), "%s", child_rel);
            char *slash = strrchr(parent_rel, '/');
            if (slash) {
                *slash = '\0';
                char spec[256] = "";
                derive_spec(parent_rel, spec, sizeof(spec));
                if (strcmp(spec, target_spec) == 0) {
                    char *out = realpath_or_dup(child_full);
                    free(child_full);
                    closedir(d);
                    free(dir_path);
                    return out;
                }
            }
            free(child_full);
        } else {
            free(child_full);
        }
    }

    closedir(d);
    free(dir_path);
    return NULL;
}

static PathCacheEntry *path_cache_find(Runner *r, const char *spec, const char *filename) {
    for (PathCacheEntry *e = r->path_cache; e; e = e->next) {
        if (strcmp(e->spec, spec) == 0 && strcmp(e->filename, filename) == 0) {
            return e;
        }
    }
    return NULL;
}

static void path_cache_add(Runner *r, const char *spec, const char *filename, const char *path) {
    if (!spec || !*spec || !filename || !*filename || !path || !*path) {
        return;
    }
    if (path_cache_find(r, spec, filename)) {
        return;
    }
    PathCacheEntry *e = (PathCacheEntry *)calloc(1, sizeof(*e));
    if (!e) {
        die("out of memory");
    }
    e->spec = xstrdup(spec);
    e->filename = xstrdup(filename);
    e->path = xstrdup(path);
    e->next = r->path_cache;
    r->path_cache = e;
}

static void build_widget_file_index_rec(Runner *r, const char *rel_prefix) {
    const char *base_dir = r->module_root;
    char *dir_path = rel_prefix && *rel_prefix ? join_path(base_dir, rel_prefix) : xstrdup(base_dir);
    DIR *d = opendir(dir_path);
    if (!d) {
        free(dir_path);
        return;
    }

    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.') {
            continue;
        }

        char child_rel[512];
        if (rel_prefix && *rel_prefix) {
            snprintf(child_rel, sizeof(child_rel), "%s/%s", rel_prefix, ent->d_name);
        } else {
            snprintf(child_rel, sizeof(child_rel), "%s", ent->d_name);
        }

        char *child_full = join_path(base_dir, child_rel);
        struct stat st;
        if (stat(child_full, &st) != 0) {
            free(child_full);
            continue;
        }

        if (S_ISDIR(st.st_mode)) {
            /* dev/ (testbed runner, fixtures, probes) is a Dev-mode tree: in
             * Normal mode its specs do not resolve (docs/security-modes.md). */
            if (!(rel_prefix && *rel_prefix) && strcmp(ent->d_name, "dev") == 0 &&
                !berrry_host_dev_mode()) {
                free(child_full);
                continue;
            }
            build_widget_file_index_rec(r, child_rel);
            free(child_full);
            continue;
        }

        /* link-params: the deep-link allow list the hosts look up per spec. */
        if (S_ISREG(st.st_mode) &&
            (strcmp(ent->d_name, "icon.js") == 0 || strcmp(ent->d_name, "index.js") == 0 ||
             strcmp(ent->d_name, "link-params") == 0)) {
            char parent_rel[512];
            snprintf(parent_rel, sizeof(parent_rel), "%s", child_rel);
            char *slash = strrchr(parent_rel, '/');
            if (slash) {
                *slash = '\0';
                char spec[256] = "";
                derive_spec(parent_rel, spec, sizeof(spec));
                char *path = realpath_or_dup(child_full);
                path_cache_add(r, spec, ent->d_name, path);
                free(path);
            }
        }
        free(child_full);
    }

    closedir(d);
    free(dir_path);
}

static void ensure_widget_file_index(Runner *r) {
    if (!r || r->widget_index_built || !r->module_root) {
        return;
    }
    build_widget_file_index_rec(r, "");
    r->widget_index_built = 1;
}

char *find_widget_file_for_spec(Runner *r, const char *spec, const char *filename) {
    if (!r->module_root || !spec || !*spec) {
        return NULL;
    }
    ensure_widget_file_index(r);
    PathCacheEntry *e = path_cache_find(r, spec, filename);
    return e ? xstrdup(e->path) : NULL;
}

char *find_icon_path_for_spec(Runner *r, const char *spec) {
    return find_widget_file_for_spec(r, spec, "icon.js");
}

char *find_index_path_for_spec(Runner *r, const char *spec) {
    return find_widget_file_for_spec(r, spec, "index.js");
}

char *spec_for_widget_path(Runner *r, const char *widget_path) {
    if (!r->module_root || !widget_path) {
        return xstrdup("widget");
    }
    char *root = realpath_or_dup(r->module_root);
    char *path = realpath_or_dup(widget_path);
    size_t root_len = strlen(root);
    char spec[256] = "widget";
    if (strncmp(path, root, root_len) == 0 && path[root_len] == '/') {
        const char *rel = path + root_len + 1;
        char rel_buf[512];
        snprintf(rel_buf, sizeof(rel_buf), "%s", rel);
        char *slash = strrchr(rel_buf, '/');
        if (slash && strcmp(slash + 1, "index.js") == 0) {
            *slash = '\0';
            derive_spec(rel_buf, spec, sizeof(spec));
        }
    }
    free(root);
    free(path);
    return xstrdup(spec);
}

static char *resolve_module_path(Runner *r, const char *base_dir, const char *raw_id) {
    if (!raw_id || !*raw_id) {
        return NULL;
    }

    char *candidate = NULL;
    char *resolved = NULL;
    int is_relative = raw_id[0] == '.' && (raw_id[1] == '/' || raw_id[1] == '.');
    int is_absolute = raw_id[0] == '/';

    if (is_absolute || is_relative) {
        candidate = is_absolute ? xstrdup(raw_id) : join_path(base_dir, raw_id);
        resolved = try_module_file(candidate);
        free(candidate);
        if (resolved) {
            return resolved;
        }
    }

    if (r->module_root) {
        if (strcmp(raw_id, "_android") == 0 || strcmp(raw_id, "_android.js") == 0 ||
            strcmp(raw_id, "./_android.js") == 0) {
            candidate = join_path(r->module_root, "lib/_android.js");
            resolved = try_module_file(candidate);
            free(candidate);
            if (resolved) return resolved;

            candidate = join_path(r->module_root, "_android.js");
            resolved = try_module_file(candidate);
            free(candidate);
            if (resolved) return resolved;
        }

        candidate = join_path(r->module_root, raw_id);
        resolved = try_module_file(candidate);
        free(candidate);
        if (resolved) return resolved;

        candidate = join_path(r->module_root, "lib");
        char *lib_candidate = join_path(candidate, raw_id);
        free(candidate);
        resolved = try_module_file(lib_candidate);
        free(lib_candidate);
        if (resolved) return resolved;

        candidate = join_path(r->module_root, "providers");
        char *prov = join_path(candidate, raw_id);
        free(candidate);
        resolved = try_module_file(prov);
        free(prov);
        if (resolved) return resolved;

        /* A tree from before os/providers (rescue rollback, older checkouts). */
        candidate = join_path(r->module_root, "data/providers");
        char *provider_candidate = join_path(candidate, raw_id);
        free(candidate);
        resolved = try_module_file(provider_candidate);
        free(provider_candidate);
        if (resolved) return resolved;
    }

    if (!is_relative && base_dir) {
        candidate = join_path(base_dir, raw_id);
        resolved = try_module_file(candidate);
        free(candidate);
        if (resolved) return resolved;
    }
    return NULL;
}

char *infer_module_root(const Options *opts) {
    if (opts->module_root_path) {
        return xstrdup(opts->module_root_path);
    }
    if (opts->stdlib_path) {
        char *dir = dirname_dup(opts->stdlib_path);
        const char *slash = strrchr(dir, '/');
        if (slash && strcmp(slash + 1, "lib") == 0) {
            char *root = dirname_dup(dir);
            free(dir);
            return root;
        }
        return dir;
    }
    return dirname_dup(opts->widget_path);
}

static ModuleEntry *find_module(Runner *r, const char *path) {
    for (ModuleEntry *m = r->modules; m; m = m->next) {
        if (strcmp(m->path, path) == 0) {
            return m;
        }
    }
    return NULL;
}

static ModuleEntry *cache_module(Runner *r, const char *path, JSContext *ctx, JSValueConst exports) {
    ModuleEntry *m = find_module(r, path);
    if (m) {
        JS_FreeValue(ctx, m->exports);
    } else {
        m = (ModuleEntry *)calloc(1, sizeof(*m));
        if (!m) {
            die("out of memory");
        }
        m->path = xstrdup(path);
        m->next = r->modules;
        r->modules = m;
    }
    m->exports = JS_DupValue(ctx, exports);
    return m;
}

void free_modules(JSContext *ctx, Runner *r) {
    ModuleEntry *m = r->modules;
    while (m) {
        ModuleEntry *next = m->next;
        JS_FreeValue(ctx, m->exports);
        free(m->path);
        free(m);
        m = next;
    }
    r->modules = NULL;
}

void free_path_cache(Runner *r) {
    PathCacheEntry *e = r->path_cache;
    while (e) {
        PathCacheEntry *next = e->next;
        free(e->spec);
        free(e->filename);
        free(e->path);
        free(e);
        e = next;
    }
    r->path_cache = NULL;
    r->widget_index_built = 0;
}

static JSValue js_require_data(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic, JSValue *func_data) {
    (void)this_val;
    (void)magic;
    if (argc < 1) {
        return JS_UNDEFINED;
    }
    Runner *r = runner(ctx);
    const char *raw_id = JS_ToCString(ctx, argv[0]);
    const char *base_dir = JS_ToCString(ctx, func_data[0]);
    if (!raw_id || !base_dir) {
        if (raw_id) JS_FreeCString(ctx, raw_id);
        if (base_dir) JS_FreeCString(ctx, base_dir);
        return JS_UNDEFINED;
    }
    char *path = resolve_module_path(r, base_dir, raw_id);
    if (!path) {
        printf("require missing: %s from %s\n", raw_id, base_dir);
        JS_FreeCString(ctx, raw_id);
        JS_FreeCString(ctx, base_dir);
        return JS_UNDEFINED;
    }

    ModuleEntry *cached = find_module(r, path);
    if (cached) {
        JSValue out = JS_DupValue(ctx, cached->exports);
        free(path);
        JS_FreeCString(ctx, raw_id);
        JS_FreeCString(ctx, base_dir);
        return out;
    }

    JSValue out = load_commonjs(ctx, path);
    if (JS_IsException(out)) {
        free(path);
        JS_FreeCString(ctx, raw_id);
        JS_FreeCString(ctx, base_dir);
        return out;
    }
    printf("required %s -> %s\n", raw_id, path);
    free(path);
    JS_FreeCString(ctx, raw_id);
    JS_FreeCString(ctx, base_dir);
    return out;
}

void dump_exception(JSContext *ctx) {
    void (*report)(const char *) = berrry_engine_host()->report_error;
    JSValue ex = JS_GetException(ctx);
    const char *s = JS_ToCString(ctx, ex);
    if (report) {
        char line[1024];
        snprintf(line, sizeof(line), "JS exception: %s", s ? s : "(unprintable)");
        report(line);
    } else {
        fprintf(stderr, "JS exception: %s\n", s ? s : "(unprintable)");
    }
    berrry_note_error(s ? s : "(unprintable)", NULL);   /* the rescue screen shows it */
    JS_FreeCString(ctx, s);
    JSValue stack = JS_GetPropertyStr(ctx, ex, "stack");
    if (!JS_IsUndefined(stack)) {
        const char *st = JS_ToCString(ctx, stack);
        if (st) {
            {
                char head[400];
                snprintf(head, sizeof(head), "%s", berrry_last_error());
                berrry_note_error(head, st);
            }
            if (report) report(st);
            else fprintf(stderr, "%s\n", st);
            JS_FreeCString(ctx, st);
        }
    }
    JS_FreeValue(ctx, stack);
    JS_FreeValue(ctx, ex);
}

int apply_stdlib_scale(JSContext *ctx, Runner *r) {
    double scale = r->ui_scale > 0.0 ? r->ui_scale : 1.0;
    if (scale > 0.999 && scale < 1.001) {
        return 0;
    }
    char buf[768];
    snprintf(buf, sizeof(buf),
             "(function(s){"
             "if(typeof _scaleApplied!=='undefined')return;"
             "_scaleApplied=true;"
             "if(typeof PAD!=='undefined')PAD=Math.round(PAD*s);"
             "if(typeof GAP!=='undefined')GAP=Math.round(GAP*s);"
             "if(typeof RULE!=='undefined')RULE=Math.max(2,Math.round(RULE*s));"
             "if(typeof FONT==='object')for(var k in FONT)FONT[k]=Math.round(FONT[k]*s);"
             "})(%.12g);", scale);
    JSValue v = JS_Eval(ctx, buf, strlen(buf), "<scale>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, v);
        return -1;
    }
    JS_FreeValue(ctx, v);
    return 0;
}

int eval_file(JSContext *ctx, const char *path, int required) {
    berrry_check_off_main("eval");
    if (!path || !*path) {
        return 0;
    }
    size_t len = 0;
    char *src = read_file(path, &len);
    if (!src) {
        return required ? -1 : 0;
    }
    JSValue v = JS_Eval(ctx, src, len, path, JS_EVAL_TYPE_GLOBAL);
    free(src);
    if (JS_IsException(v)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, v);
        return -1;
    }
    JS_FreeValue(ctx, v);
    return 0;
}

JSValue load_commonjs(JSContext *ctx, const char *path) {
    berrry_check_off_main("require");
    Runner *r = runner(ctx);
    char *resolved_path = realpath_or_dup(path);
    ModuleEntry *cached = find_module(r, resolved_path);
    if (cached) {
        JSValue out = JS_DupValue(ctx, cached->exports);
        free(resolved_path);
        return out;
    }

    size_t len = 0;
    char *src = read_file(resolved_path, &len);
    if (!src) {
        free(resolved_path);
        return JS_EXCEPTION;
    }
    const char *pre = "(function(module, exports, require) {\n";
    const char *post = "\n})";
    size_t wrapped_len = strlen(pre) + len + strlen(post);
    char *wrapped = (char *)malloc(wrapped_len + 1);
    if (!wrapped) {
        free(src);
        return JS_EXCEPTION;
    }
    memcpy(wrapped, pre, strlen(pre));
    memcpy(wrapped + strlen(pre), src, len);
    memcpy(wrapped + strlen(pre) + len, post, strlen(post) + 1);
    free(src);

    JSValue fun = JS_Eval(ctx, wrapped, wrapped_len, resolved_path, JS_EVAL_TYPE_GLOBAL);
    free(wrapped);
    if (JS_IsException(fun)) {
        free(resolved_path);
        return fun;
    }

    JSValue module = JS_NewObject(ctx);
    JSValue exports = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, module, "exports", JS_DupValue(ctx, exports));
    cache_module(r, resolved_path, ctx, exports);

    char *base_dir = dirname_dup(resolved_path);
    JSValue require_data[1] = { JS_NewString(ctx, base_dir) };
    JSValue require = JS_NewCFunctionData(ctx, js_require_data, 1, 0, 1, require_data);
    JS_FreeValue(ctx, require_data[0]);
    free(base_dir);

    JSValue args[3] = { module, exports, require };
    JSValue ret = JS_Call(ctx, fun, JS_UNDEFINED, 3, args);
    JS_FreeValue(ctx, fun);
    JS_FreeValue(ctx, exports);
    JS_FreeValue(ctx, require);
    if (JS_IsException(ret)) {
        JS_FreeValue(ctx, module);
        free(resolved_path);
        return ret;
    }
    JS_FreeValue(ctx, ret);
    JSValue module_exports = JS_GetPropertyStr(ctx, module, "exports");
    cache_module(r, resolved_path, ctx, module_exports);
    JS_FreeValue(ctx, module);
    free(resolved_path);
    return module_exports;
}

int call_optional(JSContext *ctx, JSValueConst target, const char *name, JSValueConst arg) {
    berrry_check_off_main(name);
    JSValue fn = JS_GetPropertyStr(ctx, target, name);
    if (JS_IsUndefined(fn) || !JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        return 0;
    }
    JSValue ret = JS_Call(ctx, fn, target, 1, &arg);
    JS_FreeValue(ctx, fn);
    if (JS_IsException(ret)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, ret);
        return -1;
    }
    JS_FreeValue(ctx, ret);
    return 0;
}

int module_has_on_input(JSContext *ctx, JSValueConst target) {
    JSValue fn = JS_GetPropertyStr(ctx, target, "onInput");
    int ok = JS_IsFunction(ctx, fn);
    JS_FreeValue(ctx, fn);
    return ok;
}

int call_on_input(JSContext *ctx, JSValueConst target, JSValueConst events,
                         JSValueConst env_obj, int *render_neededp, int role) {
    berrry_check_off_main("onInput");
    if (render_neededp) {
        *render_neededp = 0;
    }
    JSValue fn = JS_GetPropertyStr(ctx, target, "onInput");
    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        return 0;
    }
    JSValue args[2] = { (JSValue)events, (JSValue)env_obj };
    JSValue ret = JS_Call(ctx, fn, target, 2, args);
    JS_FreeValue(ctx, fn);
    if (JS_IsException(ret)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, ret);
        return -1;
    }
    /* What the return value MEANS (repaint vs handled, claims, bubbling) is
     * the kernel's call: lib/_runtime.js result(). */
    int code = kernel_result(ctx, ret, role);
    if (render_neededp) *render_neededp = code & 1;
    /* onInput may change env.state without asking for a repaint. */
    kernel_state_dirty(ctx, ROUTE_STATE_ID);
    JS_FreeValue(ctx, ret);
    return 1;
}

/* Retained widgets may export layout(env): it declares geometry and may simply
 * return an env.ui tree, which _stdlib.js reconciles into layers. It runs before
 * render, which stays the optional one-shot CPU paint. env.ui is the stdlib's
 * global `ui`, attached here because env objects are built before it exists.
 * Returns 1 when the widget has a layout(). */
static int call_layout(JSContext *ctx, JSValueConst target, JSValueConst env_obj) {
    JSValue fn = JS_GetPropertyStr(ctx, target, "layout");
    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        return 0;
    }
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue ret = JS_Call(ctx, fn, target, 1, (JSValue *)&env_obj);
    JS_FreeValue(ctx, fn);
    if (JS_IsException(ret)) {
        dump_exception(ctx);
    } else if (JS_IsObject(ret)) {
        JSValue reconcile = JS_GetPropertyStr(ctx, global, "_reconcileLayerTree");
        if (JS_IsFunction(ctx, reconcile)) {
            JSValue args[2] = { ret, (JSValue)env_obj };
            JSValue r = JS_Call(ctx, reconcile, global, 2, args);
            if (JS_IsException(r)) dump_exception(ctx);
            JS_FreeValue(ctx, r);
        }
        JS_FreeValue(ctx, reconcile);
    }
    JS_FreeValue(ctx, ret);
    JS_FreeValue(ctx, global);
    return 1;
}

/* ui.widget nodes of the tree layout() returned: child widgets drawn with
 * env.render at their laid-out rects after the parent's render, so they keep
 * their own instance, state and hit zones (_uiRenderWidgets in _stdlib.js). */
static void call_ui_widgets(JSContext *ctx, JSValueConst env_obj) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue fn = JS_GetPropertyStr(ctx, global, "_uiRenderWidgets");
    if (JS_IsFunction(ctx, fn)) {
        JSValue r = JS_Call(ctx, fn, global, 1, (JSValue *)&env_obj);
        if (JS_IsException(r)) dump_exception(ctx);
        JS_FreeValue(ctx, r);
    }
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, global);
}

static void attach_env_ui(JSContext *ctx, JSValueConst env_obj) {
    JSValue cur = JS_GetPropertyStr(ctx, env_obj, "ui");
    if (JS_IsUndefined(cur)) {
        JSValue global = JS_GetGlobalObject(ctx);
        JSValue ui = JS_GetPropertyStr(ctx, global, "ui");
        if (JS_IsObject(ui)) JS_SetPropertyStr(ctx, env_obj, "ui", ui);
        else JS_FreeValue(ctx, ui);
        JS_FreeValue(ctx, global);
    }
    JS_FreeValue(ctx, cur);
}

int call_render(JSContext *ctx, JSValueConst target, JSValueConst ctx_obj, JSValueConst env_obj) {
    berrry_check_off_main("render");
    attach_env_ui(ctx, env_obj);
    int retained = call_layout(ctx, target, env_obj);
    JSValue fn = JS_GetPropertyStr(ctx, target, "render");
    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        /* a layout()-only widget is all layers: nothing to paint by hand */
        if (retained) { call_ui_widgets(ctx, env_obj); return 0; }
        fprintf(stderr, "module exports.render is not a function\n");
        return -1;
    }
    JSValue args[2] = { (JSValue)ctx_obj, (JSValue)env_obj };
    JSValue ret = JS_Call(ctx, fn, target, 2, args);
    JS_FreeValue(ctx, fn);
    if (JS_IsException(ret)) {
        dump_exception(ctx);
        JS_FreeValue(ctx, ret);
        return -1;
    }
    JS_FreeValue(ctx, ret);
    if (retained) call_ui_widgets(ctx, env_obj);
    return 0;
}
