// `ssh` and `scp` on libssh2 for the iOS terminal (SshClient.h,
// docs/ios-berrry-os.md "ssh / scp"). Everything is non-blocking libssh2 on
// one thread: a poll loop over the socket, the job's stdin and a resize pipe.
// ~/.ssh/config, key order and known_hosts follow lg2's SSH transport
// (tools/ios/patches/lg2-berrry.patch, ssh_config.c), which is linked
// statically into lg2.framework and not reachable from here.
#include "SshClient.h"
#if !__has_include(<libssh2.h>)
// No libssh2 headers (native curl not built, BERRRY_CURL_NATIVE=0): no
// framework to load either, and CommandSsh.m registers nothing.
#include <stdio.h>
int berrry_ssh_load(const char *path, char *problem, size_t size) {
    if (problem) snprintf(problem, size, "built without libssh2");
    return -1;
}
int berrry_ssh_run(int argc, char **argv, const BerrrySshIO *io) { return 255; }
int berrry_scp_run(int argc, char **argv, const BerrrySshIO *io) { return 1; }
#else
#include <libssh2.h>
#include <libssh2_sftp.h>
#include <ctype.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

// ---- libssh2, loaded at run time ------------------------------------------

#define SSH_FUNCTIONS(X) \
    X(libssh2_init) X(libssh2_session_init_ex) X(libssh2_session_set_blocking) \
    X(libssh2_session_handshake) X(libssh2_session_disconnect_ex) X(libssh2_session_free) \
    X(libssh2_session_last_error) X(libssh2_session_last_errno) X(libssh2_session_block_directions) \
    X(libssh2_session_hostkey) X(libssh2_hostkey_hash) X(libssh2_session_method_pref) \
    X(libssh2_keepalive_config) X(libssh2_keepalive_send) X(libssh2_userauth_list) \
    X(libssh2_userauth_authenticated) X(libssh2_userauth_publickey_fromfile_ex) \
    X(libssh2_userauth_password_ex) X(libssh2_userauth_keyboard_interactive_ex) \
    X(libssh2_knownhost_init) X(libssh2_knownhost_readline) X(libssh2_knownhost_checkp) \
    X(libssh2_knownhost_free) X(libssh2_channel_open_ex) X(libssh2_channel_setenv_ex) \
    X(libssh2_channel_request_pty_ex) X(libssh2_channel_request_pty_size_ex) \
    X(libssh2_channel_process_startup) X(libssh2_channel_read_ex) X(libssh2_channel_write_ex) \
    X(libssh2_channel_send_eof) X(libssh2_channel_eof) X(libssh2_channel_close) \
    X(libssh2_channel_wait_closed) X(libssh2_channel_get_exit_status) \
    X(libssh2_channel_get_exit_signal) X(libssh2_channel_free) X(libssh2_free) \
    X(libssh2_sftp_init) X(libssh2_sftp_shutdown) X(libssh2_sftp_last_error) \
    X(libssh2_sftp_open_ex) X(libssh2_sftp_read) X(libssh2_sftp_write) \
    X(libssh2_sftp_close_handle) X(libssh2_sftp_stat_ex) X(libssh2_sftp_mkdir_ex) \
    X(libssh2_sftp_readdir_ex)

#define DECLARE(name) static __typeof__(&name) p_##name;
SSH_FUNCTIONS(DECLARE)
#define F(name) p_##name

int berrry_ssh_load(const char *path, char *problem, size_t size) {
    static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
    static int state;   // 0 untried, 1 loaded, -1 failed
    static char failure[256];
    pthread_mutex_lock(&lock);
    if (!state) {
        void *library = dlopen(path, RTLD_NOW | RTLD_LOCAL);
        state = library ? 1 : -1;
        if (!library) snprintf(failure, sizeof failure, "%s", dlerror() ?: "cannot load libssh2");
#define LOAD(name) \
        if (state == 1 && !(p_##name = (__typeof__(&name))dlsym(library, #name))) { \
            state = -1; snprintf(failure, sizeof failure, "libssh2 has no %s", #name); }
        SSH_FUNCTIONS(LOAD)
        if (state == 1 && F(libssh2_init)(0) != 0) { state = -1; snprintf(failure, sizeof failure, "libssh2_init failed"); }
    }
    pthread_mutex_unlock(&lock);
    if (state < 0 && problem) snprintf(problem, size, "%s", failure);
    return state == 1 ? 0 : -1;
}

// ---- options ----------------------------------------------------------------

enum { STRICT_UNSET = -1, STRICT_NO, STRICT_YES, STRICT_ASK, STRICT_ACCEPT_NEW };
enum { TTY_UNSET = -1, TTY_NO, TTY_YES, TTY_FORCE, TTY_AUTO };
#define MAX_LIST 16

typedef struct {
    const BerrrySshIO *io;
    const char *program;          // "ssh" or "scp", for messages
    // As typed and as resolved.
    char *alias, *hostname, *user, *config_file;
    int port;
    char *identities[MAX_LIST]; int identity_count;
    int identities_from_command_line;
    char *known_files[MAX_LIST]; int known_count;
    int strict, batch, alive_interval, connect_timeout, request_tty;
    int pubkey_auth, password_auth, kbd_auth, password_prompts;
    int quiet, verbose, escape;   // escape: the escape character, or -1
    int log_quiet;
    // Connection.
    int sock;
    LIBSSH2_SESSION *session;
    int raw;                      // the terminal is in raw mode
    int aborted;                  // a prompt was given up (Ctrl-C)
} Ssh;

static void say(Ssh *c, const char *format, ...) __attribute__((format(printf, 2, 3)));
static void say(Ssh *c, const char *format, ...) {
    char text[2048];
    va_list args;
    va_start(args, format);
    int n = vsnprintf(text, sizeof text, format, args);
    va_end(args);
    if (n < 0) return;
    if (n >= (int)sizeof text) n = sizeof text - 1;
    for (int off = 0; off < n;) {
        ssize_t w = write(c->io->error, text + off, n - off);
        if (w <= 0) { if (w < 0 && errno == EINTR) continue; return; }
        off += (int)w;
    }
}
#define debug(c, ...) do { if ((c)->verbose) { say((c), "debug1: "); say((c), __VA_ARGS__); say((c), "\n"); } } while (0)

static int cancelled(Ssh *c) { return c->io->cancelled && c->io->cancelled(c->io->context); }

static const char *real_path(Ssh *c, const char *path, char *buffer, size_t size) {
    if (!c->io->map || !path) return path;
    const char *mapped = c->io->map(c->io->context, path, buffer, size);
    return mapped ?: path;
}

static void set_raw(Ssh *c, int raw) {
    if (c->raw == raw || !c->io->raw) return;
    c->raw = raw;
    c->io->raw(c->io->context, raw);
}

static int write_all(int fd, const char *data, size_t length) {
    while (length) {
        ssize_t n = write(fd, data, length);
        if (n > 0) { data += n; length -= (size_t)n; continue; }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && errno == EAGAIN) {
            struct pollfd p = {.fd = fd, .events = POLLOUT};
            poll(&p, 1, 1000);
            continue;
        }
        return -1;
    }
    return 0;
}

static int yes_no(const char *value) {
    if (!strcasecmp(value, "yes") || !strcasecmp(value, "true")) return 1;
    if (!strcasecmp(value, "no") || !strcasecmp(value, "false")) return 0;
    return -1;
}

// Case-insensitive `*` / `?` glob, as OpenSSH matches Host patterns.
static int glob_match(const char *pattern, const char *text) {
    for (; *pattern; pattern++, text++) {
        if (*pattern == '*') {
            while (pattern[1] == '*') pattern++;
            if (!pattern[1]) return 1;
            for (; *text; text++) if (glob_match(pattern + 1, text)) return 1;
            return 0;
        }
        if (!*text) return 0;
        if (*pattern != '?' && tolower((unsigned char)*pattern) != tolower((unsigned char)*text)) return 0;
    }
    return !*text;
}

// Next whitespace-separated word, honoring "double quotes". Modifies `*cursor`.
static char *next_word(char **cursor) {
    char *s = *cursor;
    while (*s == ' ' || *s == '\t') s++;
    if (!*s) { *cursor = s; return NULL; }
    char *word = s;
    if (*s == '"') {
        word = ++s;
        while (*s && *s != '"') s++;
    } else while (*s && *s != ' ' && *s != '\t') s++;
    if (*s) *s++ = 0;
    *cursor = s;
    return word;
}

static void add_list(char **list, int *count, const char *value) {
    if (*count < MAX_LIST) list[(*count)++] = strdup(value);
}

// One `Keyword value` setting. The first value wins, as in OpenSSH;
// IdentityFile accumulates. Unknown keywords are ignored.
static int apply_option(Ssh *c, const char *key, char *value, int strict_syntax) {
    char *cursor = value, *word;
    if (!strcasecmp(key, "HostName")) { if (!c->hostname) c->hostname = strdup(value); }
    else if (!strcasecmp(key, "User")) { if (!c->user) c->user = strdup(value); }
    else if (!strcasecmp(key, "Port")) { if (!c->port) c->port = atoi(value); }
    else if (!strcasecmp(key, "IdentityFile")) { if ((word = next_word(&cursor))) add_list(c->identities, &c->identity_count, word); }
    else if (!strcasecmp(key, "UserKnownHostsFile")) {
        if (!c->known_count) while ((word = next_word(&cursor))) add_list(c->known_files, &c->known_count, word);
    } else if (!strcasecmp(key, "StrictHostKeyChecking")) {
        if (c->strict == STRICT_UNSET) {
            int b = yes_no(value);
            c->strict = b == 1 ? STRICT_YES : b == 0 ? STRICT_NO : !strcasecmp(value, "ask") ? STRICT_ASK
                      : !strcasecmp(value, "accept-new") ? STRICT_ACCEPT_NEW : !strcasecmp(value, "off") ? STRICT_NO : STRICT_ASK;
        }
    } else if (!strcasecmp(key, "BatchMode")) { if (c->batch < 0) c->batch = yes_no(value) == 1; }
    else if (!strcasecmp(key, "ServerAliveInterval")) { if (c->alive_interval < 0) c->alive_interval = atoi(value); }
    else if (!strcasecmp(key, "ConnectTimeout")) { if (c->connect_timeout < 0) c->connect_timeout = atoi(value); }
    else if (!strcasecmp(key, "RequestTTY")) {
        if (c->request_tty == TTY_UNSET) {
            int b = yes_no(value);
            c->request_tty = b == 1 ? TTY_YES : b == 0 ? TTY_NO : !strcasecmp(value, "force") ? TTY_FORCE : TTY_AUTO;
        }
    } else if (!strcasecmp(key, "PubkeyAuthentication")) { if (c->pubkey_auth < 0) c->pubkey_auth = yes_no(value) != 0; }
    else if (!strcasecmp(key, "PasswordAuthentication")) { if (c->password_auth < 0) c->password_auth = yes_no(value) != 0; }
    else if (!strcasecmp(key, "KbdInteractiveAuthentication") || !strcasecmp(key, "ChallengeResponseAuthentication")) {
        if (c->kbd_auth < 0) c->kbd_auth = yes_no(value) != 0;
    } else if (!strcasecmp(key, "NumberOfPasswordPrompts")) { if (c->password_prompts < 0) c->password_prompts = atoi(value); }
    else if (!strcasecmp(key, "EscapeChar")) {
        if (c->escape == -2) c->escape = !strcasecmp(value, "none") ? -1 : (value[0] == '^' && value[1]) ? (value[1] & 31) : (unsigned char)value[0];
    } else if (!strcasecmp(key, "LogLevel")) {
        if (!strcasecmp(value, "QUIET") || !strcasecmp(value, "FATAL") || !strcasecmp(value, "ERROR")) c->log_quiet = 1;
    } else if (strict_syntax && !strcasecmp(key, "Host")) return -1;
    return 0;
}

// Splits `Keyword value`, `Keyword=value` or `Keyword = "value"`.
static int split_option(char *line, char **key, char **value) {
    while (*line == ' ' || *line == '\t') line++;
    if (!*line || *line == '#') return 0;
    *key = line;
    while (*line && *line != ' ' && *line != '\t' && *line != '=') line++;
    char *end = line;
    while (*line == ' ' || *line == '\t') line++;
    if (*line == '=') line++;
    while (*line == ' ' || *line == '\t') line++;
    *end = 0;
    size_t n = strlen(line);
    while (n && (line[n - 1] == ' ' || line[n - 1] == '\t' || line[n - 1] == '\r' || line[n - 1] == '\n')) line[--n] = 0;
    if (n >= 2 && line[0] == '"' && line[n - 1] == '"' && !strchr(line + 1, ' ')) { line[n - 1] = 0; line++; }
    *value = line;
    return **key != 0;
}

static char *expand_home(Ssh *c, const char *path) {
    char out[4096];
    if (path[0] == '~' && (path[1] == '/' || !path[1])) snprintf(out, sizeof out, "%s%s", c->io->home, path + 1);
    else snprintf(out, sizeof out, "%s", path);
    return strdup(out);
}

static void read_config(Ssh *c, const char *path, int explicit_file) {
    char buffer[4096];
    FILE *file = fopen(real_path(c, path, buffer, sizeof buffer), "r");
    if (!file) {
        if (explicit_file) say(c, "%s: Can't open user config file %s: %s\n", c->program, path, strerror(errno));
        return;
    }
    debug(c, "Reading configuration data %s", path);
    char line[4096];
    int active = 1;
    while (fgets(line, sizeof line, file)) {
        char *key, *value;
        if (!split_option(line, &key, &value)) continue;
        if (!strcasecmp(key, "Host")) {
            int positive = 0, negative = 0;
            char *cursor = value, *pattern;
            while ((pattern = next_word(&cursor))) {
                if (*pattern == '!') { if (glob_match(pattern + 1, c->alias)) negative = 1; }
                else if (glob_match(pattern, c->alias)) positive = 1;
            }
            active = positive && !negative;
        } else if (!strcasecmp(key, "Match")) active = 0;   // not supported: never matches (as lg2)
        else if (active && strcasecmp(key, "Include")) apply_option(c, key, value, 0);
    }
    fclose(file);
}

// %d %h %n %p %r %u %% and a leading ~ in IdentityFile.
static char *expand_tokens(Ssh *c, const char *path, int relative_to_ssh_dir) {
    char out[4096]; size_t n = 0;
    const char *s = path;
    if (s[0] == '~' && (s[1] == '/' || !s[1])) { n = (size_t)snprintf(out, sizeof out, "%s", c->io->home); s++; }
    else if (relative_to_ssh_dir && s[0] != '/' && s[0] != '%') n = (size_t)snprintf(out, sizeof out, "%s/.ssh/", c->io->home);
    char port[16]; snprintf(port, sizeof port, "%d", c->port);
    for (; *s && n < sizeof out - 1; s++) {
        const char *insert = NULL;
        if (*s == '%' && s[1]) {
            switch (*++s) {
            case 'd': insert = c->io->home; break;
            case 'h': insert = c->hostname; break;
            case 'n': insert = c->alias; break;
            case 'p': insert = port; break;
            case 'r': insert = c->user; break;
            case 'u': insert = c->io->user; break;
            case '%': insert = "%"; break;
            default: insert = ""; break;
            }
            n += (size_t)snprintf(out + n, sizeof out - n, "%s", insert ?: "");
            if (n >= sizeof out) n = sizeof out - 1;
        } else out[n++] = *s;
    }
    out[n] = 0;
    return strdup(out);
}

static void init_options(Ssh *c, const BerrrySshIO *io, const char *program) {
    memset(c, 0, sizeof *c);
    c->io = io; c->program = program; c->sock = -1;
    c->strict = STRICT_UNSET; c->batch = -1; c->alive_interval = -1; c->connect_timeout = -1;
    c->request_tty = TTY_UNSET; c->pubkey_auth = c->password_auth = c->kbd_auth = -1;
    c->password_prompts = -1; c->escape = -2;
}

// After the command line: parse `[user@]host`, read the config, fill defaults.
static void resolve(Ssh *c, const char *destination) {
    const char *at = strrchr(destination, '@');
    if (at) {
        if (!c->user) c->user = strndup(destination, (size_t)(at - destination));
        destination = at + 1;
    }
    free(c->alias);
    c->alias = strdup(destination);
    int command_line_ids = c->identity_count;
    if (c->config_file) {
        char *path = expand_home(c, c->config_file);
        read_config(c, path, 1);
        free(path);
    }
    else {
        char path[4096];
        snprintf(path, sizeof path, "%s/.ssh/config", c->io->home);
        read_config(c, path, 0);
    }
    if (!c->hostname) c->hostname = strdup(c->alias);
    else {
        char *h = strdup(c->hostname), out[1024]; size_t n = 0;   // %h in HostName = the alias
        for (const char *s = h; *s && n < sizeof out - 1; s++) {
            if (s[0] == '%' && s[1] == 'h') { n += (size_t)snprintf(out + n, sizeof out - n, "%s", c->alias); s++; if (n >= sizeof out) n = sizeof out - 1; }
            else if (s[0] == '%' && s[1] == '%') { out[n++] = '%'; s++; }
            else out[n++] = *s;
        }
        out[n] = 0; free(c->hostname); c->hostname = strdup(out); free(h);
    }
    if (!c->port) c->port = 22;
    if (!c->user) c->user = strdup(c->io->user && *c->io->user ? c->io->user : "mobile");
    for (int i = 0; i < c->identity_count; i++) {
        char *expanded = expand_tokens(c, c->identities[i], i >= command_line_ids);
        free(c->identities[i]); c->identities[i] = expanded;
    }
    c->identities_from_command_line = command_line_ids;
    if (!c->known_count) {
        char path[4096];
        snprintf(path, sizeof path, "%s/.ssh/known_hosts", c->io->home);
        add_list(c->known_files, &c->known_count, path);
    } else for (int i = 0; i < c->known_count; i++) {
        char *expanded = expand_tokens(c, c->known_files[i], 0);
        free(c->known_files[i]); c->known_files[i] = expanded;
    }
    if (c->strict == STRICT_UNSET) c->strict = STRICT_ASK;
    if (c->batch < 0) c->batch = 0;
    // A prompt needs the human terminal; without one, fail instead of waiting.
    if (!c->io->input_terminal) c->batch = 1;
    if (c->alive_interval < 0) c->alive_interval = 30;   // mobile NATs drop idle flows
    if (c->connect_timeout <= 0) c->connect_timeout = 30;
    if (c->password_prompts < 0) c->password_prompts = 3;
    if (c->escape == -2) c->escape = '~';
}

static void free_options(Ssh *c) {
    free(c->alias); free(c->hostname); free(c->user); free(c->config_file);
    for (int i = 0; i < c->identity_count; i++) free(c->identities[i]);
    for (int i = 0; i < c->known_count; i++) free(c->known_files[i]);
}

// ---- terminal prompts ---------------------------------------------------------

// Reads one line from the human terminal in raw mode (no echo unless `echo`).
// Returns the length, or -1 when given up (Ctrl-C, Ctrl-D, cancel).
static int read_line(Ssh *c, const char *prompt, int echo, char *buffer, size_t size) {
    if (!c->io->input_terminal || c->batch) return -1;
    int was_raw = c->raw;
    set_raw(c, 1);
    say(c, "%s", prompt);
    size_t n = 0;
    int result = -1;
    for (;;) {
        if (cancelled(c)) break;
        struct pollfd p = {.fd = c->io->input, .events = POLLIN};
        if (poll(&p, 1, 500) <= 0) continue;
        unsigned char chunk[256];
        ssize_t got = read(c->io->input, chunk, sizeof chunk);
        if (got < 0 && (errno == EINTR || errno == EAGAIN)) continue;
        if (got <= 0) break;
        int done = 0;
        for (ssize_t i = 0; i < got && !done; i++) {
            unsigned char b = chunk[i];
            if (b == '\r' || b == '\n') { result = (int)n; done = 1; }
            else if (b == 3 || (b == 4 && !n)) { done = 1; }
            else if (b == 127 || b == 8) { if (n) { n--; if (echo) say(c, "\b \b"); } }
            else if (b == 21) { if (echo) while (n) { say(c, "\b \b"); n--; } n = 0; }
            else if (n + 1 < size) { buffer[n++] = (char)b; if (echo) write_all(c->io->error, (char *)&b, 1); }
        }
        if (done) break;
    }
    buffer[result >= 0 ? (size_t)result : 0] = 0;
    say(c, "\n");
    if (!was_raw) set_raw(c, 0);
    if (result < 0) c->aborted = 1;
    return result;
}

// ---- base64 -------------------------------------------------------------------

static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static void base64_encode(const unsigned char *in, size_t length, int pad, char *out, size_t size) {
    size_t o = 0;
    for (size_t i = 0; i < length && o + 5 < size; i += 3) {
        uint32_t v = (uint32_t)in[i] << 16 | (i + 1 < length ? (uint32_t)in[i + 1] << 8 : 0) | (i + 2 < length ? in[i + 2] : 0);
        out[o++] = B64[v >> 18 & 63]; out[o++] = B64[v >> 12 & 63];
        if (i + 1 < length) out[o++] = B64[v >> 6 & 63]; else if (pad) out[o++] = '=';
        if (i + 2 < length) out[o++] = B64[v & 63]; else if (pad) out[o++] = '=';
    }
    out[o] = 0;
}

// Returns the decoded length, or -1 on a character that is not base64.
static long base64_decode(const char *in, size_t length, unsigned char *out, size_t size) {
    uint32_t v = 0; int bits = 0; size_t o = 0;
    for (size_t i = 0; i < length; i++) {
        char ch = in[i];
        if (ch == '=' ) break;
        if (ch == '\n' || ch == '\r' || ch == ' ' || ch == '\t') continue;
        const char *p = strchr(B64, ch);
        if (!p || !ch) return -1;
        v = v << 6 | (uint32_t)(p - B64); bits += 6;
        if (bits >= 8) { bits -= 8; if (o < size) out[o++] = (unsigned char)(v >> bits); else return -1; }
    }
    return (long)o;
}

// ---- known_hosts ----------------------------------------------------------------

typedef struct { int libssh2_type; int knownhost_type; const char *name, *label; } KeyType;
static const KeyType KEY_TYPES[] = {
    {LIBSSH2_HOSTKEY_TYPE_ED25519, LIBSSH2_KNOWNHOST_KEY_ED25519, "ssh-ed25519", "ED25519"},
    {LIBSSH2_HOSTKEY_TYPE_ECDSA_256, LIBSSH2_KNOWNHOST_KEY_ECDSA_256, "ecdsa-sha2-nistp256", "ECDSA"},
    {LIBSSH2_HOSTKEY_TYPE_ECDSA_384, LIBSSH2_KNOWNHOST_KEY_ECDSA_384, "ecdsa-sha2-nistp384", "ECDSA"},
    {LIBSSH2_HOSTKEY_TYPE_ECDSA_521, LIBSSH2_KNOWNHOST_KEY_ECDSA_521, "ecdsa-sha2-nistp521", "ECDSA"},
    {LIBSSH2_HOSTKEY_TYPE_RSA, LIBSSH2_KNOWNHOST_KEY_SSHRSA, "ssh-rsa", "RSA"},
    {LIBSSH2_HOSTKEY_TYPE_DSS, LIBSSH2_KNOWNHOST_KEY_SSHDSS, "ssh-dss", "DSA"},
};
#define KEY_TYPE_COUNT (sizeof KEY_TYPES / sizeof *KEY_TYPES)

static const KeyType *key_type_for_host(int type) {
    for (size_t i = 0; i < KEY_TYPE_COUNT; i++) if (KEY_TYPES[i].libssh2_type == type) return &KEY_TYPES[i];
    return NULL;
}
static const KeyType *key_type_named(const char *name) {
    for (size_t i = 0; i < KEY_TYPE_COUNT; i++) if (!strcmp(KEY_TYPES[i].name, name)) return &KEY_TYPES[i];
    return NULL;
}

typedef struct {
    LIBSSH2_KNOWNHOSTS *hosts;
    unsigned char revoked[8][2048]; size_t revoked_length[8]; int revoked_count;
} KnownHosts;

// libssh2's readfile gives up at the first line it cannot store, so lines go
// in one at a time and anything it would mis-store is skipped (as lg2 does):
// markers, unsupported key types, keys whose blob is not of the named type.
static void load_known_hosts(Ssh *c, KnownHosts *known) {
    for (int f = 0; f < c->known_count; f++) {
        if (!strcmp(c->known_files[f], "none")) continue;
        char buffer[4096];
        FILE *file = fopen(real_path(c, c->known_files[f], buffer, sizeof buffer), "r");
        if (!file) continue;
        char line[16384];
        while (fgets(line, sizeof line, file)) {
            char copy[16384];
            snprintf(copy, sizeof copy, "%s", line);
            char *cursor = copy, *first = next_word(&cursor);
            if (!first || *first == '#') continue;
            int revoked = 0;
            if (*first == '@') {
                if (strcmp(first, "@revoked")) continue;   // @cert-authority: no host certificates in libssh2
                revoked = 1;
                if (!next_word(&cursor)) continue;
            }
            char *type = next_word(&cursor), *key = next_word(&cursor);
            if (!type || !key) continue;
            const KeyType *kt = key_type_named(type);
            if (!kt) continue;
            unsigned char blob[2048];
            long length = base64_decode(key, strlen(key), blob, sizeof blob);
            size_t tl = strlen(type);
            if (length < (long)(4 + tl) || ((uint32_t)blob[0] << 24 | (uint32_t)blob[1] << 16 | (uint32_t)blob[2] << 8 | blob[3]) != tl ||
                memcmp(blob + 4, type, tl)) continue;
            if (revoked) {
                if (known->revoked_count < 8) {
                    memcpy(known->revoked[known->revoked_count], blob, (size_t)length);
                    known->revoked_length[known->revoked_count++] = (size_t)length;
                }
                continue;
            }
            // libssh2 drops the line's last byte, taking it for the newline:
            // without one (a last line), the key's final base64 byte would go.
            size_t n = strlen(line);
            while (n && (line[n - 1] == '\n' || line[n - 1] == '\r')) n--;
            if (n + 1 >= sizeof line) continue;
            line[n++] = '\n';
            line[n] = 0;
            F(libssh2_knownhost_readline)(known->hosts, line, n, LIBSSH2_KNOWNHOST_FILE_OPENSSH);
        }
        fclose(file);
    }
}

static int known_check(KnownHosts *known, Ssh *c, const char *key, size_t length, const KeyType *kt) {
    struct libssh2_knownhost *entry = NULL;
    return F(libssh2_knownhost_checkp)(known->hosts, c->hostname, c->port, key, length,
                                      LIBSSH2_KNOWNHOST_TYPE_PLAIN | LIBSSH2_KNOWNHOST_KEYENC_RAW | kt->knownhost_type, &entry);
}

// OpenSSH asks for the host key types it already knows first; otherwise a
// host known by its ECDSA key would look new when the server prefers Ed25519.
static void prefer_known_types(Ssh *c, KnownHosts *known) {
    char known_names[512] = "", other[512] = "";
    for (size_t i = 0; i < KEY_TYPE_COUNT; i++) {
        const KeyType *kt = &KEY_TYPES[i];
        const char *names = kt->libssh2_type == LIBSSH2_HOSTKEY_TYPE_RSA ? "rsa-sha2-512,rsa-sha2-256,ssh-rsa" : kt->name;
        if (kt->libssh2_type == LIBSSH2_HOSTKEY_TYPE_DSS) continue;
        char probe = 0;   // any key of this type for this host: MISMATCH
        char *list = known_check(known, c, &probe, 1, kt) == LIBSSH2_KNOWNHOST_CHECK_MISMATCH ? known_names : other;
        size_t n = strlen(list);
        snprintf(list + n, 512 - n, "%s%s", n ? "," : "", names);
    }
    if (!known_names[0]) return;
    char prefs[1024];
    snprintf(prefs, sizeof prefs, "%s%s%s", known_names, other[0] ? "," : "", other);
    debug(c, "host key algorithms: %s", prefs);
    F(libssh2_session_method_pref)(c->session, LIBSSH2_METHOD_HOSTKEY, prefs);
}

static int append_known_host(Ssh *c, const KeyType *kt, const char *key, size_t length) {
    const char *path = c->known_files[0];
    if (!strcmp(path, "none")) return 0;
    char buffer[4096], directory[4096];
    const char *real = real_path(c, path, buffer, sizeof buffer);
    snprintf(directory, sizeof directory, "%s", real);
    char *slash = strrchr(directory, '/');
    if (slash && slash != directory) { *slash = 0; mkdir(directory, 0700); }
    int fd = open(real, O_WRONLY | O_APPEND | O_CREAT, 0600);
    if (fd < 0) { say(c, "Failed to add the host to the list of known hosts (%s): %s\n", path, strerror(errno)); return -1; }
    char line[8192], encoded[6000], host[1100];
    struct stat st;
    int needs_newline = 0;
    if (fstat(fd, &st) == 0 && st.st_size > 0) {
        int readable = open(real, O_RDONLY);
        char last = '\n';
        if (readable >= 0) { pread(readable, &last, 1, st.st_size - 1); close(readable); }
        needs_newline = last != '\n';
    }
    base64_encode((const unsigned char *)key, length, 1, encoded, sizeof encoded);
    if (c->port == 22) snprintf(host, sizeof host, "%s", c->hostname);
    else snprintf(host, sizeof host, "[%s]:%d", c->hostname, c->port);
    int n = snprintf(line, sizeof line, "%s%s %s %s\n", needs_newline ? "\n" : "", host, kt->name, encoded);
    int ok = write_all(fd, line, (size_t)n) == 0;
    close(fd);
    return ok ? 0 : -1;
}

static int verify_host_key(Ssh *c, KnownHosts *known) {
    size_t length = 0; int type = 0;
    const char *key = F(libssh2_session_hostkey)(c->session, &length, &type);
    const KeyType *kt = key ? key_type_for_host(type) : NULL;
    if (!kt) { say(c, "%s: unsupported host key type from %s\n", c->program, c->hostname); return -1; }
    const unsigned char *hash = (const unsigned char *)F(libssh2_hostkey_hash)(c->session, LIBSSH2_HOSTKEY_HASH_SHA256);
    char fingerprint[64] = "?";
    if (hash) base64_encode(hash, 32, 0, fingerprint, sizeof fingerprint);
    debug(c, "Server host key: %s SHA256:%s", kt->name, fingerprint);
    for (int i = 0; i < known->revoked_count; i++)
        if (known->revoked_length[i] == length && !memcmp(known->revoked[i], key, length)) {
            say(c, "Host key %s SHA256:%s revoked by file %s\n", kt->label, fingerprint, c->known_files[0]);
            return -1;
        }
    char host[1100];
    if (c->port == 22) snprintf(host, sizeof host, "%s", c->hostname);
    else snprintf(host, sizeof host, "[%s]:%d", c->hostname, c->port);
    int check = known_check(known, c, key, length, kt);
    if (check == LIBSSH2_KNOWNHOST_CHECK_MATCH) { debug(c, "Host '%s' is known and matches the %s host key.", host, kt->label); return 0; }
    if (check == LIBSSH2_KNOWNHOST_CHECK_MISMATCH) {
        say(c, "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n"
               "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n"
               "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n"
               "IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!\n"
               "Someone could be eavesdropping on you right now (man-in-the-middle attack)!\n"
               "It is also possible that a host key has just been changed.\n"
               "The fingerprint for the %s key sent by the remote host is\nSHA256:%s.\n"
               "Remove the old line for %s from %s to accept the new key.\n",
            kt->label, fingerprint, host, c->known_files[0]);
        if (c->strict == STRICT_NO) {
            say(c, "StrictHostKeyChecking=no: connecting anyway; %s is left unchanged.\n", c->known_files[0]);
            return 0;
        }
        say(c, "Host key for %s has changed and you have requested strict checking.\nHost key verification failed.\n", host);
        return -1;
    }
    // Not listed (or the file is unreadable).
    if (c->strict == STRICT_YES) {
        say(c, "No %s host key is known for %s and you have requested strict checking.\nHost key verification failed.\n", kt->label, host);
        return -1;
    }
    if (c->strict == STRICT_ASK) {
        if (c->batch) {
            say(c, "The authenticity of host '%s' can't be established.\n%s key fingerprint is SHA256:%s.\n"
                   "Host key verification failed (no terminal to ask; add -o StrictHostKeyChecking=accept-new to trust it).\n",
                host, kt->label, fingerprint);
            return -1;
        }
        say(c, "The authenticity of host '%s' can't be established.\n%s key fingerprint is SHA256:%s.\n", host, kt->label, fingerprint);
        char answer[256], expected[80];
        snprintf(expected, sizeof expected, "SHA256:%s", fingerprint);
        const char *prompt = "Are you sure you want to continue connecting (yes/no/[fingerprint])? ";
        for (;;) {
            if (read_line(c, prompt, 1, answer, sizeof answer) < 0) { say(c, "Host key verification failed.\n"); return -1; }
            if (!strcasecmp(answer, "yes") || !strcmp(answer, expected)) break;
            if (!strcasecmp(answer, "no")) { say(c, "Host key verification failed.\n"); return -1; }
            prompt = "Please type 'yes', 'no' or the fingerprint: ";
        }
    }
    if (append_known_host(c, kt, key, length) == 0 && !c->log_quiet)
        say(c, "Warning: Permanently added '%s' (%s) to the list of known hosts.\n", host, kt->label);
    return 0;
}

// ---- connection -------------------------------------------------------------

static const char *session_error(Ssh *c) {
    char *message = NULL;
    if (!c->session) return "no session";
    F(libssh2_session_last_error)(c->session, &message, NULL, 0);
    return message && *message ? message : "unknown error";
}

// Waits for the socket in the direction libssh2 is blocked on. -1 on cancel or
// on no progress for 60 s.
static int wait_socket(Ssh *c) {
    int directions = F(libssh2_session_block_directions)(c->session);
    struct pollfd p = {.fd = c->sock, .events = 0};
    if (directions & LIBSSH2_SESSION_BLOCK_INBOUND) p.events |= POLLIN;
    if (directions & LIBSSH2_SESSION_BLOCK_OUTBOUND) p.events |= POLLOUT;
    if (!p.events) p.events = POLLIN;
    for (int waited = 0; waited < 60000; waited += 250) {
        if (cancelled(c)) return -1;
        int r = poll(&p, 1, 250);
        if (r > 0 || (r < 0 && errno != EINTR)) return 0;
    }
    return -1;
}

#define GAVE_UP (-9999)
#define RETRY(c, expr) ({ int _r; \
    while ((_r = (expr)) == LIBSSH2_ERROR_EAGAIN) if (wait_socket(c) < 0) { _r = GAVE_UP; break; } _r; })
#define RETRY_POINTER(c, expr) ({ __typeof__(expr) _p; \
    while (!(_p = (expr)) && F(libssh2_session_last_errno)((c)->session) == LIBSSH2_ERROR_EAGAIN) \
        if (wait_socket(c) < 0) break; _p; })

static int connect_socket(Ssh *c) {
    char port[16];
    snprintf(port, sizeof port, "%d", c->port);
    struct addrinfo hints = {.ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM}, *list = NULL;
    int rc = getaddrinfo(c->hostname, port, &hints, &list);
    if (rc) { say(c, "%s: Could not resolve hostname %s: %s\n", c->program, c->hostname, gai_strerror(rc)); return -1; }
    int error = 0;
    for (struct addrinfo *a = list; a && c->sock < 0; a = a->ai_next) {
        int fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
        if (fd < 0) { error = errno; continue; }
        int one = 1;
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
        fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
        if (connect(fd, a->ai_addr, a->ai_addrlen) == 0) { c->sock = fd; break; }
        if (errno != EINPROGRESS) { error = errno; close(fd); continue; }
        int done = 0;
        for (int waited = 0; waited < c->connect_timeout * 1000 && !done; waited += 250) {
            if (cancelled(c)) { close(fd); freeaddrinfo(list); return -1; }
            struct pollfd p = {.fd = fd, .events = POLLOUT};
            if (poll(&p, 1, 250) > 0) done = 1;
        }
        int so_error = done ? 0 : ETIMEDOUT;
        socklen_t len = sizeof so_error;
        if (done) getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_error, &len);
        if (so_error) { error = so_error; close(fd); continue; }
        c->sock = fd;
    }
    freeaddrinfo(list);
    if (c->sock < 0) {
        say(c, "%s: connect to host %s port %d: %s\n", c->program, c->hostname, c->port, strerror(error ? error : ECONNREFUSED));
        return -1;
    }
    debug(c, "Connected to %s port %d.", c->hostname, c->port);
    return 0;
}

// Is this private key file encrypted? (OpenSSH format or PEM.)
static int key_is_encrypted(Ssh *c, const char *path) {
    char buffer[4096];
    FILE *file = fopen(real_path(c, path, buffer, sizeof buffer), "r");
    if (!file) return 0;
    char text[16384]; size_t n = fread(text, 1, sizeof text - 1, file); text[n] = 0;
    fclose(file);
    if (strstr(text, "ENCRYPTED")) return 1;
    const char *begin = strstr(text, "-----BEGIN OPENSSH PRIVATE KEY-----");
    if (!begin) return 0;
    begin = strchr(begin, '\n');
    const char *end = begin ? strstr(begin, "-----END") : NULL;
    if (!end) return 0;
    unsigned char blob[12288];
    long length = base64_decode(begin, (size_t)(end - begin), blob, sizeof blob);
    if (length < 19 || memcmp(blob, "openssh-key-v1", 15)) return 0;
    uint32_t cl = (uint32_t)blob[15] << 24 | (uint32_t)blob[16] << 16 | (uint32_t)blob[17] << 8 | blob[18];
    return !(cl == 4 && length >= 23 && !memcmp(blob + 19, "none", 4));
}

static int try_key(Ssh *c, const char *path) {
    char buffer[4096], public_path[4200], public_buffer[4200];
    const char *real = real_path(c, path, buffer, sizeof buffer);
    if (access(real, R_OK) != 0) {
        if (c->identities_from_command_line) say(c, "Warning: Identity file %s not accessible: %s.\n", path, strerror(errno));
        else debug(c, "no identity file %s", path);
        return 0;
    }
    snprintf(public_path, sizeof public_path, "%s.pub", path);
    const char *public_real = real_path(c, public_path, public_buffer, sizeof public_buffer);
    if (access(public_real, R_OK) != 0) public_real = NULL;   // derived from the private key
    char passphrase[512] = "";
    int encrypted = key_is_encrypted(c, path);
    if (encrypted) {
        char prompt[4300];
        snprintf(prompt, sizeof prompt, "Enter passphrase for key '%s': ", path);
        if (c->batch || read_line(c, prompt, 0, passphrase, sizeof passphrase) < 0) {
            debug(c, "skipping encrypted key %s (no terminal)", path);
            c->aborted = 0;
            return 0;
        }
    }
    debug(c, "Offering public key: %s", path);
    int rc = RETRY(c, F(libssh2_userauth_publickey_fromfile_ex)(c->session, c->user, (unsigned)strlen(c->user),
                                                              public_real, real, encrypted ? passphrase : NULL));
    memset(passphrase, 0, sizeof passphrase);
    if (rc == 0) { debug(c, "Authenticated with %s", path); return 1; }
    if (rc == GAVE_UP) return -1;
    if (rc == LIBSSH2_ERROR_FILE) say(c, "Load key \"%s\": %s\n", path, session_error(c));
    else debug(c, "key %s refused: %s", path, session_error(c));
    return 0;
}

static void keyboard_callback(const char *name, int name_length, const char *instruction, int instruction_length,
                              int count, const LIBSSH2_USERAUTH_KBDINT_PROMPT *prompts,
                              LIBSSH2_USERAUTH_KBDINT_RESPONSE *responses, void **abstract) {
    Ssh *c = *abstract;
    if (name_length > 0) say(c, "%.*s\n", name_length, name);
    if (instruction_length > 0) say(c, "%.*s\n", instruction_length, instruction);
    for (int i = 0; i < count; i++) {
        char prompt[1024], answer[1024] = "";
        snprintf(prompt, sizeof prompt, "%.*s", (int)prompts[i].length, (const char *)prompts[i].text);
        if (c->aborted || read_line(c, prompt, prompts[i].echo, answer, sizeof answer) < 0) answer[0] = 0;
        responses[i].text = strdup(answer);
        responses[i].length = (unsigned)strlen(answer);
        memset(answer, 0, sizeof answer);
    }
}

static int authenticate(Ssh *c) {
    char *methods = RETRY_POINTER(c, F(libssh2_userauth_list)(c->session, c->user, (unsigned)strlen(c->user)));
    if (!methods) {
        if (F(libssh2_userauth_authenticated)(c->session)) return 0;
        say(c, "%s: %s\n", c->program, session_error(c));
        return -1;
    }
    char list[256];
    snprintf(list, sizeof list, "%s", methods);
    debug(c, "Authentications that can continue: %s", list);
    if (strstr(list, "publickey") && c->pubkey_auth != 0) {
        if (c->identity_count) {
            for (int i = 0; i < c->identity_count; i++) {
                int r = try_key(c, c->identities[i]);
                if (r) return r > 0 ? 0 : -1;
            }
        } else {
            static const char *defaults[] = {"id_ed25519", "id_ecdsa", "id_rsa"};
            for (int i = 0; i < 3; i++) {
                char path[4096];
                snprintf(path, sizeof path, "%s/.ssh/%s", c->io->home, defaults[i]);
                int r = try_key(c, path);
                if (r) return r > 0 ? 0 : -1;
            }
        }
    }
    if (cancelled(c)) return -1;
    if (strstr(list, "keyboard-interactive") && c->kbd_auth != 0 && !c->batch) {
        for (int attempt = 0; attempt < c->password_prompts && !c->aborted; attempt++) {
            int rc = RETRY(c, F(libssh2_userauth_keyboard_interactive_ex)(c->session, c->user, (unsigned)strlen(c->user), keyboard_callback));
            if (rc == 0) return 0;
            if (rc == GAVE_UP) return -1;
            if (!c->aborted) say(c, "Permission denied, please try again.\n");
        }
    }
    if (strstr(list, "password") && c->password_auth != 0 && !c->batch && !c->aborted) {
        char prompt[1200];
        snprintf(prompt, sizeof prompt, "%s@%s's password: ", c->user, c->hostname);
        for (int attempt = 0; attempt < c->password_prompts; attempt++) {
            char password[1024];
            if (read_line(c, prompt, 0, password, sizeof password) < 0) break;
            int rc = RETRY(c, F(libssh2_userauth_password_ex)(c->session, c->user, (unsigned)strlen(c->user),
                                                           password, (unsigned)strlen(password), NULL));
            memset(password, 0, sizeof password);
            if (rc == 0) return 0;
            if (rc == GAVE_UP) return -1;
            if (attempt + 1 < c->password_prompts) say(c, "Permission denied, please try again.\n");
        }
    }
    if (!c->aborted && !cancelled(c)) {
        say(c, "%s@%s: Permission denied (%s).\n", c->user, c->hostname, list);
        if (!c->identity_count && strstr(list, "publickey")) {
            char path[4096];
            snprintf(path, sizeof path, "%s/.ssh/id_ed25519", c->io->home);
            char buffer[4096];
            if (access(real_path(c, path, buffer, sizeof buffer), R_OK) != 0)
                say(c, "No key in %s/.ssh: create one with `ssh-keygen -t ed25519` and add the .pub to the server.\n", c->io->home);
        }
    }
    return -1;
}

// Connect, handshake, check the host key, log in. 0 or -1 (already reported).
static int open_session(Ssh *c) {
    if (connect_socket(c) < 0) return -1;
    c->session = F(libssh2_session_init_ex)(NULL, NULL, NULL, c);
    if (!c->session) { say(c, "%s: cannot create a session\n", c->program); return -1; }
    F(libssh2_session_set_blocking)(c->session, 0);
    KnownHosts known = {.hosts = F(libssh2_knownhost_init)(c->session)};
    if (!known.hosts) { say(c, "%s: cannot read known hosts\n", c->program); return -1; }
    load_known_hosts(c, &known);
    prefer_known_types(c, &known);
    int rc = RETRY(c, F(libssh2_session_handshake)(c->session, c->sock));
    if (rc) {
        if (rc == GAVE_UP && !cancelled(c)) say(c, "%s: handshake with %s timed out\n", c->program, c->hostname);
        else if (rc != GAVE_UP) say(c, "%s: handshake with %s port %d failed: %s\n", c->program, c->hostname, c->port, session_error(c));
        F(libssh2_knownhost_free)(known.hosts);
        return -1;
    }
    rc = verify_host_key(c, &known);
    F(libssh2_knownhost_free)(known.hosts);
    if (rc) return -1;
    if (c->alive_interval > 0) F(libssh2_keepalive_config)(c->session, 1, (unsigned)c->alive_interval);
    return authenticate(c);
}

static void close_session(Ssh *c) {
    if (c->session) {
        F(libssh2_session_set_blocking)(c->session, 0);
        for (int i = 0; i < 20 && F(libssh2_session_disconnect_ex)(c->session, SSH_DISCONNECT_BY_APPLICATION, "bye", "") == LIBSSH2_ERROR_EAGAIN; i++) {
            struct pollfd p = {.fd = c->sock, .events = POLLOUT};
            poll(&p, 1, 50);
        }
        F(libssh2_session_free)(c->session);
        c->session = NULL;
    }
    if (c->sock >= 0) { close(c->sock); c->sock = -1; }
}

// ---- ssh ------------------------------------------------------------------------

static void ssh_usage(Ssh *c) {
    say(c, "usage: ssh [-46nqTtVv] [-e escape_char] [-F configfile] [-i identity_file]\n"
           "           [-l login_name] [-o option] [-p port] destination [command ...]\n");
}

static int is_option_with_argument(char ch) { return ch && strchr("bcDEeFIiJLlmOoPpQRSWw", ch) != NULL; }

static int run_shell(Ssh *c, const char *command, int want_tty, int no_stdin) {
    LIBSSH2_CHANNEL *channel = RETRY_POINTER(c, F(libssh2_channel_open_ex)(c->session, "session", 7,
                                             LIBSSH2_CHANNEL_WINDOW_DEFAULT, LIBSSH2_CHANNEL_PACKET_DEFAULT, NULL, 0));
    if (!channel) { if (!cancelled(c)) say(c, "%s: cannot open a channel: %s\n", c->program, session_error(c)); return 255; }
    if (c->io->lang && *c->io->lang)
        RETRY(c, F(libssh2_channel_setenv_ex)(channel, "LANG", 4, c->io->lang, (unsigned)strlen(c->io->lang)));   // refused by many servers: fine
    int columns = 80, rows = 24;
    if (c->io->size) c->io->size(c->io->context, &columns, &rows);
    if (want_tty) {
        const char *term = c->io->term && *c->io->term && strcmp(c->io->term, "dumb") ? c->io->term : "xterm-256color";
        int rc = RETRY(c, F(libssh2_channel_request_pty_ex)(channel, term, (unsigned)strlen(term), NULL, 0, columns, rows, 0, 0));
        if (rc) { say(c, "PTY allocation request failed: %s\n", session_error(c)); want_tty = 0; }
    }
    int rc = command ? RETRY(c, F(libssh2_channel_process_startup)(channel, "exec", 4, command, (unsigned)strlen(command)))
                     : RETRY(c, F(libssh2_channel_process_startup)(channel, "shell", 5, NULL, 0));
    if (rc) {
        if (rc != GAVE_UP) say(c, "%s: %s request failed: %s\n", c->program, command ? "exec" : "shell", session_error(c));
        F(libssh2_channel_free)(channel);
        return 255;
    }
    int interactive = want_tty && c->io->input_terminal;
    if (interactive) set_raw(c, 1);

    int input_open = !no_stdin, eof_pending = no_stdin, eof_sent = 0, size_pending = 0, local_close = 0;
    char pending[16384]; size_t pending_length = 0, pending_offset = 0;
    int line_start = 1, escape_pending = 0;
    int status = -1, failed = 0;
    char buffer[32768];
    for (;;) {
        // Remote output, both streams, until libssh2 has nothing buffered.
        for (int stream = 0; stream < 2 && !failed; stream++) {
            for (;;) {
                ssize_t n = F(libssh2_channel_read_ex)(channel, stream, buffer, sizeof buffer);
                if (n > 0) {
                    if (write_all(stream ? c->io->error : c->io->output, buffer, (size_t)n) < 0) { failed = 1; break; }
                    continue;
                }
                if (n < 0 && n != LIBSSH2_ERROR_EAGAIN) {
                    if (!cancelled(c)) say(c, "%s: read failed: %s\n", c->program, session_error(c));
                    failed = 1;
                }
                break;
            }
        }
        if (failed || F(libssh2_channel_eof)(channel)) break;
        if (local_close || cancelled(c)) break;
        // Typed input to the remote.
        while (pending_offset < pending_length) {
            ssize_t n = F(libssh2_channel_write_ex)(channel, 0, pending + pending_offset, pending_length - pending_offset);
            if (n == LIBSSH2_ERROR_EAGAIN) break;
            if (n < 0) { say(c, "%s: write failed: %s\n", c->program, session_error(c)); failed = 1; break; }
            pending_offset += (size_t)n;
        }
        if (failed) break;
        if (pending_offset == pending_length) pending_offset = pending_length = 0;
        if (eof_pending && !eof_sent && !pending_length) {
            int r = F(libssh2_channel_send_eof)(channel);
            if (r == 0) eof_sent = 1; else if (r != LIBSSH2_ERROR_EAGAIN) eof_sent = 1;
        }
        if (size_pending && want_tty) {
            int r = F(libssh2_channel_request_pty_size_ex)(channel, columns, rows, 0, 0);
            if (r != LIBSSH2_ERROR_EAGAIN) size_pending = 0;
        }
        int timeout = -1;
        if (c->alive_interval > 0) {
            int next = 0;
            int r = F(libssh2_keepalive_send)(c->session, &next);
            if (r && r != LIBSSH2_ERROR_EAGAIN) { say(c, "%s: connection to %s lost: %s\n", c->program, c->hostname, session_error(c)); failed = 1; break; }
            timeout = (next > 0 ? next : 1) * 1000;
        }
        if (!input_open && (timeout < 0 || timeout > 1000)) timeout = 1000;   // cancel checks once stdin is gone
        if (size_pending || (eof_pending && !eof_sent)) timeout = 50;

        struct pollfd fds[3];
        // A full channel window blocks inbound (the window adjust), so typed
        // input waits on POLLIN, not on a socket that is always writable.
        int count = 0, socket_index, input_index = -1, wake_index = -1;
        int directions = F(libssh2_session_block_directions)(c->session);
        fds[count] = (struct pollfd){.fd = c->sock, .events = POLLIN | (directions & LIBSSH2_SESSION_BLOCK_OUTBOUND ? POLLOUT : 0)};
        socket_index = count++;
        if (input_open && !pending_length) { fds[count] = (struct pollfd){.fd = c->io->input, .events = POLLIN}; input_index = count++; }
        if (c->io->wake >= 0 && want_tty) { fds[count] = (struct pollfd){.fd = c->io->wake, .events = POLLIN}; wake_index = count++; }
        int r = poll(fds, (nfds_t)count, timeout);
        if (r < 0 && errno != EINTR) { failed = 1; break; }
        if (r <= 0) continue;
        (void)socket_index;
        if (wake_index >= 0 && fds[wake_index].revents) {
            char drain[64];
            while (read(c->io->wake, drain, sizeof drain) > 0) {}
            int new_columns = columns, new_rows = rows;
            if (c->io->size) c->io->size(c->io->context, &new_columns, &new_rows);
            if (new_columns != columns || new_rows != rows) { columns = new_columns; rows = new_rows; size_pending = 1; }
        }
        if (input_index >= 0 && fds[input_index].revents) {
            unsigned char chunk[8192];
            ssize_t n = read(c->io->input, chunk, sizeof chunk);
            if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            if (n <= 0) {
                input_open = 0;
                // The human terminal only closes stdin when the job is cancelled.
                if (interactive || cancelled(c)) { local_close = 1; continue; }
                eof_pending = 1;
                continue;
            }
            for (ssize_t i = 0; i < n; i++) {
                unsigned char b = chunk[i];
                if (interactive && c->escape >= 0) {
                    if (escape_pending) {
                        escape_pending = 0;
                        if (b == '.') { local_close = 1; break; }
                        if (b == '?') {
                            say(c, "\r\nSupported escape sequences:\r\n %c.  - terminate connection\r\n %c?  - this message\r\n"
                                   " %c%c  - send the escape character\r\n(Escapes are only recognized after a newline.)\r\n",
                                c->escape, c->escape, c->escape, c->escape);
                            continue;
                        }
                        if (b != c->escape) pending[pending_length++] = (char)c->escape;
                    } else if (line_start && b == c->escape) { escape_pending = 1; continue; }
                    line_start = b == '\r' || b == '\n';
                }
                if (pending_length < sizeof pending) pending[pending_length++] = (char)b;
            }
        }
    }
    if (interactive) set_raw(c, 0);
    if (!failed && !local_close && !cancelled(c)) {
        // Remote EOF: drain anything left, then collect the exit status.
        RETRY(c, F(libssh2_channel_close)(channel));
        RETRY(c, F(libssh2_channel_wait_closed)(channel));
        status = F(libssh2_channel_get_exit_status)(channel);
        char *signal_name = NULL; size_t signal_length = 0;
        F(libssh2_channel_get_exit_signal)(channel, &signal_name, &signal_length, NULL, NULL, NULL, NULL);
        if (signal_name) {
            debug(c, "remote command killed by signal %s", signal_name);
            F(libssh2_free)(c->session, signal_name);
            status = 255;
        }
    } else if (local_close && !cancelled(c)) {
        F(libssh2_channel_close)(channel);
        status = 255;
    }
    F(libssh2_channel_free)(channel);
    if (interactive && !c->quiet && !cancelled(c)) say(c, "Connection to %s closed.\n", c->hostname);
    if (cancelled(c)) return 130;
    if (failed || status < 0) return 255;
    return status & 255;
}

int berrry_ssh_run(int argc, char **argv, const BerrrySshIO *io) {
    Ssh options, *c = &options;
    init_options(c, io, "ssh");
    int force_tty = 0, no_tty = 0, no_stdin = 0, i = 1, status = 255;
    char *destination = NULL, *login = NULL;
    for (;;) {
        for (; i < argc && argv[i][0] == '-' && argv[i][1]; i++) {
            if (!strcmp(argv[i], "--")) { i++; break; }
            for (const char *flag = argv[i] + 1; *flag; flag++) {
                char ch = *flag;
                const char *value = NULL;
                if (is_option_with_argument(ch)) {
                    if (flag[1]) value = flag + 1;
                    else if (i + 1 < argc) value = argv[++i];
                    else { say(c, "ssh: option requires an argument -- %c\n", ch); ssh_usage(c); goto done; }
                }
                switch (ch) {
                case '4': case '6': case 'A': case 'a': case 'C': case 'K': case 'k': case 'X': case 'x': case 'Y': case 'g': break;
                case 'n': no_stdin = 1; break;
                case 'q': c->quiet = 1; c->log_quiet = 1; break;
                case 'T': no_tty = 1; break;
                case 't': force_tty++; break;
                case 'v': c->verbose = 1; break;
                case 'V': say(c, "Berrry ssh (libssh2)\n"); status = 0; goto done;
                case 'p': c->port = atoi(value); if (c->port <= 0 || c->port > 65535) { say(c, "ssh: Bad port '%s'\n", value); goto done; } break;
                case 'l': free(login); login = strdup(value); break;
                case 'i': add_list(c->identities, &c->identity_count, value); break;
                case 'F': free(c->config_file); c->config_file = strdup(value); break;
                case 'e': c->escape = !strcmp(value, "none") ? -1 : (value[0] == '^' && value[1]) ? (value[1] & 31) : (unsigned char)value[0]; break;
                case 'o': {
                    char copy[4096], *key, *v;
                    snprintf(copy, sizeof copy, "%s", value);
                    if (!split_option(copy, &key, &v) || apply_option(c, key, v, 1) < 0) { say(c, "ssh: bad option: %s\n", value); goto done; }
                    break;
                }
                case 'E': break;   // log file: messages always go to stderr
                case 'L': case 'R': case 'D': case 'J': case 'W': case 'w': case 'S': case 'O': case 'Q': case 'I': case 'b': case 'c': case 'm': case 'P':
                    say(c, "ssh: -%c is not supported here (no forwarding, jump hosts or multiplexing)\n", ch); goto done;
                default: say(c, "ssh: unknown option -- %c\n", ch); ssh_usage(c); goto done;
                }
                if (value) break;
            }
        }
        if (destination || i >= argc) break;
        destination = argv[i++];
        // OpenSSH also takes options right after the destination.
        if (i < argc && argv[i][0] == '-' && argv[i][1] && strcmp(argv[i], "--")) continue;
        break;
    }
    if (!destination) { ssh_usage(c); goto done; }
    if (login && !strchr(destination, '@')) c->user = strdup(login);
    char dest[1024];
    snprintf(dest, sizeof dest, "%s", destination);
    if (!strncmp(dest, "ssh://", 6)) {   // ssh://[user@]host[:port]
        memmove(dest, dest + 6, strlen(dest + 6) + 1);
        char *slash = strchr(dest, '/'); if (slash) *slash = 0;
        char *colon = strrchr(dest, ':');
        if (colon && !strchr(colon, ']')) { if (!c->port) c->port = atoi(colon + 1); *colon = 0; }
    }
    resolve(c, dest);
    // The command: the remaining words joined with spaces, as OpenSSH sends them.
    char *command = NULL;
    if (i < argc) {
        size_t length = 1;
        for (int k = i; k < argc; k++) length += strlen(argv[k]) + 1;
        command = calloc(length, 1);
        for (int k = i; k < argc; k++) { if (k > i) strcat(command, " "); strcat(command, argv[k]); }
    }
    int mode = c->request_tty;
    if (force_tty) mode = force_tty > 1 ? TTY_FORCE : TTY_YES;
    if (no_tty) mode = TTY_NO;
    int want_tty = mode == TTY_FORCE || (mode == TTY_YES && c->io->input_terminal) ||
                   ((mode == TTY_UNSET || mode == TTY_AUTO) && !command && c->io->input_terminal);
    if (mode == TTY_YES && !c->io->input_terminal && !c->quiet)
        say(c, "Pseudo-terminal will not be allocated because stdin is not a terminal.\n");
    debug(c, "%s -> %s@%s port %d, tty %d, batch %d", c->alias, c->user, c->hostname, c->port, want_tty, c->batch);
    if (open_session(c) == 0) status = run_shell(c, command, want_tty, no_stdin);
    else status = cancelled(c) ? 130 : 255;
    free(command);
    close_session(c);
done:
    set_raw(c, 0);
    free(login);
    free_options(c);
    return status;
}

// ---- scp (over SFTP, as OpenSSH 9's scp does by default) --------------------------

typedef struct {
    Ssh *c;
    LIBSSH2_SFTP *sftp;
    int recursive, preserve;
    int errors;
} Copy;

static const char *sftp_error(Copy *copy) {
    unsigned long code = F(libssh2_sftp_last_error)(copy->sftp);
    switch (code) {
    case LIBSSH2_FX_NO_SUCH_FILE: return "No such file or directory";
    case LIBSSH2_FX_PERMISSION_DENIED: return "Permission denied";
    case LIBSSH2_FX_FAILURE: return "Failure";
    case LIBSSH2_FX_NO_SPACE_ON_FILESYSTEM: return "No space left on device";
    case LIBSSH2_FX_FILE_ALREADY_EXISTS: return "File exists";
    case LIBSSH2_FX_NOT_A_DIRECTORY: return "Not a directory";
    default: return session_error(copy->c);
    }
}

// sftp paths are relative to the login directory: "~/x" -> "x", "" -> ".".
static void remote_path(const char *path, char *out, size_t size) {
    if (!strcmp(path, "~") || !*path) path = ".";
    else if (!strncmp(path, "~/", 2)) path += 2;
    snprintf(out, size, "%s", *path ? path : ".");
}

static int remote_stat(Copy *copy, const char *path, LIBSSH2_SFTP_ATTRIBUTES *attrs) {
    return RETRY(copy->c, F(libssh2_sftp_stat_ex)(copy->sftp, path, (unsigned)strlen(path), LIBSSH2_SFTP_STAT, attrs));
}

static const char *base_name(const char *path) {
    size_t n = strlen(path);
    while (n > 1 && path[n - 1] == '/') n--;
    static __thread char out[1024];
    snprintf(out, sizeof out, "%.*s", (int)n, path);
    char *slash = strrchr(out, '/');
    return slash && slash[1] ? slash + 1 : out;
}

static void join_path(const char *directory, const char *name, char *out, size_t size) {
    size_t n = strlen(directory);
    snprintf(out, size, "%s%s%s", directory, n && directory[n - 1] == '/' ? "" : "/", name);
}

static int upload_file(Copy *copy, const char *local, const char *remote, const struct stat *st) {
    Ssh *c = copy->c;
    char buffer[4096];
    int fd = open(real_path(c, local, buffer, sizeof buffer), O_RDONLY);
    if (fd < 0) { say(c, "scp: %s: %s\n", local, strerror(errno)); return -1; }
    long mode = copy->preserve ? (long)(st->st_mode & 0777) : 0644;
    LIBSSH2_SFTP_HANDLE *handle = RETRY_POINTER(c, F(libssh2_sftp_open_ex)(copy->sftp, remote, (unsigned)strlen(remote),
                                                LIBSSH2_FXF_WRITE | LIBSSH2_FXF_CREAT | LIBSSH2_FXF_TRUNC, mode, LIBSSH2_SFTP_OPENFILE));
    if (!handle) { say(c, "scp: %s: %s\n", remote, cancelled(c) ? "cancelled" : sftp_error(copy)); close(fd); return -1; }
    char data[32768];
    int result = 0;
    for (;;) {
        ssize_t n = read(fd, data, sizeof data);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) { say(c, "scp: %s: %s\n", local, strerror(errno)); result = -1; break; }
        if (n == 0) break;
        for (ssize_t off = 0; off < n;) {
            ssize_t w = RETRY(c, (int)F(libssh2_sftp_write)(handle, data + off, (size_t)(n - off)));
            if (w < 0) { say(c, "scp: %s: %s\n", remote, w == GAVE_UP ? "cancelled" : sftp_error(copy)); result = -1; break; }
            off += w;
        }
        if (result) break;
    }
    close(fd);
    RETRY(c, F(libssh2_sftp_close_handle)(handle));
    if (!result && copy->preserve) {
        LIBSSH2_SFTP_ATTRIBUTES attrs = {.flags = LIBSSH2_SFTP_ATTR_ACMODTIME | LIBSSH2_SFTP_ATTR_PERMISSIONS,
                                         .atime = (unsigned long)st->st_atime, .mtime = (unsigned long)st->st_mtime,
                                         .permissions = st->st_mode & 0777};
        RETRY(c, F(libssh2_sftp_stat_ex)(copy->sftp, remote, (unsigned)strlen(remote), LIBSSH2_SFTP_SETSTAT, &attrs));
    }
    return result;
}

static int upload(Copy *copy, const char *local, const char *remote) {
    Ssh *c = copy->c;
    char buffer[4096];
    struct stat st;
    if (stat(real_path(c, local, buffer, sizeof buffer), &st) != 0) { say(c, "scp: %s: %s\n", local, strerror(errno)); return -1; }
    if (!S_ISDIR(st.st_mode)) return upload_file(copy, local, remote, &st);
    if (!copy->recursive) { say(c, "scp: %s: not a regular file\n", local); return -1; }
    LIBSSH2_SFTP_ATTRIBUTES attrs;
    if (remote_stat(copy, remote, &attrs) != 0) {
        int rc = RETRY(c, F(libssh2_sftp_mkdir_ex)(copy->sftp, remote, (unsigned)strlen(remote), (long)(st.st_mode & 0777) | 0700));
        if (rc) { say(c, "scp: %s: %s\n", remote, sftp_error(copy)); return -1; }
    }
    DIR *directory = opendir(real_path(c, local, buffer, sizeof buffer));
    if (!directory) { say(c, "scp: %s: %s\n", local, strerror(errno)); return -1; }
    int result = 0;
    struct dirent *entry;
    while ((entry = readdir(directory)) && !cancelled(c)) {
        if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
        char from[4096], to[4096];
        join_path(local, entry->d_name, from, sizeof from);
        join_path(remote, entry->d_name, to, sizeof to);
        if (upload(copy, from, to)) result = -1;
    }
    closedir(directory);
    return result;
}

static int download(Copy *copy, const char *remote, const char *local) {
    Ssh *c = copy->c;
    LIBSSH2_SFTP_ATTRIBUTES attrs;
    if (remote_stat(copy, remote, &attrs) != 0) { say(c, "scp: %s: %s\n", remote, sftp_error(copy)); return -1; }
    char buffer[4096];
    const char *real = real_path(c, local, buffer, sizeof buffer);
    if (LIBSSH2_SFTP_S_ISDIR(attrs.permissions)) {
        if (!copy->recursive) { say(c, "scp: %s: not a regular file\n", remote); return -1; }
        struct stat st;
        if (stat(real, &st) != 0 && mkdir(real, 0755) != 0) { say(c, "scp: %s: %s\n", local, strerror(errno)); return -1; }
        LIBSSH2_SFTP_HANDLE *dir = RETRY_POINTER(c, F(libssh2_sftp_open_ex)(copy->sftp, remote, (unsigned)strlen(remote), 0, 0, LIBSSH2_SFTP_OPENDIR));
        if (!dir) { say(c, "scp: %s: %s\n", remote, sftp_error(copy)); return -1; }
        int result = 0;
        for (;;) {
            char name[1024];
            LIBSSH2_SFTP_ATTRIBUTES entry;
            int n = RETRY(c, F(libssh2_sftp_readdir_ex)(dir, name, sizeof name, NULL, 0, &entry));
            if (n <= 0) { if (n < 0) result = -1; break; }
            if (!strcmp(name, ".") || !strcmp(name, "..")) continue;
            char from[4096], to[4096];
            join_path(remote, name, from, sizeof from);
            join_path(local, name, to, sizeof to);
            if (download(copy, from, to)) result = -1;
        }
        RETRY(c, F(libssh2_sftp_close_handle)(dir));
        return result;
    }
    LIBSSH2_SFTP_HANDLE *handle = RETRY_POINTER(c, F(libssh2_sftp_open_ex)(copy->sftp, remote, (unsigned)strlen(remote),
                                                LIBSSH2_FXF_READ, 0, LIBSSH2_SFTP_OPENFILE));
    if (!handle) { say(c, "scp: %s: %s\n", remote, sftp_error(copy)); return -1; }
    mode_t mode = copy->preserve && (attrs.flags & LIBSSH2_SFTP_ATTR_PERMISSIONS) ? (mode_t)(attrs.permissions & 0777) : 0644;
    int fd = open(real, O_WRONLY | O_CREAT | O_TRUNC, mode);
    if (fd < 0) { say(c, "scp: %s: %s\n", local, strerror(errno)); RETRY(c, F(libssh2_sftp_close_handle)(handle)); return -1; }
    char data[32768];
    int result = 0;
    for (;;) {
        ssize_t n = F(libssh2_sftp_read)(handle, data, sizeof data);
        if (n == LIBSSH2_ERROR_EAGAIN) { if (wait_socket(c) < 0) { result = -1; break; } continue; }
        if (n < 0) { say(c, "scp: %s: %s\n", remote, sftp_error(copy)); result = -1; break; }
        if (n == 0) break;
        if (write_all(fd, data, (size_t)n) < 0) { say(c, "scp: %s: %s\n", local, strerror(errno)); result = -1; break; }
    }
    close(fd);
    RETRY(c, F(libssh2_sftp_close_handle)(handle));
    if (!result && copy->preserve && (attrs.flags & LIBSSH2_SFTP_ATTR_ACMODTIME)) {
        struct timespec times[2] = {{.tv_sec = (time_t)attrs.atime}, {.tv_sec = (time_t)attrs.mtime}};
        utimensat(AT_FDCWD, real, times, 0);
    }
    return result;
}

// `[user@]host:path` (a colon before any slash), or scp://[user@]host[:port]/path.
static int split_remote(const char *argument, char *host, size_t host_size, char *path, size_t path_size, int *port) {
    if (!strncmp(argument, "scp://", 6)) {
        const char *rest = argument + 6, *slash = strchr(rest, '/');
        snprintf(host, host_size, "%.*s", (int)(slash ? slash - rest : (long)strlen(rest)), rest);
        char *colon = strrchr(host, ':');
        if (colon) { *port = atoi(colon + 1); *colon = 0; }
        snprintf(path, path_size, "%s", slash && slash[1] ? slash + 1 : ".");
        return 1;
    }
    if (argument[0] == '/' || !strncmp(argument, "./", 2)) return 0;
    const char *colon = strchr(argument, ':'), *slash = strchr(argument, '/');
    if (!colon || colon == argument || (slash && slash < colon)) return 0;
    snprintf(host, host_size, "%.*s", (int)(colon - argument), argument);
    snprintf(path, path_size, "%s", colon + 1);
    return 1;
}

int berrry_scp_run(int argc, char **argv, const BerrrySshIO *io) {
    Ssh options, *c = &options;
    init_options(c, io, "scp");
    Copy copy = {.c = c};
    int i = 1, status = 1;
    for (; i < argc && argv[i][0] == '-' && argv[i][1]; i++) {
        if (!strcmp(argv[i], "--")) { i++; break; }
        for (const char *flag = argv[i] + 1; *flag; flag++) {
            char ch = *flag;
            const char *value = NULL;
            if (strchr("cFiJloPSDX", ch)) {
                if (flag[1]) value = flag + 1;
                else if (i + 1 < argc) value = argv[++i];
                else { say(c, "scp: option requires an argument -- %c\n", ch); goto usage; }
            }
            switch (ch) {
            case '3': case '4': case '6': case 'A': case 'C': case 'O': case 's': case 'T': break;
            case 'B': c->batch = 1; break;
            case 'p': copy.preserve = 1; break;
            case 'q': c->quiet = 1; c->log_quiet = 1; break;
            case 'r': copy.recursive = 1; break;
            case 'v': c->verbose = 1; break;
            case 'P': c->port = atoi(value); break;
            case 'i': add_list(c->identities, &c->identity_count, value); break;
            case 'F': free(c->config_file); c->config_file = strdup(value); break;
            case 'l': case 'c': break;   // bandwidth limit, cipher: ignored
            case 'o': {
                char text[4096], *key, *v;
                snprintf(text, sizeof text, "%s", value);
                if (!split_option(text, &key, &v) || apply_option(c, key, v, 1) < 0) { say(c, "scp: bad option: %s\n", value); goto done; }
                break;
            }
            default: say(c, "scp: -%c is not supported\n", ch); goto usage;
            }
            if (value) break;
        }
    }
    if (argc - i < 2) goto usage;
    {
        char host[1024], path[4096], remote_host[1024] = "";
        int url_port = 0, sources = argc - i - 1;
        const char *target = argv[argc - 1];
        int target_remote = split_remote(target, host, sizeof host, path, sizeof path, &url_port);
        int any_remote_source = 0;
        for (int k = i; k < argc - 1; k++) {
            char h[1024], p[4096]; int pp = 0;
            if (split_remote(argv[k], h, sizeof h, p, sizeof p, &pp)) {
                any_remote_source = 1;
                if (target_remote) { say(c, "scp: copies between two remote hosts are not supported\n"); goto done; }
                if (remote_host[0] && strcmp(remote_host, h)) { say(c, "scp: all remote sources must be on one host\n"); goto done; }
                snprintf(remote_host, sizeof remote_host, "%s", h);
                if (pp && !c->port) c->port = pp;
            } else if (!target_remote) { say(c, "scp: %s: local to local copies: use cp\n", argv[k]); goto done; }
        }
        if (!target_remote && !any_remote_source) { say(c, "scp: nothing remote to copy\n"); goto done; }
        if (target_remote) { snprintf(remote_host, sizeof remote_host, "%s", host); if (url_port && !c->port) c->port = url_port; }
        resolve(c, remote_host);
        if (open_session(c) != 0) { status = cancelled(c) ? 130 : 1; close_session(c); goto done; }
        copy.sftp = RETRY_POINTER(c, F(libssh2_sftp_init)(c->session));
        if (!copy.sftp) { say(c, "scp: the server has no SFTP subsystem: %s\n", session_error(c)); close_session(c); goto done; }
        int failures = 0;
        if (target_remote) {
            char destination[4096];
            remote_path(path, destination, sizeof destination);
            LIBSSH2_SFTP_ATTRIBUTES attrs;
            int is_directory = remote_stat(&copy, destination, &attrs) == 0 && LIBSSH2_SFTP_S_ISDIR(attrs.permissions);
            if (sources > 1 && !is_directory) { say(c, "scp: %s: not a directory\n", destination); failures++; }
            else for (int k = i; k < argc - 1 && !cancelled(c); k++) {
                char to[4096];
                if (is_directory) join_path(destination, base_name(argv[k]), to, sizeof to);
                else snprintf(to, sizeof to, "%s", destination);
                if (upload(&copy, argv[k], to)) failures++;
            }
        } else {
            char buffer[4096];
            struct stat st;
            int is_directory = stat(real_path(c, target, buffer, sizeof buffer), &st) == 0 && S_ISDIR(st.st_mode);
            if (sources > 1 && !is_directory) { say(c, "scp: %s: not a directory\n", target); failures++; }
            else for (int k = i; k < argc - 1 && !cancelled(c); k++) {
                char h[1024], p[4096], from[4096], to[4096]; int pp = 0;
                split_remote(argv[k], h, sizeof h, p, sizeof p, &pp);
                remote_path(p, from, sizeof from);
                if (is_directory) join_path(target, base_name(from), to, sizeof to);
                else snprintf(to, sizeof to, "%s", target);
                if (download(&copy, from, to)) failures++;
            }
        }
        RETRY(c, F(libssh2_sftp_shutdown)(copy.sftp));
        close_session(c);
        status = cancelled(c) ? 130 : failures ? 1 : 0;
    }
    goto done;
usage:
    say(c, "usage: scp [-BpqRrv] [-F ssh_config] [-i identity_file] [-o ssh_option] [-P port]\n"
           "           source ... target\n");
done:
    set_raw(c, 0);
    free_options(c);
    return status;
}
#endif
