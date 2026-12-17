# Development and verification

Use the [desktop prerequisites](../README.md#install-on-mac) on macOS. The Android interface tests use an installed Google Chrome through Playwright Core. OpenSSL creates a temporary certificate for localhost. The local tests below do not require a real phone, a Codex login, a relay account or model calls.

## Local checks

Run these commands at the repository root. The test-only URL is reserved and cannot receive traffic.

```sh
npm ci
(cd mobile && npm ci)
(cd relay && npm ci)
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo test --locked --manifest-path src-tauri/Cargo.toml
(cd mobile && TERRA_PAIRING_URL=wss://relay.example.invalid/ npm test)
node tests/product-ui.mjs
(cd relay && npm test && npm run test:worker && npm run test:ui)
```

| Check | What it exercises |
| --- | --- |
| Rust | Persistence, command receipts, task ownership, notification batching, turn identity, steering, activity expiry, compaction, deletion, permissions and phone actions |
| Mobile | Small and landscape layouts, numeric pairing form, no saved code and no automatic network connection from an unpaired page |
| Desktop UI | Both languages, reload, live status, quiet turns, context compaction, rename and delete using a synthetic IPC adapter |
| Relay | Message framing, single-peer grants, session synchronization, replay-safe requests, profiles, disconnection, revocation and a local Worker |
| Cross-device UI | Shipped desktop and React views over an isolated TLS relay with simulated Codex data. Covers pairing, message bubbles, Markdown, task drawers, read-only grants, long press, follow-ups and reconnection. |

A local test is not a production deployment, an Android hardware test or an independent security audit. The ignored Rust tests, `tests/live-*.mjs` and `relay/tests/deployed.mjs` are opt-in. Inspect them first. They may require a real account, contact a remote host or create billable work. Never point test imports at a live user library.

## Reproduce the documentation images

After the local build, capture the English interfaces into an untracked directory. Use fictional data throughout.

```sh
export TERRA_DOC_SHOTS="$PWD/dist/doc-preview"
node tests/product-ui.mjs
(cd relay && npm run test:ui)
```

Review the images before copying selected PNGs to `docs/images/`. The independent `TERRA_RELAY_SHOTS` diagnostic option can capture test pairing screens. Keep those diagnostic images outside the repository.

## Source map

| Directory | Responsibility |
| --- | --- |
| `desktop/` | Desktop UI, task board, conversation actions, settings and Tauri command bindings |
| `src/` | Shared UI assets, offline Markdown, language and activity labels |
| `src-tauri/src/` | Rust service, database, App Server transport, scheduling and phone request validation |
| `src-tauri/skills/terra-subagent/` | The product’s own coordination instructions, added only to Terra sessions |
| `mobile/src/` and `mobile/android/` | React companion, WebView shell, pairing store and private preview packager |
| `relay/shared/` | Wire protocol, device verification, grants, encrypted streams and session deltas |
| `relay/server/` | Cloudflare Worker, Node relay, local profile helpers |
| `tests/` | Desktop and integration fixtures |

## Source-only publishing

Review `git diff --cached --stat`, filenames, links, binary metadata and new screenshots. Run `npm run check:public` after staging. It checks the Git index and rejects application builds, local configuration, known credential patterns and extra skill files. It is a guardrail. Review the actual contents and any existing Git history yourself before publishing. Never upload personal packages.
