#!/usr/bin/env bash
set -euo pipefail

case ${1:-} in
  web) project=android-app ;;
  native) project=android-native ;;
  *) echo 'Usage: bash scripts/android-release.sh web|native' >&2; exit 2 ;;
esac
version=$(node -p 'require("./package.json").version')
[[ $version =~ ^([1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.([1-9]|1[0-9]|20)$ ]]
code=$((BASH_REMATCH[1] * 1000000 + BASH_REMATCH[2] * 1000 + BASH_REMATCH[3]))
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Set ANDROID_HOME}}
tools="$sdk/build-tools/35.0.0"
: "${ANDROID_KEYSTORE_BASE64:?Missing Android signing keystore}"
: "${ANDROID_STORE_PASSWORD:?Missing Android keystore password}"
: "${ANDROID_KEY_ALIAS:?Missing Android key alias}"
: "${ANDROID_KEY_PASSWORD:?Missing Android key password}"

umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p release
printf '%s' "$ANDROID_KEYSTORE_BASE64" | base64 --decode > "$tmp/release.keystore"
unset ANDROID_KEYSTORE_BASE64
(
  unset ANDROID_STORE_PASSWORD ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD
  cd "apps/$project"
  ./gradlew --no-daemon testReleaseUnitTest assembleRelease \
    "-PreleaseVersionName=$version" "-PreleaseVersionCode=$code"
)
apk="luban-android-$1-$version.apk"
"$tools/zipalign" -f 4 "apps/$project/app/build/outputs/apk/release/app-release-unsigned.apk" "$tmp/aligned.apk"
"$tools/apksigner" sign --ks "$tmp/release.keystore" --ks-key-alias "$ANDROID_KEY_ALIAS" \
  --ks-pass env:ANDROID_STORE_PASSWORD --key-pass env:ANDROID_KEY_PASSWORD \
  --out "$tmp/$apk" "$tmp/aligned.apk"
"$tools/apksigner" verify --verbose "$tmp/$apk"
mv "$tmp/$apk" "release/$apk"
