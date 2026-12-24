// tools/emu/nosve.c: hides the emulator's false SVE2 flags from the Linux side (/etc/ld.so.preload there; linux.sh).
// HACK: the emulator on Apple M4 has no SVE, but its 6.6.66 kernel still lists sve2.
// OpenSSL believes it: pacman, curl and KWin died of SIGILL at start. Real fix: a guest kernel with "arm64: Filter out
// SVE hwcaps when FEAT_SVE isn't implemented" (6.6.7x stable), or an emulator that hides SME.
#define _GNU_SOURCE
#include <dlfcn.h>
#include <sys/auxv.h>

#define SVE (1UL << 22)      // AT_HWCAP
#define SVE_FAMILY 0x1e7eUL  // AT_HWCAP2 bits 1-6 (sve2, sveaes ... svesm4) and 9-12 (svei8mm ... svebf16)

unsigned long getauxval(unsigned long type) {
  static unsigned long (*real)(unsigned long);
  if (!real) real = (unsigned long (*)(unsigned long))dlsym(RTLD_NEXT, "getauxval");
  unsigned long v = real(type);
  return type == AT_HWCAP2 && !(real(AT_HWCAP) & SVE) ? v & ~SVE_FAMILY : v;
}
