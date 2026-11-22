// The libc shim against a real directory standing in for the app container:
// file calls take virtual paths, calls that report paths report them
// virtually. Run by tools/ios/vfs/tests/run.sh.
#include "../berrry_vfs.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <fts.h>
#include <glob.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef BERRRY_VFS_TEST_REDIRECT
#include "../berrry_vfs_redirect.h"
#endif

static int failures;
#define OK(cond) do { if (!(cond)) { printf("FAIL %s:%d %s (errno %d)\n", __FILE__, __LINE__, #cond, errno); failures++; } } while (0)
#define SAME(a, b) do { const char *a_ = (a), *b_ = (b); if (!a_ || strcmp(a_, b_)) { printf("FAIL %s:%d %s = %s, want %s\n", __FILE__, __LINE__, #a, a_ ? a_ : "(null)", b_); failures++; } } while (0)

int main(void) {
    char root[PATH_MAX] = "/tmp/berrry-vfs-XXXXXX";
    // Before init nothing maps: this is the real /tmp.
    OK(mkdtemp(root) != NULL);
    char container[PATH_MAX];
    OK(realpath(root, container) != NULL);
    char path[PATH_MAX];
    snprintf(path, sizeof path, "%s/Documents", container); OK(mkdir(path, 0755) == 0);
    snprintf(path, sizeof path, "%s/tmp", container); OK(mkdir(path, 0755) == 0);
    snprintf(path, sizeof path, "%s/Library", container); OK(mkdir(path, 0755) == 0);
    snprintf(path, sizeof path, "%s/Library/Application Support", container); OK(mkdir(path, 0755) == 0);
    berrry_vfs_init(container, NULL);

    // Files under virtual roots.
    OK(mkdir("/home/berrry", 0755) == 0);
    OK(mkdir("/Documents/berry-os", 0755) == 0);
    int fd = open("/Documents/berry-os/a.txt", O_CREAT | O_WRONLY, 0644);
    OK(fd >= 0);
    OK(write(fd, "hi", 2) == 2);
    char got[PATH_MAX];
    OK(fcntl(fd, F_GETPATH, got) == 0);
    SAME(got, "/Documents/berry-os/a.txt");
    close(fd);
    struct stat st;
    OK(stat("/Documents/berry-os/a.txt", &st) == 0 && st.st_size == 2);
    OK(access("/home/berrry", W_OK) == 0);
    FILE *f = fopen("/home/berrry/.profile", "w");
    OK(f != NULL);
    if (f) fclose(f);
    OK(rename("/home/berrry/.profile", "/Documents/berry-os/profile") == 0);
    OK(stat("/Documents/berry-os/profile", &st) == 0);
    snprintf(path, sizeof path, "%s/Library/Application Support/home", container);
    OK(stat(path, &st) == 0); // the real path still works

    // The cwd is real underneath and reported virtually.
    OK(chdir("/Documents/berry-os") == 0);
    SAME(getcwd(got, sizeof got), "/Documents/berry-os");
    char *dup = getcwd(NULL, 0);
    SAME(dup, "/Documents/berry-os");
    free(dup);
    OK(getcwd(got, 5) == NULL && errno == ERANGE);
    SAME(realpath("a.txt", got), "/Documents/berry-os/a.txt");
    SAME(realpath("/home/berrry/../berrry", got), "/home/berrry");
    OK(stat("a.txt", &st) == 0);

    // Links: the target is stored as written and reads back that way.
    OK(symlink("/home/berrry", "/Documents/berry-os/home") == 0);
    ssize_t n = readlink("/Documents/berry-os/home", got, sizeof got - 1);
    OK(n > 0);
    if (n > 0) { got[n] = 0; SAME(got, "/home/berrry"); }
    OK(stat("/Documents/berry-os/home", &st) == 0 && S_ISDIR(st.st_mode));

    // Temp names come back in the caller's virtual template.
    char tmpl[] = "/tmp/xXXXXXX";
    fd = mkstemp(tmpl);
    OK(fd >= 0 && strncmp(tmpl, "/tmp/x", 6) == 0 && !strchr(tmpl + 6, 'X'));
    OK(stat(tmpl, &st) == 0);
    close(fd);
    char dtmpl[] = "/tmp/dXXXXXX";
    OK(mkdtemp(dtmpl) == dtmpl && stat(dtmpl, &st) == 0 && S_ISDIR(st.st_mode));

    // Directory walks.
    DIR *d = opendir("/Documents/berry-os");
    int entries = 0;
    for (struct dirent *e; d && (e = readdir(d));) entries += e->d_name[0] != '.';
    if (d) closedir(d);
    OK(entries == 3);
    glob_t g;
    OK(glob("/Documents/berry-os/*.txt", 0, NULL, &g) == 0 && g.gl_pathc == 1);
    if (g.gl_pathc) SAME(g.gl_pathv[0], "/Documents/berry-os/a.txt");
    globfree(&g);
    char *roots[] = {"/Documents", NULL};
    FTS *fts = fts_open(roots, FTS_PHYSICAL | FTS_NOCHDIR, NULL);
    OK(fts != NULL);
    int seen = 0, leaked = 0;
    for (FTSENT *e; fts && (e = fts_read(fts));) {
        seen++;
        if (strncmp(e->fts_path, "/Documents", 10)) { leaked++; printf("  leak: %s\n", e->fts_path); }
        if (e->fts_info == FTS_F && stat(e->fts_accpath, &st)) { leaked++; printf("  accpath fails: %s\n", e->fts_accpath); }
    }
    if (fts) fts_close(fts);
    OK(seen >= 6 && !leaked);

    OK(unlink("/Documents/berry-os/home") == 0);
    OK(unlink("/Documents/berry-os/a.txt") == 0);
    OK(rmdir(dtmpl) == 0);
    OK(stat("/Documents/berry-os/a.txt", &st) == -1 && errno == ENOENT);
    // Not a virtual root: untouched.
    OK(stat("/dev/null", &st) == 0);

    chdir("/");
    char cmd[PATH_MAX + 16];
    snprintf(cmd, sizeof cmd, "rm -rf '%s'", container);
    berrry_vfs_init(NULL, NULL);
    system(cmd);
    printf(failures ? "%d failures\n" : "libc ok\n", failures);
    return failures != 0;
}
