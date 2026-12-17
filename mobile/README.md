# Terra for Android

This companion displays chats and tasks from a running Mac. Codex stays on the Mac. Pair with a six-digit code, then choose **Chats** or **Settings**. Relay administration stays on the desktop.

<p align="center">
  <img src="../docs/images/android-chat.png" width="31%" alt="Chat with separate Send and Stop controls">
  <img src="../docs/images/android-compact.png" width="31%" alt="Compaction in the chat header and timeline">
  <img src="../docs/images/android-tasks.png" width="31%" alt="Chat task drawer">
</p>

## Build

Use Node.js 22.12+, npm, JDK 17, Android SDK Platform 35, Build Tools 35.0.0, `zip` and `shasum`. Set `ANDROID_HOME` if your SDK is outside the usual macOS locations. The app requires Android 8.0 (API 26) or later and an up-to-date Android System WebView. Install Chrome for the headless UI tests.

From the repository root, replace the placeholder with the public WSS endpoint from [your own relay](../docs/cloudflare.md).

```sh
cd mobile
npm ci
npm test
TERRA_PAIRING_URL='wss://relay.example.invalid/' npm run apk
(cd ../release && shasum -a 256 -c Terra-Android-relay.apk.sha256)
```

`npm test` uses a reserved test address in a clean checkout. `npm run apk` requires an explicit address or a single line in ignored `mobile/pairing.local`. The environment variable wins. Keep the scheme, hostname and path consistent with the desktop pairing service. Never set `TERRA_PAIRING_URL` to an access key.

The package script uses the Android SDK directly. It bundles React, the shared local Markdown renderer, icons, styles and one WebView activity. It verifies the signature, ZIP alignment and the sole manifest permission, `INTERNET`. The generated package ID is `studio.terra.mobile`.

## Install privately

The preview script creates a development signing key in `~/.android/terra-mobile-preview/` using the standard Android debug password. Protect that directory. Use a separately managed release signing process for a distribution of your own. The public project does not distribute signed binaries.

On a device you own and have authorized for Android development, pick its serial from `adb devices`. Replace the placeholder below. You can also copy the APK privately and use Android’s installer.

```sh
adb -s YOUR_SERIAL install -r ../release/Terra-Android-relay.apk
adb -s YOUR_SERIAL shell am start -n studio.terra.mobile/.MainActivity
```

For updates, keep the package ID and original signing key. If Android reports a signing mismatch, stop and check the key. Uninstalling or clearing data removes the saved pairing. A personal APK exposes its configured hostname to anyone who can inspect it.

## Use

- **Pair.** On Mac, choose **Settings → Phone & relay → Generate code**. Enter the six digits on Android. Verify both strings before approving access on Mac. Each installation supports one peer at a time. A native pairing lasts 30 days from approval.
- **Chats.** Tap a chat to open it. With management access, create a chat using a configured Mac account and workspace. Choose a model, reasoning effort or Fast if available. Long-press a chat to pin, rename or delete it. Deleting affects Terra on the Mac and requires confirmation.
- **Steer.** While a turn is running, Send adds instructions. Stop targets that specific turn. The activity indicator fades after ten quiet seconds. Explicit context compaction remains visible until the provider finishes or the turn ends.
- **Tasks.** Tap the task count, then select a task. The drawer belongs to the current chat. Switch chats in the drawer, inspect results, follow up or manage a schedule according to your grant.
- **Messages.** Each assistant reply has a Markdown bubble. Scroll wide tables and code horizontally. Copy code or expand a long response to copy its complete source. User input and computer messages remain plain text. Links open in an external app.
- **Settings.** Pick English or Simplified Chinese, check weekly usage, send a direct message to the computer, see permissions and expiry, or unpair. Direct messages do not go to Codex.

A foreground connection can recover after a network switch. Android may suspend a background WebView. Reopen the app with the Mac online to catch up. If the relay address changes, check the build endpoint before generating another code.
