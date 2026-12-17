# Terra relay

The relay connects one phone and one Mac over outbound WebSockets. The desktop owns Codex, task execution, permissions and history. The phone only needs a pairing code. Each installation has one active pairing. Separate pairs may share the same operator’s relay.

Use a service under your control. The project includes two implementations of the same protocol.

| Option | Choose it when | State |
| --- | --- | --- |
| [Cloudflare Worker and Durable Object](https://github.com/ChaosRealmsAI/Terra/blob/main/docs/cloudflare.md) | You want a managed WSS endpoint | Connection state and a SQLite table for time-limited revocations |
| Node.js | You manage a host, TLS and a persistent volume | In-memory connections and a local revocation file |

## Node.js on your own server

Install Node.js 22.12 or newer and npm. Run the commands below from `relay/`. A TLS reverse proxy on the same host is the simplest setup.

```sh
npm ci
npm test
npm run init
npm start
```

`npm run init` creates a private `.dev.vars` file, leaves an existing file intact and enables code pairing for new installations. The process binds to `127.0.0.1:8787` by default. Forward an HTTPS route to that loopback service with WebSocket upgrades enabled. Preserve the path and use a certificate trusted by both devices. For a direct TLS listener, set both certificate paths before changing the bind address. Non-loopback plaintext listeners are rejected.

| Environment variable | Purpose |
| --- | --- |
| `TERRA_RELAY_KEY` | Required private host key, 24–128 URL-safe letters, digits, underscores or hyphens. Generate a random value with the init command. |
| `TERRA_PHONE_CODE` | Set to `1` for phone code entry. |
| `TERRA_RELAY_HOST`, `TERRA_RELAY_PORT` | Node bind address and port. |
| `TERRA_RELAY_PATH` | Exact WebSocket path, default `/`. |
| `TERRA_TLS_CERT`, `TERRA_TLS_KEY` | Node certificate chain and private key file paths. |
| `TERRA_BLOCKS_FILE` | Revocation data, default `.terra-blocks.json`. Keep it on a private, writable, persistent volume. |
| `TERRA_ALLOWED_ORIGINS` | Optional comma-separated web origins for a controlled web deployment. Native app origins are handled by the host. |

Use a single Node process for a given endpoint. Its in-memory pairing state is local to the process. A load balancer sending the peers to independent Node instances will split the session.

### Set up the desktop

Use **Settings → Phone & relay** on Mac. Enter the WSS endpoint and host key locally or, if the private Node key file is already on that Mac, provision a profile without displaying the secret. Substitute your public WSS address.

```sh
npm run profile -- node wss://relay.example.invalid/
```

For a Cloudflare setup, use `npm run init:worker` and `npm run profile -- worker` as described in the [Cloudflare guide](https://github.com/ChaosRealmsAI/Terra/blob/main/docs/cloudflare.md). The two providers use separate local files. Keep server private keys, Cloudflare tokens and the host key off the phone.

Build the [Android app](https://github.com/ChaosRealmsAI/Terra/blob/main/mobile/README.md) against the matching public endpoint. No public relay is preselected. Advanced deployments may use a separate pairing directory and a desktop-selected relay. A code can redirect once. Both services must support code pairing.

### Pairing and verification

1. Choose **Generate code** on the Mac and enter the six digits on Android within two minutes.
2. Compare the full verification string on the two devices. Approve only if both match. Choose read access, messaging or full controls.
3. Use **Test round trip** on Mac. Use **Phone messages** and **Computer messages** for direct, non-AI messages.
4. If changing devices, unpair first. A second live connection cannot evict the existing connection for that role. After a network change it can take time for an old socket to close. Saved native pairings expire 30 days after approval.

## Test locally

`npm test` runs the protocol and profile tests. `npm run test:worker` runs the Worker in Miniflare, including reconnect, exclusivity and revocation. Full interface tests require the complete repository and the [development prerequisites](https://github.com/ChaosRealmsAI/Terra/blob/main/docs/development.md).

`npm run test:deployed -- --live` is an optional network test. It reads `TERRA_RELAY_URL` and `TERRA_RELAY_KEY` from the process environment. Only run it with permission against a dedicated endpoint. It creates temporary test pairs and expiring revocations. Keep test secrets out of shell history and logs.
