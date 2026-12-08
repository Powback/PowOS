#!/bin/bash
# tools/emu/testwin/build.sh: builds the emulator's test window client (AndroidManifest.xml + src/) with the SDK in
# the android-builder image (javac, d8, aapt2, apksigner; its own throwaway signing key under ~/.cache/powos-emu) and
# prints the APK's path. Rebuilt only when a source is newer than the APK. `build.sh chat`: the same sources under
# AndroidManifest-chat.xml (package dev.powos.testchat, the chat alone) -> testchat.apk, ww-keyboard.sh's phone fixture.
# `build.sh player`: under AndroidManifest-player.xml (dev.powos.testplayer, a media session + tone) -> testplayer.apk,
# lock-media.sh's player.
# Already exists - don't hand-roll this app again with mkdir+cat; edit src/ and re-run this script.
# javac MUST stay `-source 8 -target 8 ... -bootclasspath` (android.jar has no module system): `-target 11` or
# `--release` rejects -bootclasspath, and a lambda (`v -> ...`) in src/ fails ("cannot find symbol ...
# LambdaMetafactory.metafactory") because android.jar's bootclasspath has no invokedynamic desugaring - write
# anonymous inner classes in src/*.java instead of lambdas (hit + fixed 2026-10-24, 8 build retries).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
out=$HOME/.cache/powos-emu/testwin; apk=$out/testwin.apk; man=AndroidManifest.xml; mkdir -p "$out"
[ "${1:-}" = chat ] && { apk=$out/testchat.apk; man=AndroidManifest-chat.xml; }
[ "${1:-}" = player ] && { apk=$out/testplayer.apk; man=AndroidManifest-player.xml; }
if [ -f "$apk" ] && [ -z "$(find "$here" -newer "$apk" -type f)" ]; then echo "$apk"; exit 0; fi
docker run --rm -v "$here:/src:ro" -v "$out:/out" -e MAN="$man" -e APK="${apk##*/}" --entrypoint bash android-app-dev-android-builder:latest -c '
  set -euo pipefail; B=/opt/android-sdk/build-tools/35.0.0; J=/opt/android-sdk/platforms/android-36/android.jar
  rm -rf /tmp/t && mkdir -p /tmp/t/classes /tmp/t/dex
  # the javac status decides: its output filtered of warnings, a failed compile fails the build (a `| grep || true`
  # here hid every javac error - d8 then dexed the stale or missing classes, or failed on "no input").
  rc=0; javac -source 8 -target 8 -nowarn -bootclasspath "$J" -d /tmp/t/classes $(find /src/src -name "*.java") > /tmp/t/javac.log 2>&1 || rc=$?
  grep -v "^warning" /tmp/t/javac.log >&2 || true
  [ "$rc" = 0 ] || { echo "javac failed (rc $rc)" >&2; exit "$rc"; }
  "$B/d8" --release --min-api 30 --lib "$J" --output /tmp/t/dex $(find /tmp/t/classes -name "*.class")
  "$B/aapt2" link -o /tmp/t/base.apk -I "$J" --manifest "/src/$MAN"
  (cd /tmp/t/dex && zip -q /tmp/t/base.apk classes.dex)
  "$B/zipalign" -f 4 /tmp/t/base.apk /tmp/t/aligned.apk
  [ -f /out/key.jks ] || keytool -genkeypair -keystore /out/key.jks -storepass testwin -keypass testwin -alias t -keyalg RSA -keysize 2048 -validity 36500 -dname "CN=PowOS emulator test window" >/dev/null 2>&1
  "$B/apksigner" sign --ks /out/key.jks --ks-pass pass:testwin --out "/out/$APK" /tmp/t/aligned.apk' >&2
echo "$apk"
