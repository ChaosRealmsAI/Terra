#!/usr/bin/env bash
# Internal preview only. Android SDK tools directly package one Activity and React.
set -euo pipefail
cd "$(dirname "$0")/.."

sdk=""
for root in "${ANDROID_SDK_ROOT:-}" "${ANDROID_HOME:-}" "$HOME/Library/Android/sdk" \
    /opt/homebrew/share/android-commandlinetools /usr/local/share/android-commandlinetools; do
  if [[ -n "$root" && -f "$root/platforms/android-35/android.jar" && -x "$root/build-tools/35.0.0/aapt2" ]]; then
    sdk="$root"
    break
  fi
done
if [[ -z "$sdk" ]]; then
  echo 'Install Android platform 35 and build-tools 35.0.0, then set ANDROID_HOME.' >&2
  exit 1
fi
bt="$sdk/build-tools/35.0.0"
jar="$sdk/platforms/android-35/android.jar"
work="$PWD/build/apk"
dest="$PWD/../release"
node build.mjs
rm -rf "$work"
mkdir -p "$work/classes" "$work/dex" "$dest"

"$bt/aapt2" compile --dir android/res -o "$work/res.zip"
"$bt/aapt2" link --manifest android/AndroidManifest.xml -I "$jar" -A build/web \
  -o "$work/unsigned.apk" "$work/res.zip"
javac --release 8 -encoding UTF-8 -g:none -classpath "$jar" -d "$work/classes" \
  android/src/studio/terra/mobile/*.java
jar cf "$work/classes.jar" -C "$work/classes" .
"$bt/d8" --release --min-api 26 --lib "$jar" --output "$work/dex" "$work/classes.jar"
(cd "$work/dex" && zip -q -X -9 ../unsigned.apk classes.dex)
"$bt/zipalign" -f 4 "$work/unsigned.apk" "$work/aligned.apk"

# Keep a separate local debug identity so preview updates can be installed over each other.
keys="$HOME/.android/terra-mobile-preview"
key="$keys/preview.p12"
if [[ ! -f "$key" ]]; then
  ( umask 077
    mkdir -p "$keys"
    keytool -genkeypair -storetype PKCS12 -keystore "$key" -alias terra-preview \
      -storepass android -keypass android -dname 'CN=Terra Android Preview' \
      -keyalg RSA -keysize 2048 -validity 10000
  )
fi
apk="$work/Terra-Android.apk"
"$bt/apksigner" sign --ks "$key" --ks-key-alias terra-preview --ks-pass pass:android \
  --key-pass pass:android --v1-signing-enabled false --v4-signing-enabled false --out "$apk" "$work/aligned.apk"
"$bt/apksigner" verify --verbose "$apk"
"$bt/zipalign" -c 4 "$apk"
permissions=$("$bt/aapt" dump permissions "$apk")
if [[ $(grep 'uses-permission' <<< "$permissions") != "uses-permission: name='android.permission.INTERNET'" ]]; then
  echo "Expected only INTERNET in relay build" >&2
  echo "$permissions" >&2
  exit 1
fi
cp "$apk" "$dest/Terra-Android-relay.apk"
(cd "$dest" && shasum -a 256 Terra-Android-relay.apk > Terra-Android-relay.apk.sha256)
echo "Relay preview signed, aligned, only INTERNET. $(wc -c < "$apk" | tr -d ' ') bytes"
echo "$dest/Terra-Android-relay.apk"
