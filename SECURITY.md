# Security and privacy

Terra is a local Codex client with optional remote access. It has not received an independent security audit. Treat a paired management device as a trusted operator of the Mac’s development environment.

## Before connecting a phone

- Leave the relay off unless remote access is needed. Use a relay in an account you control. Restrict access to its administration, logs and deployment credentials. Review the [Cloudflare guide](docs/cloudflare.md) or [Node setup](relay/README.md).
- Treat the six-digit code as single-use and short-lived. Compare the **entire verification string** on both screens before granting a device access. Reject mismatches. A relay operator can interfere with pairing, interrupt service or observe routing and timing information.
- Choose the smallest grant. **Read** exposes chat and task content. **Messaging** also allows instructions to be sent to Codex, which can trigger actions under your CLI permissions. **Full controls** additionally permits attachments, chat management, parameters, task actions and responses to approval requests. Direct device messages are separate from AI prompts.
- Keep the Mac and phone locked when unattended. Review each approval in the context of the selected thread. A model response, tool output or downloaded file cannot grant permission to run an action.

## Where data lives

| Location | Data and protections |
| --- | --- |
| Mac | Local SQLite history, drafts, receipts and attachments under `~/Library/Application Support/studio.terra.client/`. The database and app files are not encrypted by Terra. Protect them with OS permissions, disk encryption and private backups. Codex can keep separate records. |
| Native pairing | The Mac uses Keychain. Android stores its record encrypted with a key managed by [Android Keystore](https://developer.android.com/privacy-and-security/keystore). A saved grant expires 30 days after approval. |
| Host profile | Optional `relay.env` is a **plaintext** secret file owned by the Mac user, mode `0600`. The local Worker and Node init commands also produce private plaintext files. Store them like credentials. |
| Android build | Contains its public pairing URL. Build locally. Never embed the host secret or a Cloudflare token. The phone receives chat data in memory and retains local UI preferences. Exported files, clipboard contents and screenshots are outside this boundary. |
| Relay | Forwards encrypted traffic. Sees connection metadata, pairing information, message sizes and timing. The included code maintains routing and expiration state plus revocations, without a chat archive. Cloud hosting and proxy logs have separate retention controls. |
| Model provider | Codex still sends requests according to your account and provider configuration. Running a private relay does not make inference local. |

The application protocol uses P-256 ECDH, HKDF and AES-GCM through Web Crypto. See [secure.js](relay/shared/secure.js) for the implementation. The endpoint verification step matters. WSS protects transport to the relay. It does not remove the need to compare the two screens. A compromised endpoint can access displayed data.

## Operating safely

- A second connection for the same role cannot replace a live peer. Wait for a stale socket to expire after changing networks. Do not approve an unexpected pairing to fix a connection error.
- If a device is lost, use **Unpair** from the remaining device while online. Check revocation and secure the lost device separately. Do not assume a local offline deletion has reached the relay. An expired grant requires a new pairing.
- If a relay host key is disclosed, disconnect and revoke active pairs, rotate the key on your own service, update the private Mac profile and review access logs. Existing device authorizations have a separate lifetime. Key rotation alone is insufficient for revoking a device.
- Protect the Android development signing key. The supplied script uses a debug identity. Use your own protected signing setup for distribution.
- Before sharing code, check the staged files and history. Exclude account directories, private skills, cloud profiles, transcripts, private builds, signing keys and screenshots of actual sessions. A public repository cannot make a previously disclosed key private again.

## Reporting a problem

Use GitHub’s private vulnerability reporting option under this repository’s **Security** tab if available. If unavailable, request a private contact in a public issue without including sensitive details. Share the version, platform, affected feature and a minimal synthetic example privately. Omit tokens, pairing codes, verification strings, hostnames, screenshots of real conversations and local databases.
