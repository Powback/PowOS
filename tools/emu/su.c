/*
 * tools/emu/su.c: the emulator's su, as the phone's Magisk grants it - root for adb's shell, root itself and the PowOS
 * app (com.powos.app's uid), nobody else. Installed setuid root at /system/xbin/su by tools/emu/emu.sh (built with the
 * warm builder's NDK); the emulator only, never the phone.
 * HACK: a hand-rolled su instead of Magisk on the emulator (no Magisk build for the AVD's ramdisk here). Real fix:
 * Magisk's own su on the AVD (rootAVD-style ramdisk patch), the same binary and grant policy as the phone.
 *   su                       a root shell on stdin (RootShell.java writes its commands to it)
 *   su -c CMD                sh -c CMD as root (Magisk's form: the app, the checks' `su -c '...'`)
 *   su [-g GID] [-G GID[,GID]]... [UID] [-c CMD | CMD...]
 *                            Magisk's identity options (WebWindows.kt's display helper: `su -g 2000 -G 3011 2000 -c`)
 *   su --daemon              (root, emu.sh at every start) serve the app's su calls over @powos-emu-su
 * Options Magisk takes and that change nothing here (-mm, --mount-master, -p, --preserve-environment) are skipped.
 *
 * Why a daemon (12-03, check-lanes): an app's process runs under Android's app seccomp filter (bionic
 * SECCOMP_BLOCKLIST_APP: setuid/setgid/setres*id/setgroups trap), inherited across exec - a setuid su started by
 * com.powos.app died of SIGSYS at its own setgid(0) (exit 159), so nothing the app ran as root worked on the AVD (the
 * web windows' display helper: "display helper gone (exit 159)", no web window ever opened). Magisk is built the
 * same way: the app's su is a client that hands its stdin/stdout/stderr to a root daemon, which runs the command and
 * sends back its exit status. adb's shell and root (no app filter) still run directly.
 */
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#define SOCK_NAME "powos-emu-su"
#define MAX_PAYLOAD 65536

static int allowed(uid_t uid) {
    struct stat st;
    if (uid == 0 || uid == 2000) return 1; /* root, adb shell */
    return stat("/data/data/com.powos.app", &st) == 0 && st.st_uid == uid;
}

static int is_num(const char *s) { return s && s[0] >= '0' && s[0] <= '9'; }

/* As root: parse Magisk's options, take the identity they name, exec. Never returns. */
static void run_as(int argc, char **argv) {
    gid_t groups[32];
    int ngroups = 0, i = 1;
    long gid = -1, uid = -1;
    const char *cmd = NULL;
    for (; i < argc; i++) {
        const char *a = argv[i];
        if (!strcmp(a, "-mm") || !strcmp(a, "-M") || !strcmp(a, "--mount-master") || !strcmp(a, "-p") ||
            !strcmp(a, "--preserve-environment") || !strcmp(a, "-"))
            continue;
        if (!strcmp(a, "-g") && i + 1 < argc) { gid = atol(argv[++i]); continue; }
        if (!strcmp(a, "-G") && i + 1 < argc) {
            char *t;
            for (t = strtok(argv[++i], ","); t && ngroups < 32; t = strtok(NULL, ",")) groups[ngroups++] = (gid_t)atol(t);
            continue;
        }
        if (!strcmp(a, "-c") && i + 1 < argc) { cmd = argv[++i]; continue; }
        break;
    }
    if (i < argc && is_num(argv[i])) uid = atol(argv[i++]); /* su [UID] ... */
    if (!cmd && i + 1 < argc && !strcmp(argv[i], "-c")) { cmd = argv[i + 1]; i += 2; }
    if (uid > 0 || gid >= 0 || ngroups) {
        if (gid < 0) gid = uid > 0 ? uid : 0;
        if (setgroups((size_t)ngroups, groups) || setgid((gid_t)gid) || (uid > 0 && setuid((uid_t)uid))) {
            perror("su: identity");
            _exit(1);
        }
    }
    if (cmd) execl("/system/bin/sh", "sh", "-c", cmd, (char *)NULL);
    else if (i < argc) execvp(argv[i], argv + i);
    else execl("/system/bin/sh", "sh", (char *)NULL);
    perror("su: exec");
    _exit(127);
}

static socklen_t sock_addr(struct sockaddr_un *a) {
    memset(a, 0, sizeof(*a));
    a->sun_family = AF_UNIX;
    memcpy(a->sun_path + 1, SOCK_NAME, strlen(SOCK_NAME)); /* abstract: no file, gone with the daemon */
    return (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + strlen(SOCK_NAME));
}

static int read_full(int fd, void *b, size_t n) {
    size_t got = 0;
    while (got < n) {
        ssize_t r = read(fd, (char *)b + got, n - got);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return -1;
        got += (size_t)r;
    }
    return 0;
}

/* One client: its uid checked, its three fds and argv received, the command run, its status sent back. A client gone
 * (the app destroyed its su process) ends the command's process group. */
static void serve(int c) {
    struct ucred cr;
    socklen_t cl = sizeof(cr);
    int32_t len = 0, rc = 1;
    int fds[3] = {-1, -1, -1};
    char ctl[CMSG_SPACE(sizeof(fds))];
    struct iovec iov = {&len, sizeof(len)};
    struct msghdr m;
    memset(&m, 0, sizeof(m));
    m.msg_iov = &iov; m.msg_iovlen = 1; m.msg_control = ctl; m.msg_controllen = sizeof(ctl);
    if (getsockopt(c, SOL_SOCKET, SO_PEERCRED, &cr, &cl) || !allowed(cr.uid)) _exit(1);
    if (recvmsg(c, &m, MSG_WAITALL) != (ssize_t)sizeof(len) || len <= 0 || len > MAX_PAYLOAD) _exit(1);
    struct cmsghdr *h = CMSG_FIRSTHDR(&m);
    if (!h || h->cmsg_type != SCM_RIGHTS || h->cmsg_len != CMSG_LEN(sizeof(fds))) _exit(1);
    memcpy(fds, CMSG_DATA(h), sizeof(fds));
    char *buf = calloc(1, (size_t)len + 1);
    if (!buf || read_full(c, buf, (size_t)len)) _exit(1);
    char *argv[1024];
    int argc = 0;
    for (char *p = buf; p < buf + len && argc < 1023; p += strlen(p) + 1) argv[argc++] = p;
    argv[argc] = NULL;
    signal(SIGCHLD, SIG_DFL);
    pid_t k = fork();
    if (k == 0) {
        setpgid(0, 0);
        for (int i = 0; i < 3; i++) dup2(fds[i], i);
        for (int i = 3; i < 1024; i++) close(i);
        run_as(argc, argv);
    }
    for (int i = 0; i < 3; i++) close(fds[i]);
    for (;;) {
        int st;
        if (waitpid(k, &st, WNOHANG) == k) { rc = WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st); break; }
        struct pollfd p = {c, POLLIN, 0};
        if (poll(&p, 1, 200) > 0) { /* the client sends nothing more: readable = it hung up */
            char x;
            if (read(c, &x, 1) <= 0) { kill(-k, SIGKILL); kill(k, SIGKILL); waitpid(k, &st, 0); _exit(0); }
        }
    }
    if (write(c, &rc, sizeof(rc)) < 0) _exit(1);
    _exit(0);
}

static int daemon_main(void) {
    struct sockaddr_un a;
    socklen_t al = sock_addr(&a);
    if (getuid() != 0) { fprintf(stderr, "su: --daemon needs root\n"); return 1; }
    int probe = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (connect(probe, (struct sockaddr *)&a, al) == 0) { close(probe); return 0; } /* one runs already */
    close(probe);
    if (fork() != 0) return 0;
    setsid();
    int n = open("/dev/null", O_RDWR);
    dup2(n, 0); dup2(n, 1); dup2(n, 2);
    if (n > 2) close(n);
    int s = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (s < 0 || bind(s, (struct sockaddr *)&a, al) || listen(s, 16)) _exit(1);
    signal(SIGCHLD, SIG_IGN); /* handlers reaped by the kernel */
    for (;;) {
        int c = accept(s, NULL, NULL);
        if (c < 0) continue;
        if (fork() == 0) { close(s); serve(c); }
        close(c);
    }
}

/* The app's side: hand stdin/stdout/stderr and argv to the daemon, exit with the command's status. */
static int client_main(int argc, char **argv) {
    struct sockaddr_un a;
    socklen_t al = sock_addr(&a);
    int s = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (s < 0 || connect(s, (struct sockaddr *)&a, al)) {
        fprintf(stderr, "su: the root daemon isn't running (tools/emu/emu.sh starts it)\n");
        return 1;
    }
    size_t len = 0;
    for (int i = 0; i < argc; i++) len += strlen(argv[i]) + 1;
    if (len > MAX_PAYLOAD) { fprintf(stderr, "su: arguments too long\n"); return 1; }
    char *buf = malloc(len), *p = buf;
    if (!buf) return 1;
    for (int i = 0; i < argc; i++) { size_t l = strlen(argv[i]) + 1; memcpy(p, argv[i], l); p += l; }
    int32_t l32 = (int32_t)len;
    int fds[3] = {0, 1, 2};
    char ctl[CMSG_SPACE(sizeof(fds))];
    memset(ctl, 0, sizeof(ctl));
    struct iovec iov = {&l32, sizeof(l32)};
    struct msghdr m;
    memset(&m, 0, sizeof(m));
    m.msg_iov = &iov; m.msg_iovlen = 1; m.msg_control = ctl; m.msg_controllen = sizeof(ctl);
    struct cmsghdr *h = CMSG_FIRSTHDR(&m);
    h->cmsg_level = SOL_SOCKET; h->cmsg_type = SCM_RIGHTS; h->cmsg_len = CMSG_LEN(sizeof(fds));
    memcpy(CMSG_DATA(h), fds, sizeof(fds));
    if (sendmsg(s, &m, 0) != (ssize_t)sizeof(l32) || write(s, buf, len) != (ssize_t)len) { perror("su: send"); return 1; }
    /* Our copies closed: the command holds them now, so the caller sees EOF when IT ends. */
    int n = open("/dev/null", O_RDWR);
    dup2(n, 0); dup2(n, 1); dup2(n, 2);
    int32_t rc = 1;
    if (read_full(s, &rc, sizeof(rc))) return 1;
    return rc;
}

int main(int argc, char **argv) {
    uid_t caller = getuid();
    if (argc > 1 && !strcmp(argv[1], "--daemon")) return daemon_main();
    if (!allowed(caller)) {
        fprintf(stderr, "su: uid %d not allowed\n", (int)caller);
        return 1;
    }
    if (caller != 0 && caller != 2000) return client_main(argc, argv); /* an app: seccomp forbids setuid here */
    if (setgid(0) || setuid(0)) {
        perror("su: setuid");
        return 1;
    }
    run_as(argc, argv);
    return 127;
}
