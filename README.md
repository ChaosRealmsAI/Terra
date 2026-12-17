![Terra desktop showing one Codex chat with its live Monitor, Terra Subagent and Loop board on the right](docs/images/desktop.png)

# Terra for Codex

**Give Codex a job. Keep talking while it runs. Get the result in the same chat.**

Terra is an independent, open-source macOS app that turns a Codex chat into a dispatcher. Start a build, split a review across workers, watch a process or schedule a follow-up. Each chat has its own task board. An optional Android companion lets you steer the same conversation from your phone.

[Install on Mac](#install-on-mac) · [For Codex and AI assistants](#for-codex-and-ai-assistants) · [Android](mobile/README.md) · [Self-host a relay](docs/cloudflare.md) · [How it works](docs/design.md)

## One request, several things happening

> Run the test suite in the background. Have a second Codex session review the API changes. Watch the staging log for new errors. Check back in 15 minutes and tell me what needs a decision.

| You see | What Terra does |
| --- | --- |
| A command under **Monitor** | Starts the test run and delivers a completion event with its exit status. |
| A row under **Terra Subagent** | Opens a child session with its own history. You can inspect its work or follow up in that same session. |
| A live log watcher | Sends matching changes to the original chat. You can stop the watcher independently. |
| A reminder under **Loop** | Delivers the scheduled prompt once or on a recurring schedule while the Mac is running Terra. |
| Small events between message bubbles | Keeps dispatches, failures and results visible without flooding the main conversation with command output. |

The idea comes from using [Claude Code’s background tasks](https://code.claude.com/docs/en/interactive-mode) and [scheduled work](https://code.claude.com/docs/en/scheduled-tasks). Terra brings those workflows together in a visual harness for [Codex App Server](https://developers.openai.com/codex/app-server/). When work finishes, an event wakes the original chat or joins its current turn. You can close the window and keep Terra running in the menu bar.

## Install on Mac

**Source only.** This repository ships no APK, signed application, account, relay address or shared service. You can use the entire desktop workflow without a phone or Cloudflare.

1. Use macOS 13 or later. Install Xcode Command Line Tools, current stable Rust with Cargo, Node.js 22.12+ with npm, and [Codex CLI](https://developers.openai.com/codex/cli/). Make sure `codex --version` works and sign in through your usual CLI. The optional `wcodex` account launcher is only needed if you use it.
2. Build and run the desktop app from a source checkout.

```sh
git clone https://github.com/ChaosRealmsAI/Terra.git
cd Terra
npm ci
npm run build
cargo run --locked --manifest-path src-tauri/Cargo.toml --bin terra
```

3. Open **New chat**, choose a project you trust and send a small request. Try “Use Terra to run `git status --short` in the background and report the result in this chat.” Review any approval prompt. Your CLI controls model access and usage charges.
4. To build a local app you can keep, quit the development instance first. Install the Tauri v2 CLI if needed, then build.

```sh
cargo install tauri-cli --version '^2' --locked
npm run build:mac
open src-tauri/target/release/bundle/macos/Terra.app
```

This is a locally signed development app. You can copy it to Applications when it is closed. Keep your working directory and existing installation intact when upgrading. A second instance cannot open the same data directory.

## Features

- **Keep steering.** Send another instruction during an active turn. Send and Stop stay side by side. An idle turn shows *Awaiting updates* after ten seconds without activity. *Compacting context* is driven by Codex events. Each AI reply gets a separate Markdown bubble with copy controls.
- **See what belongs together.** Switch chats without stopping work. Review child conversations, commands, schedules, monitors, task receipts and attachments. Resume a child by its Terra ID. Review uncertain deliveries before retrying.
- **Use your setup.** Terra uses your local CLI, project instructions, configured permissions and enabled skills. It adds tool definitions and a [small Terra coordination guide](src-tauri/skills/terra-subagent/SKILL.md). Pick an account, workspace, model, reasoning effort and Fast mode when supported. Weekly usage appears when the account reports it.
- **Manage the library.** Pin a chat. Double-click a name on Mac or long-press a chat on either device to rename or delete it. Delete requires confirmation and an idle chat. It removes Terra’s local history, associated tasks and unshared attachments. Your project files and original Codex history remain.
- **Choose a language.** English and Simplified Chinese are available in Settings on each device. The choice is local. Messages, code and model responses retain their original language.

## Take a chat with you

<p align="center">
  <img src="docs/images/android-chats.png" alt="Android chat list" width="30%">
  <img src="docs/images/android-chat.png" alt="Android chat with Markdown replies, Stop and Send" width="30%">
  <img src="docs/images/android-tasks.png" alt="Per-chat task drawer on Android" width="30%">
</p>

The screenshots show the actual app interfaces with fictional project data. The phone has **Chats** and **Settings**. Tap the task count in a chat to open its drawer. Settings holds weekly usage and computer messages. The Mac runs Codex and stores the history.

For remote access, use a relay **you control**. We recommend a [Cloudflare Worker with a Durable Object](docs/cloudflare.md). A [Node.js relay](relay/README.md) is also available. Build [your own Android companion](mobile/README.md) for the same public pairing endpoint. The phone user enters six digits. Check the verification string on both screens before approving a permission level on the Mac.

Each installation pairs with one peer at a time. Native pairing lasts up to 30 days from approval. Reconnecting does not renew it. The Mac must be running and online. Android may suspend the app in the background. See [security and privacy](SECURITY.md) before granting control.

## For Codex and AI assistants

If someone asks you to install Terra, start by explaining that **Terra coordinates local Codex work from a macOS chat and an optional Android companion**.

1. Check prerequisites and use [Install on Mac](#install-on-mac). Preserve existing Codex profiles, skills, project instructions, approval rules, workspaces and app data. Verify the UI with the local checks in [Development](docs/development.md). Ask before starting a billable model turn.
2. **Leave the relay off by default.** Before any remote setup, ask the user this question.

   > Do you want Android access? I recommend a relay in your own Cloudflare account so you control the endpoint and its operational data. It can incur charges. Should I keep Terra desktop-only, set up your Cloudflare relay, or use an existing WSS endpoint you control?

3. Wait for a decision. For Cloudflare, confirm the target account, Worker name, route and permission to deploy. Follow [the relay guide](docs/cloudflare.md) and [Android build guide](mobile/README.md). Use the user’s own account and local secret storage. Keep credentials out of chat, commits, screenshots and the APK. The pairing endpoint itself is readable from a built APK.
4. Keep device approval with the user. Explain each permission level and ask them to verify the matching strings. Test a round trip and show what was installed. Never publish a personal build, private skill directory, session log or relay configuration.

## Project

[Architecture and events](docs/design.md) · [Development and tests](docs/development.md) · [Relay reference](relay/README.md) · [Security](SECURITY.md) · [Third-party notices](THIRD_PARTY.md)

Terra is an independent project. Codex access and third-party services are provided separately.

[MIT license](LICENSE) © 2026 ChaosRealmsAI
