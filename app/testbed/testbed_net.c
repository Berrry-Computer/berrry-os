/*
 * testbed_net.c — real HTTP for the headless testbed, via the `curl` binary.
 *
 * The in-app net.c implements env.http through JNI HttpURLConnection, which
 * needs the app's JavaVM — absent in a standalone process. But there's no JS
 * `fetch` to replace either: widgets call the C-side env.http, which calls
 * net_request(). So all we need headless is a real C net_request that doesn't
 * depend on the JVM. We shell out to `curl` (already in the app prefix), which
 * gives us TLS for free — raw POSIX sockets would mean reimplementing HTTPS.
 *
 * net_request runs curl SYNCHRONOUSLY (blocking) and enqueues the result; the
 * render→pump loop in testbed_main.c then dispatches it via net_pump and
 * re-renders. That matches the async contract the bridge expects (callback
 * fires from net_pump on the main thread) without needing real threads.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/wait.h>

#include "net.h"

/* ---- completed-job queue (drained by net_pump) ---- */
typedef struct NetJob {
    NetResponse resp;
    net_callback_t cb;
    void* userdata;
    struct NetJob* next;
} NetJob;

static NetJob* g_head = NULL;
static NetJob* g_tail = NULL;

static const char* g_curl = NULL;  /* resolved curl path */

void net_init(struct android_app* app) {
    (void)app;
    /* Prefer the app-prefix curl; fall back to PATH lookup via execvp. */
    if (access("/data/data/com.vibe.os/files/usr/bin/curl", X_OK) == 0)
        g_curl = "/data/data/com.vibe.os/files/usr/bin/curl";
    else
        g_curl = "curl";
}

/* Run curl with the given argv, capture stdout into *out (malloc'd, NUL-term).
 * Returns child exit status, or -1 on spawn failure. */
static int run_capture(char* const argv[], char** out, int* out_len) {
    *out = NULL;
    if (out_len) *out_len = 0;
    int pipefd[2];
    if (pipe(pipefd) != 0) return -1;
    pid_t pid = fork();
    if (pid < 0) { close(pipefd[0]); close(pipefd[1]); return -1; }
    if (pid == 0) {
        /* child: stdout -> pipe, stderr silenced */
        dup2(pipefd[1], STDOUT_FILENO);
        close(pipefd[0]);
        close(pipefd[1]);
        execvp(argv[0], argv);
        _exit(127);
    }
    /* parent: read all of stdout */
    close(pipefd[1]);
    size_t cap = 8192, len = 0;
    char* buf = (char*)malloc(cap);
    if (buf) {
        for (;;) {
            if (len + 4096 + 1 > cap) {
                cap *= 2;
                char* nb = (char*)realloc(buf, cap);
                if (!nb) { free(buf); buf = NULL; break; }
                buf = nb;
            }
            ssize_t r = read(pipefd[0], buf + len, 4096);
            if (r <= 0) break;
            len += (size_t)r;
        }
    }
    close(pipefd[0]);
    int status = 0;
    waitpid(pid, &status, 0);
    if (buf) buf[len] = '\0';
    *out = buf;
    if (out_len) *out_len = (int)len;
    return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

void net_request(const char* url, const char* method, const char* headers,
                 const char* post_body, net_callback_t cb, void* userdata) {
    /* Build argv. -w writes the status code after the body, separated by the
     * sentinel "\n<<<HTTP_STATUS>>>", so we can split body from code even when
     * the body itself ends in newlines. */
    static const char* SENT = "\n<<<HTTP_STATUS>>>";
    char wfmt[64];
    snprintf(wfmt, sizeof(wfmt), "%s%%{http_code}", SENT);

    /* generous fixed cap on header lines */
    char* argv[128];
    int n = 0;
    argv[n++] = (char*)(g_curl ? g_curl : "curl");
    argv[n++] = (char*)"-s";
    argv[n++] = (char*)"-S";
    argv[n++] = (char*)"-L";
    argv[n++] = (char*)"--max-time";
    argv[n++] = (char*)"30";
    argv[n++] = (char*)"-w";
    argv[n++] = wfmt;
    if (method && *method) {
        argv[n++] = (char*)"-X";
        argv[n++] = (char*)method;
    }

    /* Split "Key: Val\nKey2: Val2" into repeated -H args. We mutate a copy. */
    char* hdr_copy = headers ? strdup(headers) : NULL;
    if (hdr_copy) {
        char* line = hdr_copy;
        while (line && *line && n < 120) {
            char* nl = strchr(line, '\n');
            if (nl) *nl = '\0';
            if (*line) {
                argv[n++] = (char*)"-H";
                argv[n++] = line;
            }
            line = nl ? nl + 1 : NULL;
        }
    }
    if (post_body) {
        argv[n++] = (char*)"--data-binary";
        argv[n++] = (char*)post_body;
    }
    argv[n++] = (char*)url;
    argv[n] = NULL;

    char* raw = NULL;
    int raw_len = 0;
    int rc = run_capture(argv, &raw, &raw_len);
    free(hdr_copy);

    NetJob* job = (NetJob*)calloc(1, sizeof(NetJob));
    job->cb = cb;
    job->userdata = userdata;

    if (rc != 0 || !raw) {
        job->resp.status = 0;
        job->resp.error = strdup(rc == 127 ? "curl not found"
                                           : "http request failed");
        job->resp.body = NULL;
        job->resp.body_len = 0;
    } else {
        /* split off the trailing "\n<<<HTTP_STATUS>>>NNN" */
        int status = 0;
        char* mark = NULL;
        size_t sentlen = strlen(SENT);
        /* search backwards for the sentinel */
        for (int i = raw_len - (int)sentlen; i >= 0; i--) {
            if (memcmp(raw + i, SENT, sentlen) == 0) { mark = raw + i; break; }
        }
        if (mark) {
            status = atoi(mark + sentlen);
            *mark = '\0';
            job->resp.body_len = (int)(mark - raw);
        } else {
            job->resp.body_len = raw_len;
        }
        job->resp.status = status;
        job->resp.body = raw;   /* hand ownership to the job */
        job->resp.error = (status == 0) ? strdup("no status from curl") : NULL;
        raw = NULL;
    }
    free(raw);

    if (g_tail) g_tail->next = job; else g_head = job;
    g_tail = job;
}

int net_pump(void) {
    int dispatched = 0;
    NetJob* job = g_head;
    g_head = g_tail = NULL;   /* detach the whole queue first (callbacks may enqueue more) */
    while (job) {
        NetJob* next = job->next;
        if (job->cb) job->cb(&job->resp, job->userdata);
        free(job->resp.body);
        free(job->resp.error);
        free(job);
        dispatched++;
        job = next;
    }
    return dispatched;
}

void net_destroy(void) {
    NetJob* job = g_head;
    while (job) {
        NetJob* next = job->next;
        free(job->resp.body);
        free(job->resp.error);
        free(job);
        job = next;
    }
    g_head = g_tail = NULL;
}
