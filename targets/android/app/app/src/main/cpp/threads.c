// Where a thread runs (shell/Threads.kt).
#define _GNU_SOURCE
#include <jni.h>
#include <errno.h>
#include <sched.h>
#include <stdio.h>
#include <unistd.h>

// Core [cpu]'s capacity (the biggest is 1024), or 0: no such core, or a kernel that doesn't say.
static int capacity(int cpu) {
    char path[64];
    snprintf(path, sizeof path, "/sys/devices/system/cpu/cpu%d/cpu_capacity", cpu);
    FILE *f = fopen(path, "re");
    int c = 0;
    if (!f) return 0;
    if (fscanf(f, "%d", &c) != 1) c = 0;
    fclose(f);
    return c;
}

JNIEXPORT jint JNICALL Java_dev_omalauncher_shell_Threads_toBigCores(JNIEnv *env, jclass cls) {
    int n = (int) sysconf(_SC_NPROCESSORS_CONF), least = 0;
    for (int i = 0; i < n; i++) {
        int c = capacity(i);
        if (c && (!least || c < least)) least = c;
    }
    cpu_set_t big;
    CPU_ZERO(&big);
    for (int i = 0; i < n; i++) if (capacity(i) > least) CPU_SET(i, &big);
    int count = CPU_COUNT(&big);
    if (count && sched_setaffinity(0, sizeof big, &big)) return -errno;
    return count;
}
