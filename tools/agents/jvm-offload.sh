#!/usr/bin/env bash
# tools/agents/jvm-offload.sh [gradle task...] — run the Android app's JVM unit tests (default
# :app:testDebugUnitTest) as the apk job of tools/jobs/compose.yml (tools/jobs/job.sh): the same image apk-job.sh
# builds (targets/android/app + shell + PowTerm's java, working state), on the Docker context POW_JOB_CONTEXT names
# (default pow58: .58; not answering within 5 s -> the hub, said so), the job's Gradle home volume, its cpus cap.
#
# WHY: the Mac at load 40-60 times the ship's JVM step out (rc=124); .58 runs it natively on amd64.
# Exit: gradle's rc; 2 = staging or the image build failed. Runs on the warm Gradle pool (tools/jobs/gradle-pool.sh) when
# it's up, the one-shot job otherwise.
#
#   tools/agents/jvm-offload.sh                      # from any directory of a PowOS checkout
#   tools/agents/jvm-offload.sh :app:testDebugUnitTest :owl:test

set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOP=$(git rev-parse --show-toplevel)
AAD=${ANDROID_APP_DEV:-$HOME/Projects/android-app-dev}
[ $# -gt 0 ] || set -- :app:testDebugUnitTest
cd "$TOP"
. "$HERE/../jobs/job.sh"
# Consume the canonical source-built Android inputs; tests never fetch/build Rust implicitly.
. "$TOP/sources/powstream/source.conf"
native=targets/android/app/engine/powstream-native
for input in arm64-v8a/libpowstream_client_core.so include/powstream_client_core.h include/powstream-source-revision; do
  [ -s "$native/$input" ] || {
    echo "jvm-offload.sh: missing PowStream native input $native/$input; run bash sources/powstream/build-android.sh first" >&2
    exit 2
  }
done
[ "$(cat "$native/include/powstream-source-revision")" = "$ANDROID_CLIENT_REV" ] || {
  echo "jvm-offload.sh: stale PowStream native staging; run bash sources/powstream/build-android.sh for the pinned revision" >&2
  exit 2
}
# The warm Gradle pool first (tools/jobs/gradle-pool.sh: no image build, a warm daemon, this worktree's incremental
# state; several worktrees at once). Exit 3 = no pool: the one-shot apk job below. JVM_OFFLOAD_POOL=0 skips the pool.
if [ "${JVM_OFFLOAD_POOL:-1}" != 0 ]; then
  set +e; "$HERE/../jobs/gradle-pool.sh" run "$@"; rc=$?; set -e
  [ $rc = 3 ] || exit $rc
  echo "jvm-offload.sh: no Gradle pool - the one-shot apk job" >&2
fi
t0=$(date +%s)
job_init jvm
src=$(mktemp -d "${XDG_CACHE_HOME:-$HOME/.cache}/powos-jobs-src.XXXXXX")
trap 'job_cleanup; rm -rf "$src"' EXIT
trap 'exit 130' INT TERM HUP
# PowTerm's terminal glue is compiled into the app from android-app-dev's repo (app/build.gradle.kts, POWTERM_SRC).
# The unit tests also read sources beside the app (File("../../...") from targets/android/app/app): KWin's patches +
# PKGBUILD, session/ scripts, the oplus hook - staged too, or those tests fail with FileNotFoundException
# (WebWindowsSwipeCloseTest, GameBoostTest).
job_stage "$src" targets/android/app shell targets/android/pkgs/kwin targets/android/session targets/android/oplus-hook -- targets/android/app/engine/powstream-native targets/android/app/app/bundled-apps targets/android/app/app/shell-build.txt &&
  mkdir -p "$src/_powterm" && (cd "$AAD/projects/powterm/app/src/main/java" && COPYFILE_DISABLE=1 tar -cf - .) | tar -xf - -C "$src/_powterm" ||
  { echo "jvm-offload.sh: staging the source failed" >&2; exit 2; }
job_build apk "$src" || exit 2
set +e
job_run apk -- bash -c 'echo "sdk.dir=$ANDROID_SDK_ROOT" > local.properties
  printf "versionCode=%s\nversionName=%s\n" "$VERSION_CODE" "$VERSION_NAME" > app/version.properties
  ./gradlew --no-daemon -q "$@"; rc=$?
  # -q names no failed test, only how many: each one and its first line, from the reports.
  [ $rc = 0 ] || find . -path "*/test-results/*" -name "*.xml" -exec awk "/<testcase/{t=\$0} /<failure/{print \"FAILED \" t; print \"   \" \$0}" {} + | cut -c1-300
  exit $rc' _ "$@"
rc=$?
echo "jvm-offload.sh: exit $rc on $JOB_CTX in $(( $(date +%s) - t0 )) s" >&2
exit $rc
