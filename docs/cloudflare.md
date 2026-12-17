# Run a Terra relay in your Cloudflare account

Desktop Terra works without a relay. Use this guide only if you want the Android companion. It creates a [Worker and a SQLite-backed Durable Object](https://developers.cloudflare.com/durable-objects/get-started/) under **your account**. You choose the name, endpoint and access policy. Review [Cloudflare pricing](https://developers.cloudflare.com/workers/platform/pricing/) before deploying. A [self-hosted Node.js server](../relay/README.md) is another option.

If you are assisting someone, ask whether they want remote access and obtain approval for the target account, name, route and costs. Stop after the local checks until they agree to deploy. No maintainer account, relay, API token or prebuilt APK is provided.

## 1. Prepare a private host key

Start at the root of your checkout on the Mac. Use a supported Node.js release and [Wrangler v4](https://developers.cloudflare.com/workers/wrangler/install-and-update/). The examples use `npx`. A locally installed `wrangler` also works. The dry run was checked with Wrangler 4.114.0.

```sh
cd relay
npm ci
npm test
npm run test:worker
npm run init:worker
```

`init:worker` creates `relay/.env.terra-worker` once with owner-only permissions. It contains a random `TERRA_RELAY_KEY`. Keep this private file on the operator’s machine. Back it up securely. Do not paste the key into chat, the Android build, a command argument, a screenshot or `wrangler.toml`. The host key is independent of your Cloudflare login and the short pairing code.

## 2. Check the deployment locally

Pick a **new Worker name** in your account. Replace the example and keep the same shell for the remaining commands.

```sh
export WORKER_NAME=your-unique-terra-relay
npx wrangler@4 deploy --dry-run --name "$WORKER_NAME" --secrets-file .env.terra-worker
```

Review [wrangler.toml](../relay/wrangler.toml). The `TERRA_HUB` binding connects to the `TerraHub` class. Keep the initial SQLite migration and `TERRA_PHONE_CODE = "1"`. The WebSocket path is `/` by default. If you change `TERRA_RELAY_PATH`, include that exact path in both clients. Pick a public path without credentials, query parameters or fragments. A custom domain is optional.

## 3. Deploy after approval

These commands log in and make changes to Cloudflare. Select the intended account. If multiple accounts are available, use Wrangler’s account selection or set `CLOUDFLARE_ACCOUNT_ID` in this shell only. Check that the Worker name does not target any existing service.

```sh
npx wrangler@4 login
npx wrangler@4 whoami
npx wrangler@4 deploy --name "$WORKER_NAME" --secrets-file .env.terra-worker
```

The [secrets file option](https://developers.cloudflare.com/workers/configuration/secrets/#upload-secrets-alongside-code) uploads the host key as a Worker secret alongside the code. Keep the key out of plain-text Worker variables. Future deploys use the same account, name and secret. Do not generate a new key for routine code updates.

Use the HTTPS hostname Wrangler reports or a [domain routed to your Worker](https://developers.cloudflare.com/workers/configuration/routing/). Change the scheme to `wss://`. The following address is deliberately unusable. Replace it with **your** hostname and path.

```sh
export TERRA_RELAY_URL='wss://relay.example.invalid/'
```

## 4. Connect the Mac

While still in `relay/`, install a local profile. This step reads the ignored key file and writes a private file without displaying the key.

```sh
npm run profile -- worker "$TERRA_RELAY_URL"
```

The command creates `~/Library/Application Support/studio.terra.client/relay.env` with mode `0600`. This is a **local plaintext file**. Protect the account, disk and backups. The command refuses to overwrite an existing profile. To change providers, unpair first, quit Terra when idle, review the old file locally and move it to a private backup location before installing a new one.

Restart Terra when active work is finished. Open **Settings → Phone & relay** on the Mac and choose **Test connection**. Manual setup is also possible there. Terra can remember the address. A key entered in the form is used for that connection.

## 5. Build and pair Android

Use the same public endpoint. These commands assume the [Android build requirements](../mobile/README.md#build) are installed.

```sh
cd ../mobile
npm ci
npm test
TERRA_PAIRING_URL="$TERRA_RELAY_URL" npm run apk
```

The endpoint is visible inside an APK. Keep personal packages private. The phone never needs the host key or a Cloudflare account.

1. Install the APK on your own Android device. On Mac, click **Generate code**.
2. Enter that six-digit code on Android within two minutes. Compare the full verification strings on both devices. Reject the attempt if they differ.
3. On Mac, choose the minimum permission needed and select **Codes match, approve**. Use **Full controls** only if you intend to allow management and approvals.
4. Select **Test round trip**. A round-trip receipt tests the pairing without sending a prompt to Codex. To check network independence, switch the phone to cellular data, keep Terra open on both devices and repeat the check.

## Troubleshooting and removal

| Symptom | Check |
| --- | --- |
| 503 from Worker | The Worker secret is absent or malformed. Check the selected account and Worker name. |
| 404 or handshake failure | Compare the exact WSS path, certificate, hostname, network and WebSocket support. A normal browser GET is not a connection test. |
| Mac sees no profile | Check file ownership, mode `0600`, both fields and the app restart. The profile is read at startup. |
| Phone never finds the code | Check the APK’s build endpoint, `TERRA_PHONE_CODE`, clock and code expiry. Generate a new code if necessary. |
| Duplicate connection (4010) | Close the extra client and let the previous connection expire after a network change. It cannot take over a live slot. |
| Pairing has expired | Pair again. Native authorization expires 30 days after approval, even if you reconnect frequently. |

To retire a relay, unpair online, remove the local profile and private key files when no longer needed, and review the Worker, routes, Durable Object data and billing in your own account. Coordinate with any other users of the service before removing shared infrastructure. See [the security notes](../SECURITY.md) for key rotation and device loss.
