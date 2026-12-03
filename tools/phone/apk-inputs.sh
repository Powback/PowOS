# shellcheck shell=bash
# tools/phone/apk-inputs.sh (sourced): the ONE answer to "does going from commit A to commit B need a new APK?", for
# the ship runner (tools/phone/ship.sh, ship-apk.sh) and the emulator lane (tools/emu/emu.sh). git runs in the
# current directory's checkout (the caller cd's into its repo). Before 12-03 the emulator rebuilt the APK for every
# new origin tip (59 builds in 3 h, ~6 min each, check agents waiting 165-515 s) because it had no such predicate.
#
# shell_diff GIT-DIFF-ARGS...: git diff over the shell's payload (no dev/test/tooling; shell-build.txt is generated).
shell_diff() { git diff "$@" -- shell/ ':!shell/dev' ':!shell/test' ':!shell/node_modules' \
  ':!shell/DESIGN.md' ':!shell/push.sh' ':!shell/package.json' ':!shell/package-lock.json' \
  ':!shell/tsconfig.json' ':!shell/.gitignore' ':!shell/shell-build.txt'; }
shell_contains() { git merge-base --is-ancestor "$1" "$2" 2>/dev/null || shell_diff --quiet "$1" "$2" 2>/dev/null; }
# delta A B: shell files changed between A and B, relative to shell/; "+f" exists at B, "-f" deleted.
delta() { shell_diff --name-only "$1" "$2" 2>/dev/null |
  while read -r f; do git cat-file -e "$2:$f" 2>/dev/null && echo "+${f#shell/}" || echo "-${f#shell/}"; done; }
# apk_inputs A B: the APK inputs (Kotlin, resources, the build script) changed between A and B - empty = A's APK
# serves B, with B's shell brought as a shell ship (the phone: shell/push.sh; the emulator: emu.sh shell_layer).
apk_inputs() { git diff --name-only "$1" "$2" -- targets/android/app targets/android/build-app.sh 2>/dev/null | grep -v 'app/version.properties$'; }
# apk_base WANT CANDIDATE...: the first candidate commit whose APK serves WANT - it exists, is WANT or an ancestor of
# it (its shell layer must be the older one: the app serves a pushed layer only when it is at least as new as the APK's
# own shell) and no APK input changed in between. Prints it; exit 1 when none does (then build WANT).
apk_base() { local want=$1 c; shift
  for c in "$@"; do
    [ -n "$c" ] && git cat-file -e "$c^{commit}" 2>/dev/null || continue
    git merge-base --is-ancestor "$c" "$want" 2>/dev/null || continue
    [ -z "$(apk_inputs "$c" "$want")" ] && { git rev-parse "$c^{commit}"; return 0; }
  done
  return 1; }
