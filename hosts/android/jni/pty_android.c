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

void pty_android_exec_shell(const char* shell) {
    /* Child process */
    setenv("TERM", "xterm-256color", 1);
    setenv("COLORTERM", "truecolor", 1);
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

    /* Restore shell wrappers for on-device agents. Keep these in native
       startup so a stale bootstrap cannot strand Terminal without Claude
       or Codex after an APK update. */
    {
        char claude_bin[256];
        char codex_bin[256];
        char open_bin[256];
        char xdg_open_bin[256];
        char termux_open_bin[256];
        char profile_file[512];
        char bashrc_file[512];
        snprintf(claude_bin, sizeof(claude_bin), "%s/bin/claude", prefix);
        snprintf(codex_bin, sizeof(codex_bin), "%s/bin/codex", prefix);
        snprintf(open_bin, sizeof(open_bin), "%s/bin/open", prefix);
        snprintf(xdg_open_bin, sizeof(xdg_open_bin), "%s/bin/xdg-open", prefix);
        snprintf(termux_open_bin, sizeof(termux_open_bin), "%s/bin/termux-open-url", prefix);
        snprintf(profile_file, sizeof(profile_file), "%s/.profile", home_buf);
        snprintf(bashrc_file, sizeof(bashrc_file), "%s/.bashrc", home_buf);

        unlink(claude_bin);
        unlink(codex_bin);
        unlink(open_bin);
        unlink(xdg_open_bin);
        unlink(termux_open_bin);

        FILE* dst = fopen(claude_bin, "w");
        if (dst) {
            fprintf(dst, "#!%s/bin/bash\n", prefix);
            /* The official musl binary (scripts/install-claude-musl.sh) when
               the user opted in with --default (the marker file), unless
               CLAUDE_NODE=1. Exit 127 = claude-musl is not installed: fall
               through to the node re-host, so Terminal never loses Claude. */
            fprintf(dst, "if [ -z \"$CLAUDE_NODE\" ] && [ -f %s/opt/claude-musl/default ] && [ -x %s/bin/claude-musl ]; then\n",
                    prefix, prefix);
            fprintf(dst, "  %s/bin/claude-musl \"$@\"\n", prefix);
            fprintf(dst, "  status=$?\n");
            fprintf(dst, "  if [ \"$status\" -ne 127 ]; then [ -t 1 ] && printf '\\r\\n'; exit \"$status\"; fi\n");
            fprintf(dst, "fi\n");
            fprintf(dst, "CLAUDE_NODE_DIR=%s/claude-node\n", agents);
            fprintf(dst, "%s/bin/node -r \"$CLAUDE_NODE_DIR/bun-shim.js\" \"$CLAUDE_NODE_DIR/launch.cjs\" \"$@\"\n",
                    prefix);
            fprintf(dst, "status=$?\n");
            fprintf(dst, "[ -t 1 ] && printf '\\r\\n'\n");
            fprintf(dst, "exit \"$status\"\n");
            fclose(dst);
            chmod(claude_bin, 0755);
        }

        dst = fopen(codex_bin, "w");
        if (dst) {
            fprintf(dst, "#!%s/bin/bash\n", prefix);
            fprintf(dst, "exec %s/bin/bash %s/codex/codex \"$@\"\n",
                    prefix, agents);
            fclose(dst);
            chmod(codex_bin, 0755);
        }

        if (access(profile_file, F_OK) != 0) {
            dst = fopen(profile_file, "w");
            if (dst) {
                fputs("[ -f ~/.bashrc ] && . ~/.bashrc\n", dst);
                fclose(dst);
                chmod(profile_file, 0644);
            }
        }

        if (access(bashrc_file, F_OK) != 0) {
            dst = fopen(bashrc_file, "w");
            if (dst) {
                fprintf(dst, "export PREFIX=%s\n", prefix);
                fprintf(dst, "export PATH=%s/bin:%s/sbin:/system/bin:$PATH\n", prefix, prefix);
                fputs("export TERM=xterm-256color\n", dst);
                fputs("export LANG=en_US.UTF-8\n", dst);
                fprintf(dst, "export TMPDIR=%s/tmp\n", prefix);
                fprintf(dst, "export CLAUDE_CODE_TMPDIR=%s/tmp\n", prefix);
                fprintf(dst, "export LD_LIBRARY_PATH=%s/lib\n", prefix);
                fprintf(dst, "export OPENSSL_CONF=%s/etc/tls/openssl.cnf\n", prefix);
                fputs("\n", dst);
                fputs("if [[ $- == *i* ]]; then\n", dst);
                fputs("  [ -t 0 ] && stty sane echo 2>/dev/null\n", dst);
                fputs("  _vibe_prompt() {\n", dst);
                fputs("    local d=\"${PWD/#$HOME/~}\"\n", dst);
                fputs("    printf '\\033[0;32m%s\\033[0m \\033[0;97m%s\\033[0m ' \"$d\" \"$\"\n", dst);
                fputs("  }\n", dst);
                fputs("  PROMPT_COMMAND=_vibe_prompt\n", dst);
                fputs("  PS1=\n", dst);
                fputs("fi\n", dst);
                fputs("\n", dst);
                fprintf(dst, "alias ll='ls -la'\n");
                fprintf(dst, "alias cls='clear'\n");
                fputs("\n", dst);
                fprintf(dst, "if [ -f %s/home/.ssh/id_ed25519 ]; then\n", prefix);
                fprintf(dst, "  export GIT_SSH_COMMAND=\"ssh -i %s/home/.ssh/id_ed25519 -o IdentitiesOnly=yes -o UserKnownHostsFile=%s/home/.ssh/known_hosts\"\n",
                        prefix, prefix);
                fputs("fi\n", dst);
                fputs("\n", dst);
                fprintf(dst, "CLAUDE_NODE_DIR=%s/claude-node\n", agents);
                fprintf(dst, "claude() {\n");
                fprintf(dst, "  %s/bin/claude \"$@\"\n", prefix);
                fprintf(dst, "  status=$?\n");
                fprintf(dst, "  [ -t 0 ] && stty sane echo 2>/dev/null\n");
                fprintf(dst, "  [ -t 1 ] && printf '\\r\\n'\n");
                fprintf(dst, "  return \"$status\"\n");
                fprintf(dst, "}\n");
                fputs("\n", dst);
                fputs("CODEX_PROXY_PORT=${CODEX_PROXY_PORT:-8891}\n", dst);
                fprintf(dst, "if [ -f %s/codex/codex-proxy.js ] && \\\n", agents);
                fputs("   ! ( exec 3<>/dev/tcp/127.0.0.1/$CODEX_PROXY_PORT ) 2>/dev/null; then\n", dst);
                fputs("  mkdir -p /data/data/com.vibe.os/files/home/.codex\n", dst);
                fprintf(dst, "  CODEX_PROXY_PORT=$CODEX_PROXY_PORT setsid \"%s/bin/node\" \\\n", prefix);
                fprintf(dst, "    %s/codex/codex-proxy.js \\\n", agents);
                fputs("    >/data/data/com.vibe.os/files/home/.codex/proxy.log 2>&1 </dev/null &\n", dst);
                fputs("  disown 2>/dev/null || true\n", dst);
                fputs("fi\n", dst);
                fputs("\n", dst);
                fputs("mkdir -p $PREFIX/tmp\n", dst);
                fclose(dst);
                chmod(bashrc_file, 0644);
            }
        }

        const char* browser_launcher =
            "#!/system/bin/sh\n"
            "url=\"$1\"\n"
            "if [ -z \"$url\" ]; then\n"
            "  echo \"usage: $0 <url>\" >&2\n"
            "  exit 1\n"
            "fi\n"
            "printf '\\033]9;9;open-url=%s\\a' \"$url\"\n";

        dst = fopen(open_bin, "w");
        if (dst) {
            fputs(browser_launcher, dst);
            fclose(dst);
            chmod(open_bin, 0755);
        }

        dst = fopen(xdg_open_bin, "w");
        if (dst) {
            fputs(browser_launcher, dst);
            fclose(dst);
            chmod(xdg_open_bin, 0755);
        }

        dst = fopen(termux_open_bin, "w");
        if (dst) {
            fputs(browser_launcher, dst);
            fclose(dst);
            chmod(termux_open_bin, 0755);
        }
    }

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
