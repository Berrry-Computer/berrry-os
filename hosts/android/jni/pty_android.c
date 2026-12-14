/* pty_android.c -- see pty_android.h. Moved verbatim out of terminal.c. */
#include "pty_android.h"

#include <errno.h>
#include <fcntl.h>
#include <pty.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <android/log.h>
#include <sys/system_properties.h>
#include "engine.h"
#include "paths.h"
#include "posix_run.h"

#define TAG "VibeTerminal"
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

void pty_android_termios(struct termios* tio) {
    memset(tio, 0, sizeof(*tio));
    tio->c_iflag = BRKINT | ICRNL | IXON;
    tio->c_oflag = OPOST | ONLCR;
    tio->c_cflag = CS8 | CREAD;
    tio->c_lflag = ISIG | ICANON | ECHO | ECHOE | ECHOK | IEXTEN;
#ifdef ECHOCTL
    tio->c_lflag |= ECHOCTL;
#endif
#ifdef ECHOKE
    tio->c_lflag |= ECHOKE;
#endif

    for (int i = 0; i < NCCS; i++) tio->c_cc[i] = _POSIX_VDISABLE;
    tio->c_cc[VINTR] = 3;     /* ^C */
    tio->c_cc[VQUIT] = 28;    /* ^\ */
    tio->c_cc[VERASE] = 127;  /* DEL */
    tio->c_cc[VKILL] = 21;    /* ^U */
    tio->c_cc[VEOF] = 4;      /* ^D */
    tio->c_cc[VMIN] = 1;
    tio->c_cc[VTIME] = 0;
#ifdef VSUSP
    tio->c_cc[VSUSP] = 26;    /* ^Z */
#endif
#ifdef VSTART
    tio->c_cc[VSTART] = 17;   /* ^Q */
#endif
#ifdef VSTOP
    tio->c_cc[VSTOP] = 19;    /* ^S */
#endif
#ifdef VREPRINT
    tio->c_cc[VREPRINT] = 18; /* ^R */
#endif
#ifdef VWERASE
    tio->c_cc[VWERASE] = 23;  /* ^W */
#endif
    cfsetispeed(tio, B38400);
    cfsetospeed(tio, B38400);
}

/* The bootstrap userland ($PREFIX). Overridable for the Mac harness
 * (scripts/test-android-host.sh links a few host tools into a scratch one). */
#ifndef PTY_PREFIX
#define PTY_PREFIX "/data/data/com.vibe.os/files/usr"
#endif
/* The last-resort shell when the requested one does not exec. The Mac
 * harness has no /system/bin/sh and passes /bin/sh, so terminal tabs live. */
#ifndef PTY_SYSTEM_SH
#define PTY_SYSTEM_SH "/system/bin/sh"
#endif

/* The userland environment every shell the app starts gets: the terminal's
 * PTY child (setenv after fork) and terminal.run's child (an envp built
 * before fork). One list, so they cannot drift. */
void pty_android_userland_env(PtyEnvSet set, void* ud) {
    set(ud, "LANG", "en_US.UTF-8", 1);
    /* The bootstrap git falls back to a Debian-style "pager", which does not
     * exist; it ships less. -FRX: short output prints and returns. */
    set(ud, "PAGER", "less", 0);
    set(ud, "LESS", "-FRX", 0);

    /* Set up prefix if it exists */
    const char* prefix = PTY_PREFIX;
    char path_buf[512];
    snprintf(path_buf, sizeof(path_buf), "%s/bin:/system/bin", prefix);
    set(ud, "PATH", path_buf, 1);
    set(ud, "PREFIX", prefix, 1);

    /* Dev: /sdcard/berry-os. Normal: the private copy (paths.h); its
       .bashrc/.profile are code too, so they must not sit on /sdcard. */
    const char* home_buf = vibe_home();
    set(ud, "HOME", home_buf, 1);
    set(ud, "BERRRY_HOME", home_buf, 1);
    set(ud, "BERRRY_MODE", vibe_paths_dev() ? "dev" : "normal", 1);

    /* gh keeps its token in plain hosts.yml (no keyring here): put it on
       private ext4, not /sdcard. A login made before this stays where it is. */
    {
        char gh_hosts[600];
        snprintf(gh_hosts, sizeof(gh_hosts), "%s/.config/gh/hosts.yml", home_buf);
        if (access(gh_hosts, F_OK) != 0)
            set(ud, "GH_CONFIG_DIR", "/data/data/com.vibe.os/files/home/.config/gh", 0);
    }

    char tmp_buf[256];
    snprintf(tmp_buf, sizeof(tmp_buf), "%s/tmp", prefix);
    set(ud, "TMPDIR", tmp_buf, 1);
    set(ud, "CLAUDE_CODE_TMPDIR", tmp_buf, 1);
    mkdir(tmp_buf, 0755);

    char ld_buf[256];
    snprintf(ld_buf, sizeof(ld_buf), "%s/lib", prefix);
    set(ud, "LD_LIBRARY_PATH", ld_buf, 1);
}

static void set_env_now(void* ud, const char* key, const char* val, int overwrite) {
    (void)ud;
    setenv(key, val, overwrite);
}

/* Write `text` to path with mode, replacing whatever was there. */
static void write_file(const char* path, const char* text, mode_t mode) {
    unlink(path);
    FILE* f = fopen(path, "w");
    if (!f) return;
    fputs(text, f);
    fclose(f);
    chmod(path, mode);
}

/* The one line ~/.bashrc needs: source the tracked rc. BERRRY_AGENTS is set
   just before exec (the agents dir below), so a later layout move or a mode
   switch never leaves a stale path in the user's file. */
#define BERRRY_RC_MARKER "# berrry-rc"
#define BERRRY_RC_LINE \
    "_berrry_rc=\"${BERRRY_AGENTS:-$HOME/agents}/shell/bashrc.sh\"; " \
    "[ -f \"$_berrry_rc\" ] && . \"$_berrry_rc\"; unset _berrry_rc  " BERRRY_RC_MARKER "\n"

/* A missing ~/.bashrc is created as the source line alone; an existing one
   gets it appended once. Appended, not prepended: the tracked definitions
   (claude() above all) then win over a stale copy from an older template. */
static void bashrc_ensure_source(const char* bashrc) {
    FILE* f = fopen(bashrc, "rb");
    if (!f) {
        f = fopen(bashrc, "w");
        if (!f) return;
        fputs("# Berrry OS Terminal: the shell setup is tracked in the repo,\n"
              "# agents/shell/bashrc.sh. Add your own lines below.\n", f);
        fputs(BERRRY_RC_LINE, f);
        fclose(f);
        chmod(bashrc, 0644);
        return;
    }
    const size_t ml = sizeof(BERRRY_RC_MARKER) - 1;
    char buf[4096];
    size_t n, keep = 0;
    int found = 0, last = '\n';
    /* Chunked scan; the last ml-1 bytes carry over so a marker split
       across two reads is still seen. */
    while (!found && (n = fread(buf + keep, 1, sizeof(buf) - keep, f)) > 0) {
        size_t len = keep + n;
        last = (unsigned char)buf[len - 1];
        for (size_t i = 0; i + ml <= len; i++)
            if (memcmp(buf + i, BERRRY_RC_MARKER, ml) == 0) { found = 1; break; }
        keep = len < ml - 1 ? len : ml - 1;
        memmove(buf, buf + len - keep, keep);
    }
    fclose(f);
    if (found) return;
    f = fopen(bashrc, "a");
    if (!f) return;
    if (last != '\n') fputc('\n', f);
    fputs("\n# Berrry OS Terminal: the tracked shell setup (agents/shell/bashrc.sh)\n", f);
    fputs(BERRRY_RC_LINE, f);
    fclose(f);
}

/* Native's part of the terminal's shell files: only what must exist even
   when the checkout is broken, missing or from before a layout move. */
static void pty_android_write_shell_files(const char* prefix, const char* home,
                                          const char* agents) {
    char path[700], text[2560];

    /* claude: exec the tracked wrapper; without it, the plain node re-host,
       so Terminal never loses Claude. */
    snprintf(path, sizeof(path), "%s/bin/claude", prefix);
    snprintf(text, sizeof(text),
             "#!%s/bin/bash\n"
             "# Written by Terminal on each shell start (pty_android.c).\n"
             "[ -f '%s/claude-node/claude' ] && exec '%s/bin/bash' '%s/claude-node/claude' \"$@\"\n"
             "CLAUDE_NODE_DIR='%s/claude-node'\n"
             "'%s/bin/node' -r \"$CLAUDE_NODE_DIR/bun-shim.js\" \"$CLAUDE_NODE_DIR/launch.cjs\" \"$@\"\n"
             "status=$?\n"
             "[ -t 1 ] && printf '\\r\\n'\n"
             "exit \"$status\"\n",
             prefix, agents, prefix, agents, agents, prefix);
    write_file(path, text, 0755);

    snprintf(path, sizeof(path), "%s/bin/codex", prefix);
    snprintf(text, sizeof(text), "#!%s/bin/bash\nexec '%s/bin/bash' '%s/codex/codex' \"$@\"\n",
             prefix, prefix, agents);
    write_file(path, text, 0755);

    /* The client half of the OSC 9;9 open-url this terminal parses: no
       policy in it, and gh/claude login need it with no checkout at all.
       Same script as agents/shell/open-url. The sequence goes to the
       terminal, not stdout: the program that runs an opener usually
       captures or discards its stdout (Claude Code's execFile, codex's
       webbrowser crate, node's `open`), so an OSC written there was lost.
       /dev/tty when the opener has a controlling terminal, else the pty
       the shell started on (BERRRY_TTY, set in pty_android_exec_shell). */
    static const char* const open_names[] = { "open", "xdg-open", "termux-open-url", NULL };
    static const char browser_launcher[] =
        "#!/system/bin/sh\n"
        "url=\"$1\"\n"
        "if [ -z \"$url\" ]; then\n"
        "  echo \"usage: $0 <url>\" >&2\n"
        "  exit 1\n"
        "fi\n"
        "seq=$(printf '\\033]9;9;open-url=%s\\a' \"$url\")\n"
        "for t in /dev/tty \"$BERRRY_TTY\"; do\n"
        "  [ -n \"$t\" ] && { printf '%s' \"$seq\" > \"$t\"; } 2>/dev/null && exit 0\n"
        "done\n"
        "printf '%s' \"$seq\"\n";
    for (int i = 0; open_names[i]; i++) {
        snprintf(path, sizeof(path), "%s/bin/%s", prefix, open_names[i]);
        write_file(path, browser_launcher, 0755);
    }

    /* bash starts with --rcfile ~/.profile, which reads ~/.bashrc. */
    snprintf(path, sizeof(path), "%s/.profile", home);
    if (access(path, F_OK) != 0) {
        FILE* f = fopen(path, "w");
        if (f) {
            fputs("[ -f ~/.bashrc ] && . ~/.bashrc\n", f);
            fclose(f);
            chmod(path, 0644);
        }
    }

    snprintf(path, sizeof(path), "%s/.bashrc", home);
    bashrc_ensure_source(path);
}

void pty_android_exec_shell(const char* shell) {
    /* Child process */
    setenv("TERM", "xterm-256color", 1);
    setenv("COLORTERM", "truecolor", 1);
    /* The pty this shell runs on (forkpty made it stdin): the open-url
     * launchers write their OSC there when a detached opener has no
     * /dev/tty. */
    const char* tty = ttyname(STDIN_FILENO);
    if (tty) setenv("BERRRY_TTY", tty, 1);
    pty_android_userland_env(set_env_now, NULL);
    const char* prefix = PTY_PREFIX;
    const char* home_buf = vibe_home();
    const char* vroot = vibe_root();
    /* claude-node / codex / fx wrappers: <home>/agents, or vibe/ in a
     * checkout from before the move. */
    char agents[600];
    struct stat agents_st;
    snprintf(agents, sizeof(agents), "%s/agents", home_buf);
    if (stat(agents, &agents_st) != 0) snprintf(agents, sizeof(agents), "%s", vroot);

    /* Try to chdir to home */
    if (chdir(home_buf) != 0) {
        chdir("/sdcard");
    }

    /* git refuses to stash or commit without an identity: a fresh device
       gets "Berrry OS (<model>)" <device@berrry.app> in $HOME/.gitconfig
       (git-ignored in the checkout HOME is), never over one already set. */
    {
        char model[PROP_VALUE_MAX] = "";
        char gitconfig[512];
        __system_property_get("ro.product.model", model);
        snprintf(gitconfig, sizeof(gitconfig), "%s/.gitconfig", home_buf);
        berrry_ensure_git_identity(gitconfig, model);
    }

    /* Only the bootstrap that has to run in this child stays native. The
       shell policy (the claude wrapper, env, prompt, claude(), codex proxy)
       is tracked in the repo: agents/claude-node/claude and
       agents/shell/bashrc.sh, so a git pull updates it with no native build.
       Native keeps the $PREFIX/bin stubs (an APK update must not strand
       Terminal without Claude or Codex), a few-line ~/.bashrc that sources
       the tracked rc, and the open-url launchers (the client half of the
       OSC 9;9 this terminal parses; they must work with no checkout). */
    setenv("BERRRY_AGENTS", agents, 1);
    pty_android_write_shell_files(prefix, home_buf, agents);

    if (strcmp(shell, "/system/bin/sh") == 0 || strcmp(shell, "sh") == 0) {
        execl(shell, "sh", NULL);
    } else {
        /* Use --rcfile to source our profile directly, bypassing
           /etc/profile and /etc/profile.d/ which may have Termux leftovers */
        char profile_buf[256];
        snprintf(profile_buf, sizeof(profile_buf), "%s/.profile", home_buf);
        execl(shell, shell, "--rcfile", profile_buf, "-i", NULL);
        /* Fallback */
        execl(shell, shell, "-l", NULL);
    }
    /* If exec failed, try /system/bin/sh */
    execl(PTY_SYSTEM_SH, "sh", NULL);
    _exit(127);
}

pid_t pty_android_spawn(const char* shell, int cols, int rows, int cell_w, int cell_h,
                        int* master_out) {
    struct winsize ws = {
        .ws_row = (unsigned short)rows,
        .ws_col = (unsigned short)cols,
        .ws_xpixel = (unsigned short)(cols * cell_w),
        .ws_ypixel = (unsigned short)(rows * cell_h)
    };
    int master = -1;
    struct termios tio;
    pty_android_termios(&tio);
    pid_t pid = forkpty(&master, NULL, &tio, &ws);
    if (pid < 0) {
        LOGE("forkpty failed: %s", strerror(errno));
        return -1;
    }
    if (pid == 0) pty_android_exec_shell(shell);
    int flags = fcntl(master, F_GETFL, 0);
    fcntl(master, F_SETFL, flags | O_NONBLOCK);
    if (master_out) *master_out = master;
    return pid;
}

/* ---- terminal.run (BerrryHost.run_command, engine/bcp.c) ------------------- */
static void set_env_envp(void* ud, const char* key, const char* val, int overwrite) {
    berrry_envp_set((BerrryEnvp*)ud, key, val, overwrite);
}

int pty_android_run(const BerrryRunRequest* req, BerrryRunResult* res) {
    /* bash when the bootstrap is installed; the harness on a Mac has
       neither it nor /system/bin/sh. */
    const char* shell = PTY_PREFIX "/bin/bash";
    if (access(shell, X_OK) != 0) shell = "/system/bin/sh";
    if (access(shell, X_OK) != 0) shell = "/bin/sh";
    BerrryEnvp env;
    memset(&env, 0, sizeof(env));
    berrry_envp_inherit(&env);
    pty_android_userland_env(set_env_envp, &env);
    /* No tty: nothing should page or color, and `bash -c` reads no
       ~/.bashrc, so take over the two lines of it a git push needs. */
    berrry_envp_set(&env, "TERM", "dumb", 1);
    berrry_envp_unset(&env, "COLORTERM");
    berrry_envp_set(&env, "PAGER", "cat", 1);
    berrry_envp_set(&env, "GIT_PAGER", "cat", 1);
    berrry_envp_set(&env, "OPENSSL_CONF", PTY_PREFIX "/etc/tls/openssl.cnf", 0);
    if (access(PTY_PREFIX "/home/.ssh/id_ed25519", F_OK) == 0)
        berrry_envp_set(&env, "GIT_SSH_COMMAND",
                        "ssh -i " PTY_PREFIX "/home/.ssh/id_ed25519 -o IdentitiesOnly=yes "
                        "-o UserKnownHostsFile=" PTY_PREFIX "/home/.ssh/known_hosts", 0);
    /* Same first-run git identity the terminal gives HOME. */
    {
        char model[PROP_VALUE_MAX] = "";
        char gitconfig[512];
        __system_property_get("ro.product.model", model);
        snprintf(gitconfig, sizeof(gitconfig), "%s/.gitconfig", vibe_home());
        berrry_ensure_git_identity(gitconfig, model);
    }
    int rc = berrry_posix_run(req, res, shell, &env, vibe_home());
    berrry_envp_free(&env);
    return rc;
}
