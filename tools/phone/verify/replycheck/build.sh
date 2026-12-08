#!/bin/bash
# tools/phone/verify/replycheck/build.sh: builds the reply check's test sender (needs-me-reply.sh) (AndroidManifest.xml + src/) with the SDK in
# the android-builder image (javac, d8, aapt2, apksigner; its own throwaway signing key under ~/.cache/powos-replycheck) and
# prints the APK's path. Rebuilt only when a source is newer than the APK.
# Same recipe as tools/emu/testwin/build.sh (keep the two in step).
# javac MUST stay `-source 8 -target 8 ... -bootclasspath` (android.jar has no module system): `-target 11` or
# `--release` rejects -bootclasspath, and a lambda (`v -> ...`) in src/ fails ("cannot find symbol ...
# LambdaMetafactory.metafactory") because android.jar's bootclasspath has no invokedynamic desugaring - write
# anonymous inner classes in src/*.java instead of lambdas (hit + fixed 2026-10-24, 8 build retries).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
out=$HOME/.cache/powos-replycheck; apk=$out/replycheck.apk; mkdir -p "$out"
if [ -f "$apk" ] && [ -z "$(find "$here" -newer "$apk" -type f)" ]; then echo "$apk"; exit 0; fi
docker run --rm -v "$here:/src:ro" -v "$out:/out" --entrypoint bash android-app-dev-android-builder:latest -c '
  set -euo pipefail; B=/opt/android-sdk/build-tools/35.0.0; J=/opt/android-sdk/platforms/android-36/android.jar
  rm -rf /tmp/t && mkdir -p /tmp/t/classes /tmp/t/dex
  # the javac status decides: its output filtered of warnings, a failed compile fails the build (a `| grep || true`
  # here hid every javac error - d8 then dexed the stale or missing classes, or failed on "no input").
  rc=0; javac -source 8 -target 8 -nowarn -bootclasspath "$J" -d /tmp/t/classes $(find /src/src -name "*.java") > /tmp/t/javac.log 2>&1 || rc=$?
  grep -v "^warning" /tmp/t/javac.log >&2 || true
  [ "$rc" = 0 ] || { echo "javac failed (rc $rc)" >&2; exit "$rc"; }
  "$B/d8" --release --min-api 30 --lib "$J" --output /tmp/t/dex $(find /tmp/t/classes -name "*.class")
  "$B/aapt2" link -o /tmp/t/base.apk -I "$J" --manifest /src/AndroidManifest.xml
  (cd /tmp/t/dex && zip -q /tmp/t/base.apk classes.dex)
  "$B/zipalign" -f 4 /tmp/t/base.apk /tmp/t/aligned.apk
  [ -f /out/key.jks ] || keytool -genkeypair -keystore /out/key.jks -storepass replycheck -keypass replycheck -alias t -keyalg RSA -keysize 2048 -validity 36500 -dname "CN=PowOS reply check" >/dev/null 2>&1
  "$B/apksigner" sign --ks /out/key.jks --ks-pass pass:replycheck --out /out/replycheck.apk /tmp/t/aligned.apk' >&2
echo "$apk"
