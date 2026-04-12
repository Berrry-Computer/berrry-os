#ifndef WIDGET_H
#define WIDGET_H

/* Scan the platform directory tree and build spec→path mapping */
void widget_scan_init(void);

/* Load a widget's JS source by spec. Caller frees. */
char* widget_load_js(const char* spec);

/* Find the icon.js path for a spec, or NULL if none */
const char* widget_find_icon_path(const char* spec);

/* Resolve a full file path back to a spec string, or NULL if not found */
const char* widget_path_to_spec(const char* full_path);

/* Re-scan widget map (call after file changes) */
void widget_rescan(void);

#endif
