#ifndef WIDGET_H
#define WIDGET_H

/* Scan the platform directory tree and build spec→path mapping */
void widget_scan_init(void);

/* Load a widget's JS source by spec. Caller frees. */
char* widget_load_js(const char* spec);

/* Find the index.js/helper path for a spec-like module id, or NULL if none */
const char* widget_find_js_path(const char* spec);

/* Find the icon.js path for a spec, or NULL if none */
const char* widget_find_icon_path(const char* spec);

/* Resolve a full file path back to a spec string, or NULL if not found */
const char* widget_path_to_spec(const char* full_path);

/* Re-scan widget map (call after file changes) */
void widget_rescan(void);

/* Fill out_specs[] with spec strings for all services found at scan time.
 * Returns the number written (capped at cap). Specs are "service.<name>".
 * Use widget_load_js(spec) to read the JS source. */
int widget_get_service_specs(char out_specs[][256], int cap);

#endif
