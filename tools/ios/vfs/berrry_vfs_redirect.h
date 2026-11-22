// Per-file opt-in to the virtual path stand-ins for code inside the app
// image, which must not capture libc wholesale (berrry_vfs_libc.c built with
// -DBERRRY_VFS_PREFIX). Include after every system header: each call below
// then goes to berrry_vfs_p_<name>. Function-like macros, so `struct stat`
// and the like are untouched.
#ifndef BERRRY_VFS_REDIRECT_H
#define BERRRY_VFS_REDIRECT_H
#include <copyfile.h>
#include <dirent.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <fts.h>
#include <glob.h>
#include <mach-o/dyld.h>
#include <pwd.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/attr.h>
#include <sys/clonefile.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/time.h>
#include <sys/xattr.h>
#include <unistd.h>
#include "berrry_vfs_libc.h"

// Not in the iOS headers.
int pthread_chdir_np(const char *path);

extern __typeof__(open) berrry_vfs_p_open __attribute__((visibility("hidden")));
extern __typeof__(openat) berrry_vfs_p_openat __attribute__((visibility("hidden")));
extern __typeof__(opendir) berrry_vfs_p_opendir __attribute__((visibility("hidden")));
extern __typeof__(fopen) berrry_vfs_p_fopen __attribute__((visibility("hidden")));
extern __typeof__(freopen) berrry_vfs_p_freopen __attribute__((visibility("hidden")));
extern __typeof__(dlopen) berrry_vfs_p_dlopen __attribute__((visibility("hidden")));
extern __typeof__(access) berrry_vfs_p_access __attribute__((visibility("hidden")));
extern __typeof__(faccessat) berrry_vfs_p_faccessat __attribute__((visibility("hidden")));
extern __typeof__(stat) berrry_vfs_p_stat __attribute__((visibility("hidden")));
extern __typeof__(lstat) berrry_vfs_p_lstat __attribute__((visibility("hidden")));
extern __typeof__(fstatat) berrry_vfs_p_fstatat __attribute__((visibility("hidden")));
extern __typeof__(statfs) berrry_vfs_p_statfs __attribute__((visibility("hidden")));
extern __typeof__(statvfs) berrry_vfs_p_statvfs __attribute__((visibility("hidden")));
extern __typeof__(mkdir) berrry_vfs_p_mkdir __attribute__((visibility("hidden")));
extern __typeof__(mkdirat) berrry_vfs_p_mkdirat __attribute__((visibility("hidden")));
extern __typeof__(mkfifo) berrry_vfs_p_mkfifo __attribute__((visibility("hidden")));
extern __typeof__(mknod) berrry_vfs_p_mknod __attribute__((visibility("hidden")));
extern __typeof__(rmdir) berrry_vfs_p_rmdir __attribute__((visibility("hidden")));
extern __typeof__(unlink) berrry_vfs_p_unlink __attribute__((visibility("hidden")));
extern __typeof__(unlinkat) berrry_vfs_p_unlinkat __attribute__((visibility("hidden")));
extern __typeof__(chmod) berrry_vfs_p_chmod __attribute__((visibility("hidden")));
extern __typeof__(lchmod) berrry_vfs_p_lchmod __attribute__((visibility("hidden")));
extern __typeof__(fchmodat) berrry_vfs_p_fchmodat __attribute__((visibility("hidden")));
extern __typeof__(chown) berrry_vfs_p_chown __attribute__((visibility("hidden")));
extern __typeof__(lchown) berrry_vfs_p_lchown __attribute__((visibility("hidden")));
extern __typeof__(chflags) berrry_vfs_p_chflags __attribute__((visibility("hidden")));
extern __typeof__(lchflags) berrry_vfs_p_lchflags __attribute__((visibility("hidden")));
extern __typeof__(utimes) berrry_vfs_p_utimes __attribute__((visibility("hidden")));
extern __typeof__(lutimes) berrry_vfs_p_lutimes __attribute__((visibility("hidden")));
extern __typeof__(utimensat) berrry_vfs_p_utimensat __attribute__((visibility("hidden")));
extern __typeof__(truncate) berrry_vfs_p_truncate __attribute__((visibility("hidden")));
extern __typeof__(chroot) berrry_vfs_p_chroot __attribute__((visibility("hidden")));
extern __typeof__(getattrlist) berrry_vfs_p_getattrlist __attribute__((visibility("hidden")));
extern __typeof__(getxattr) berrry_vfs_p_getxattr __attribute__((visibility("hidden")));
extern __typeof__(listxattr) berrry_vfs_p_listxattr __attribute__((visibility("hidden")));
extern __typeof__(pthread_chdir_np) berrry_vfs_p_pthread_chdir_np __attribute__((visibility("hidden")));
// Marked unavailable on iOS in the SDK (it is in libSystem), so no __typeof__.
int berrry_vfs_p_posix_spawn_file_actions_addchdir_np(posix_spawn_file_actions_t *, const char *) __attribute__((visibility("hidden")));
extern __typeof__(posix_spawn_file_actions_addopen) berrry_vfs_p_posix_spawn_file_actions_addopen __attribute__((visibility("hidden")));
extern __typeof__(execvp) berrry_vfs_p_execvp __attribute__((visibility("hidden")));
extern __typeof__(posix_spawn) berrry_vfs_p_posix_spawn __attribute__((visibility("hidden")));
extern __typeof__(posix_spawnp) berrry_vfs_p_posix_spawnp __attribute__((visibility("hidden")));
extern __typeof__(chdir) berrry_vfs_p_chdir __attribute__((visibility("hidden")));
extern __typeof__(scandir) berrry_vfs_p_scandir __attribute__((visibility("hidden")));
extern __typeof__(rename) berrry_vfs_p_rename __attribute__((visibility("hidden")));
extern __typeof__(renameat) berrry_vfs_p_renameat __attribute__((visibility("hidden")));
extern __typeof__(renameatx_np) berrry_vfs_p_renameatx_np __attribute__((visibility("hidden")));
extern __typeof__(link) berrry_vfs_p_link __attribute__((visibility("hidden")));
extern __typeof__(linkat) berrry_vfs_p_linkat __attribute__((visibility("hidden")));
extern __typeof__(fclonefileat) berrry_vfs_p_fclonefileat __attribute__((visibility("hidden")));
extern __typeof__(clonefile) berrry_vfs_p_clonefile __attribute__((visibility("hidden")));
extern __typeof__(copyfile) berrry_vfs_p_copyfile __attribute__((visibility("hidden")));
extern __typeof__(symlink) berrry_vfs_p_symlink __attribute__((visibility("hidden")));
extern __typeof__(symlinkat) berrry_vfs_p_symlinkat __attribute__((visibility("hidden")));
extern __typeof__(getcwd) berrry_vfs_p_getcwd __attribute__((visibility("hidden")));
extern __typeof__(getwd) berrry_vfs_p_getwd __attribute__((visibility("hidden")));
extern __typeof__(realpath) berrry_vfs_p_realpath __attribute__((visibility("hidden")));
extern __typeof__(readlink) berrry_vfs_p_readlink __attribute__((visibility("hidden")));
extern __typeof__(readlinkat) berrry_vfs_p_readlinkat __attribute__((visibility("hidden")));
extern __typeof__(fcntl) berrry_vfs_p_fcntl __attribute__((visibility("hidden")));
extern __typeof__(mkstemp) berrry_vfs_p_mkstemp __attribute__((visibility("hidden")));
extern __typeof__(mkstemps) berrry_vfs_p_mkstemps __attribute__((visibility("hidden")));
extern __typeof__(mkostemp) berrry_vfs_p_mkostemp __attribute__((visibility("hidden")));
extern __typeof__(mkdtemp) berrry_vfs_p_mkdtemp __attribute__((visibility("hidden")));
extern __typeof__(confstr) berrry_vfs_p_confstr __attribute__((visibility("hidden")));
extern __typeof__(_NSGetExecutablePath) berrry_vfs_p__NSGetExecutablePath __attribute__((visibility("hidden")));
extern __typeof__(getpwuid) berrry_vfs_p_getpwuid __attribute__((visibility("hidden")));
extern __typeof__(getpwnam) berrry_vfs_p_getpwnam __attribute__((visibility("hidden")));
extern __typeof__(getpwuid_r) berrry_vfs_p_getpwuid_r __attribute__((visibility("hidden")));
extern __typeof__(glob) berrry_vfs_p_glob __attribute__((visibility("hidden")));
extern __typeof__(fts_open) berrry_vfs_p_fts_open __attribute__((visibility("hidden")));
extern __typeof__(fts_read) berrry_vfs_p_fts_read __attribute__((visibility("hidden")));
extern __typeof__(fts_children) berrry_vfs_p_fts_children __attribute__((visibility("hidden")));
extern __typeof__(fts_set) berrry_vfs_p_fts_set __attribute__((visibility("hidden")));
extern __typeof__(fts_close) berrry_vfs_p_fts_close __attribute__((visibility("hidden")));

#define open(...) berrry_vfs_p_open(__VA_ARGS__)
#define openat(...) berrry_vfs_p_openat(__VA_ARGS__)
#define opendir(...) berrry_vfs_p_opendir(__VA_ARGS__)
#define fopen(...) berrry_vfs_p_fopen(__VA_ARGS__)
#define freopen(...) berrry_vfs_p_freopen(__VA_ARGS__)
#define dlopen(...) berrry_vfs_p_dlopen(__VA_ARGS__)
#define access(...) berrry_vfs_p_access(__VA_ARGS__)
#define faccessat(...) berrry_vfs_p_faccessat(__VA_ARGS__)
#define stat(...) berrry_vfs_p_stat(__VA_ARGS__)
#define lstat(...) berrry_vfs_p_lstat(__VA_ARGS__)
#define fstatat(...) berrry_vfs_p_fstatat(__VA_ARGS__)
#define statfs(...) berrry_vfs_p_statfs(__VA_ARGS__)
#define statvfs(...) berrry_vfs_p_statvfs(__VA_ARGS__)
#define mkdir(...) berrry_vfs_p_mkdir(__VA_ARGS__)
#define mkdirat(...) berrry_vfs_p_mkdirat(__VA_ARGS__)
#define mkfifo(...) berrry_vfs_p_mkfifo(__VA_ARGS__)
#define mknod(...) berrry_vfs_p_mknod(__VA_ARGS__)
#define rmdir(...) berrry_vfs_p_rmdir(__VA_ARGS__)
#define unlink(...) berrry_vfs_p_unlink(__VA_ARGS__)
#define unlinkat(...) berrry_vfs_p_unlinkat(__VA_ARGS__)
#define chmod(...) berrry_vfs_p_chmod(__VA_ARGS__)
#define lchmod(...) berrry_vfs_p_lchmod(__VA_ARGS__)
#define fchmodat(...) berrry_vfs_p_fchmodat(__VA_ARGS__)
#define chown(...) berrry_vfs_p_chown(__VA_ARGS__)
#define lchown(...) berrry_vfs_p_lchown(__VA_ARGS__)
#define chflags(...) berrry_vfs_p_chflags(__VA_ARGS__)
#define lchflags(...) berrry_vfs_p_lchflags(__VA_ARGS__)
#define utimes(...) berrry_vfs_p_utimes(__VA_ARGS__)
#define lutimes(...) berrry_vfs_p_lutimes(__VA_ARGS__)
#define utimensat(...) berrry_vfs_p_utimensat(__VA_ARGS__)
#define truncate(...) berrry_vfs_p_truncate(__VA_ARGS__)
#define chroot(...) berrry_vfs_p_chroot(__VA_ARGS__)
#define getattrlist(...) berrry_vfs_p_getattrlist(__VA_ARGS__)
#define getxattr(...) berrry_vfs_p_getxattr(__VA_ARGS__)
#define listxattr(...) berrry_vfs_p_listxattr(__VA_ARGS__)
#define pthread_chdir_np(...) berrry_vfs_p_pthread_chdir_np(__VA_ARGS__)
#define posix_spawn_file_actions_addchdir_np(...) berrry_vfs_p_posix_spawn_file_actions_addchdir_np(__VA_ARGS__)
#define posix_spawn_file_actions_addopen(...) berrry_vfs_p_posix_spawn_file_actions_addopen(__VA_ARGS__)
#define execvp(...) berrry_vfs_p_execvp(__VA_ARGS__)
#define posix_spawn(...) berrry_vfs_p_posix_spawn(__VA_ARGS__)
#define posix_spawnp(...) berrry_vfs_p_posix_spawnp(__VA_ARGS__)
#define chdir(...) berrry_vfs_p_chdir(__VA_ARGS__)
#define scandir(...) berrry_vfs_p_scandir(__VA_ARGS__)
#define rename(...) berrry_vfs_p_rename(__VA_ARGS__)
#define renameat(...) berrry_vfs_p_renameat(__VA_ARGS__)
#define renameatx_np(...) berrry_vfs_p_renameatx_np(__VA_ARGS__)
#define link(...) berrry_vfs_p_link(__VA_ARGS__)
#define linkat(...) berrry_vfs_p_linkat(__VA_ARGS__)
#define fclonefileat(...) berrry_vfs_p_fclonefileat(__VA_ARGS__)
#define clonefile(...) berrry_vfs_p_clonefile(__VA_ARGS__)
#define copyfile(...) berrry_vfs_p_copyfile(__VA_ARGS__)
#define symlink(...) berrry_vfs_p_symlink(__VA_ARGS__)
#define symlinkat(...) berrry_vfs_p_symlinkat(__VA_ARGS__)
#define getcwd(...) berrry_vfs_p_getcwd(__VA_ARGS__)
#define getwd(...) berrry_vfs_p_getwd(__VA_ARGS__)
#define realpath(...) berrry_vfs_p_realpath(__VA_ARGS__)
#define readlink(...) berrry_vfs_p_readlink(__VA_ARGS__)
#define readlinkat(...) berrry_vfs_p_readlinkat(__VA_ARGS__)
#define fcntl(...) berrry_vfs_p_fcntl(__VA_ARGS__)
#define mkstemp(...) berrry_vfs_p_mkstemp(__VA_ARGS__)
#define mkstemps(...) berrry_vfs_p_mkstemps(__VA_ARGS__)
#define mkostemp(...) berrry_vfs_p_mkostemp(__VA_ARGS__)
#define mkdtemp(...) berrry_vfs_p_mkdtemp(__VA_ARGS__)
#define confstr(...) berrry_vfs_p_confstr(__VA_ARGS__)
#define _NSGetExecutablePath(...) berrry_vfs_p__NSGetExecutablePath(__VA_ARGS__)
#define getpwuid(...) berrry_vfs_p_getpwuid(__VA_ARGS__)
#define getpwnam(...) berrry_vfs_p_getpwnam(__VA_ARGS__)
#define getpwuid_r(...) berrry_vfs_p_getpwuid_r(__VA_ARGS__)
#define glob(...) berrry_vfs_p_glob(__VA_ARGS__)
#define fts_open(...) berrry_vfs_p_fts_open(__VA_ARGS__)
#define fts_read(...) berrry_vfs_p_fts_read(__VA_ARGS__)
#define fts_children(...) berrry_vfs_p_fts_children(__VA_ARGS__)
#define fts_set(...) berrry_vfs_p_fts_set(__VA_ARGS__)
#define fts_close(...) berrry_vfs_p_fts_close(__VA_ARGS__)
#endif
