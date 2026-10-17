#ifndef BERRRY_SCOPED_ENVIRONMENT_H
#define BERRRY_SCOPED_ENVIRONMENT_H
#include <stdlib.h>
#include <string.h>
#include <errno.h>

// NULL preserves ios_system's existing root-session environment behavior.
// An allocated, NULL-terminated array is owned by one executing command.
extern __thread char **berrry_scoped_environment;
static inline void berrry_env_free(char **values) {
    if (!values) return;
    for (size_t i = 0; values[i]; i++) free(values[i]);
    free(values);
}
static inline char **berrry_env_copy(char *const *values) {
    size_t count = 0;
    if (values) while (values[count]) count++;
    char **copy = calloc(count + 1, sizeof(*copy));
    if (!copy) return NULL;
    for (size_t i = 0; i < count; i++) {
        copy[i] = strdup(values[i]);
        if (!copy[i]) { berrry_env_free(copy); return NULL; }
    }
    return copy;
}
static inline char *berrry_env_get(const char *name) {
    if (!name || !*name || strchr(name, '=')) return NULL;
    size_t length = strlen(name);
    for (size_t i = 0; berrry_scoped_environment[i]; i++) {
        char *entry = berrry_scoped_environment[i];
        if (!strncmp(entry, name, length) && entry[length] == '=')
            return entry + length + 1;
    }
    return NULL;
}
static inline int berrry_env_set(const char *name, const char *value, int overwrite) {
    if (!name || !*name || strchr(name, '=') || !value) { errno = EINVAL; return -1; }
    size_t length = strlen(name), count = 0, found = (size_t)-1;
    while (berrry_scoped_environment[count]) {
        char *entry = berrry_scoped_environment[count];
        if (!strncmp(entry, name, length) && entry[length] == '=') found = count;
        count++;
    }
    if (found != (size_t)-1 && !overwrite) return 0;
    char *entry = malloc(length + strlen(value) + 2);
    if (!entry) return -1;
    memcpy(entry, name, length); entry[length] = '=';
    strcpy(entry + length + 1, value);
    if (found != (size_t)-1) {
        free(berrry_scoped_environment[found]);
        berrry_scoped_environment[found] = entry;
    } else {
        char **grown = realloc(berrry_scoped_environment, (count + 2) * sizeof(*grown));
        if (!grown) { free(entry); return -1; }
        berrry_scoped_environment = grown;
        grown[count] = entry; grown[count + 1] = NULL;
    }
    return 0;
}
static inline int berrry_env_unset(const char *name) {
    if (!name || !*name || strchr(name, '=')) { errno = EINVAL; return -1; }
    size_t length = strlen(name);
    for (size_t i = 0; berrry_scoped_environment[i]; i++) {
        char *entry = berrry_scoped_environment[i];
        if (!strncmp(entry, name, length) && entry[length] == '=') {
            free(entry);
            do { berrry_scoped_environment[i] = berrry_scoped_environment[i + 1]; }
            while (berrry_scoped_environment[i++]);
            break;
        }
    }
    return 0;
}
#endif
