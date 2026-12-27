package dev.omalauncher.shell

/** JNI binding, see cpp/threads.c. */
object Threads {
    init {
        System.loadLibrary("threads")
    }

    /** The calling thread runs on the cores above the smallest capacity only: how many, 0 when all are alike, or -errno. */
    @JvmStatic external fun toBigCores(): Int
}
