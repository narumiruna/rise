# Rise

Rise is a Telegram assistant on Cloudflare Workers. The React/Radix admin page and Telegram addressing rules are adapted from Sumire.

## Architecture

The Worker checks permissions with the shared `ChatAccess` Durable Object. It queues approved questions in the chat's `ChatSession` Durable Object so Telegram doesn't have to wait for the model.

Each `ChatSession` runs Pi Durable on an alarm and stores both the queue and chat history in its own SQLite database.

```mermaid
flowchart TB
    Telegram <-->|Webhook / command reply| Worker[Rise Worker]
    Admin[Admin page] -->|Admin session cookie| Worker
    Automation -->|Bearer token when enabled| Worker

    subgraph DOs[Durable Objects]
        Access["ChatAccess (shared)"]
        Broker["ToolBroker (shared)"]
        subgraph Session["ChatSession (per chat)"]
            direction LR
            Handler[Message handler] -->|Run on alarm| Pi[Pi Durable]
            Handler <-->|Queue| DB[(SQLite)]
            Pi <-->|Chat history| DB
        end
    end
    Worker -->|Admin authentication and chat access| Access
    Worker -->|Queue approved questions| Session
    Access <-->|Login and refresh| OAuth[OAuth providers]
    Access <-->|Policy checks and credentials| Session
    Session -->|sendMessage| Delivery[Telegram Bot API]
    Session <-->|AI binding| AI[Workers AI]
    Session <-->|HTTPS| External[Pi providers]
    Session <-->|HTTPS| Custom[Approved custom endpoints]
    Access <-->|Pool management and permission checks| Broker
    Session <-->|File tool calls and results| Broker
    Local[Self-hosted worker] <-->|Outbound WebSocket| Broker
    Local <--> Files[(Local workspace)]
```

### Project Structure

Run npm commands at the repository root.

- [Telegram bot and Worker](apps/bot/src)
- [Admin page](apps/web/src)
- [Shared API contracts](packages/contracts/src)
- [Self-hosted worker and Compose generator](worker)

## Quick Start

### Prerequisites

Run `npm ci` at the repository root. You need a Cloudflare account and, for a new installation, a dedicated Telegram bot from [BotFather](https://t.me/BotFather).

### Deployment

No tunnel is needed for the `workers.dev` URL.

If your existing Worker is not named `rise`, follow [Worker Migration](#worker-migration) before deploying. For other upgrades, review [Upgrades and Recovery](#upgrades-and-recovery).

1. Set `CLOUDFLARE_ACCOUNT_ID` in the shell. If the root `.env` file does not exist, copy [`.env.example`](.env.example) to `.env`. Set `CLOUDFLARE_API_TOKEN` in `.env` for Wrangler. Never commit `.env` or `.secrets.production`. Never upload `.env` as a secrets file.
2. Prepare `.secrets.production` at the repository root. If upgrading from `.dev.vars.production`, rename that file and move only `BOT_TOKEN` from `.env` into it. Preserve the existing secret values.

   Do not reuse a polling bot's token. For a new deployment only, generate independent admin and webhook secrets:

   ```sh
   (umask 077; set -C; printf 'ADMIN_TOKEN=%s\nWEBHOOK_SECRET=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .secrets.production)
   ```

   Add `BOT_TOKEN` to `.secrets.production` as `BOT_TOKEN=value`. Run `chmod 600 .env .secrets.production` for both new and existing deployments.

3. Check the deployment, then deploy the Worker and register the Telegram webhook:

   ```sh
   npm run deploy -- --dry-run
   npm run deploy -- --webhook
   ```

If registration fails, see [Webhook Registration](#webhook-registration).

### Verification

1. Send `/id` in a private chat with the bot.
2. Open the Worker's HTTPS URL. Sign in with `ADMIN_TOKEN` and approve the returned `chat_id`. You can dismiss the optional passkey prompt without interrupting setup.
3. Send a question and confirm that the bot replies.

## Usage

In groups, mention the bot or reply to it. Address commands to the bot, for example `/id@YourBot` or `/stats@YourBot`.

Use `/stats` to check the message count and `/reset` to start a new conversation.

## Configuration

Choose **Language** on the sign-in page or in the navigation menu to switch between English, Traditional Chinese (Taiwan) and Japanese without reloading. Rise remembers your choice in this browser, even after sign-out. If storage is blocked, the choice lasts until you reload.

Without a saved choice, Rise uses the first supported browser language. All Chinese variants use Traditional Chinese (Taiwan). If no language matches or a translation is missing, Rise uses Traditional Chinese (Taiwan). The Worker sends provider availability explanations in English regardless of the selected language. This setting does not change Telegram replies.

All approved chats share the provider account and its costs.

### Admin Sign-In

New installations and upgrades start with `ADMIN_TOKEN` enabled. Use a stable HTTPS URL. The first eligible token sign-in shows a one-time prompt in **Chat Management**. Select **Go to Security Settings** or open **Security Settings** later. Dismissing the prompt applies to the shared admin account, not just this browser.

1. Optionally enter a name, choose **Create passkey** and follow the browser prompt. Use a current browser with WebAuthn support. No identity provider is required. Keep `ADMIN_TOKEN` in the deployment secrets even if you disable token sign-in.
2. Sign out and select **Sign in with a passkey**. A session survives page reloads and expires after seven days. Sign out on shared devices to revoke the session immediately.
3. To add another passkey, use **Security Settings**. Rise asks you to verify again if your last verification was five or more minutes ago. To remove a passkey, verify again. Removal revokes its Rise sessions but does not necessarily delete the copy in your password manager.

**Passkey-only mode:** Before switching off **Admin token**, check for integrations that send `Authorization: Bearer <ADMIN_TOKEN>` and register a backup passkey if possible. Verify with a registered passkey to confirm. This disables token sign-in, token reauthentication and Bearer access to all admin APIs. It revokes token sessions, including the one you used to change the setting; Rise continues your session with the verified passkey. Telegram webhooks and provider credentials are unaffected.

You cannot remove the last passkey while token access is off. Verify with a passkey to turn it back on. This also restores Bearer access with the current token. If the token may be compromised, [rotate it](#admin-access-recovery) instead.

### Self-hosted file tools

Both **Local Node.js** and **Docker Compose** run [Cloudflare Computer](https://github.com/cloudflare/computer) in a local `workerd` process. Each chat has a separate virtual `/workspace` backed by a SQLite Durable Object. Neither option mounts a host workspace. The Node.js bridge connects to Rise over HTTPS and an outbound WebSocket. No inbound port or Docker socket is needed. Chat and Cloudflare inference do not require a worker.

1. On your deployed HTTPS site, open **Worker Pools**. Select **Add worker** to create `default` on first use, or **Create pool** and add a worker there. **Use one worker per pool** for consistent storage. Any available worker can receive a call, and Rise does not synchronize files across workers.
2. Choose how to run workerd. Create a new private directory outside the repository for each registration. Download the files listed below for your option, or select **Copy** and save each file with its original name.
3. Check that `RISE_URL` in `worker.env` is the HTTPS origin of your Rise site. Keep `registration-token` private. It works once for this pool and expires after 15 minutes. Never use `ADMIN_TOKEN` on a worker.

#### Local Node.js

On macOS or Linux, save `worker.env` and `registration-token` in your private directory, for example `$HOME/rise-computer`. With Node.js 26 or later, run these commands at the Rise repository root and leave the bridge running:

```sh
npm ci
npm run worker:computer -- "$HOME/rise-computer"
```

Restart the bridge after editing `worker.env`. The original command with a URL before the directory still works. If `worker.env` exists, its URL must match the command URL. Keep your existing directory and credential. Nodes with the original shared storage layout queue jobs across all chats to avoid concurrent access to the same SQLite database.

#### Docker Compose

Save `compose.yaml`, `worker.env` and `registration-token` in the same private directory. Use a unique Compose project name for each worker. With Docker Compose 2.17 or later and BuildKit, run:

```sh
docker compose up -d
docker compose logs --tail 20 worker
```

The first start builds the image from the embedded Dockerfile and downloads dependencies from npm. No checkout or local Node.js installation is needed. The container runs as UID 1000 and must be able to read the two read-only files, `worker.env` and `registration-token`. Keep both in place. After editing `worker.env`, run `docker compose up -d --force-recreate`.

The named `state` volume holds the credential and chat workspaces. Recreating the container preserves them. **Do not run `docker compose down -v` unless you intend to erase this data.**

**Upgrading from the host-directory worker:** Keep the same Compose project and `state` volume. Replace `compose.yaml` and update `worker.env` to use only the tools listed below. Remove any separate `grep` grant. Run `docker compose up -d --build`. Rise does not mount, import or delete the old `./workspace` directory.

#### Tools and storage

Both options use the same defaults in `worker.env`:

```dotenv
RISE_URL=https://rise.example.com
RISE_NAME=workerd
RISE_TOOLS=bash,read,write,edit
RISE_CAPACITY=1
```

`RISE_CAPACITY` accepts 1–8 concurrent jobs. Jobs for the same chat run one at a time. Remove tools from `RISE_TOOLS` to restrict the worker. For example, `RISE_TOOLS=read` makes it read-only. The virtual shell can run `grep`, but workerd does not provide a separate `grep` tool.

1. Check for **Online** in **Worker Pools**. In **Chat Management → Tools**, grant a trusted private chat only the tools it needs for this pool. No chat gains access automatically. Each permission change starts a new conversation. Revoking a chat removes its grants.
2. To test all four tools, ask the bot to create `note.txt` with `write`, replace a unique string with `edit`, then run `cat note.txt` with `bash`. Restart the worker and ask it to use `read` to verify the contents. Check **Recent jobs** for each outcome.

**A bash grant alone allows reading, changing and deleting files** in that chat's virtual workspace. The experimental shell uses `just-bash` in a Dynamic Worker with outbound network access disabled. It cannot run host programs or native binaries. This is not an OS sandbox for untrusted tenants. In a group, all participants who can address the bot can use the granted tools.

The file tools use paths relative to `/workspace` and accept UTF-8 text up to 64 KiB. `write` only creates files. `edit` requires exactly one match and can disclose file contents. Tool output is limited to 16,000 UTF-16 code units.

The bridge keeps `.rise-credential` outside the virtual filesystem. Durable Object files in `.rise-computers/` survive restarts, chat resets and permission changes. Use disposable data and monitor disk space. If a credential is lost or compromised, select **Delete worker** in **Worker Pools**, stop the old worker and register a new one in a new directory or Compose project. Revoking the worker disconnects it but does not erase local data.

#### Connection troubleshooting

For Docker, run `docker compose logs --tail 20 worker`. For local Node.js, check the bridge output. If you only see `Worker disconnected; retrying`, update the bridge or replace `compose.yaml` with the latest version and run `docker compose up -d --build` in the same project. Keep the `state` volume.

- **WebSocket upgrade, HTTP 401:** Check that the registered worker still exists in **Worker Pools** and that your proxy forwards the Authorization header. The bridge reuses its saved credential before checking `registration-token`. Replacing the token alone does not change the worker identity.
- **WebSocket upgrade, network error or timeout:** Check DNS, TLS and outbound access to `RISE_URL` from the worker. A proxy must allow WebSocket upgrades on `/api/worker/connect`.
- **Waiting for ready, close 1008:** Check that the Rise deployment supports the tools in `worker.env`.
- **Close 4001 or 4003:** Another connection replaced this worker (4001), or an administrator revoked it (4003). Run only one bridge per credential.

Share only status and error codes when troubleshooting. Never share the token or `.rise-credential`.

#### Pools and jobs

**Delete a pool:** In **Chat Management**, remove any tool permissions that refer to the pool. In **Worker Pools**, delete its workers, then select **Delete pool** and confirm. Unused registration tokens for that pool stop working, even if you create a pool with the same name.

The broker returns unavailable if no matching worker has a free slot. Each assignment expires after 15 seconds. `/reset` cancels pending calls and discards late replies. Cancellation cannot undo a write. If the outcome is unknown, check the file before requesting another write. Before rolling back, disable grants, delete workers, stop the workers and preserve the Durable Object storage.

### Credentials and Device Login

To save API keys or OAuth grants, set `ENCRYPTION_KEY` in `.secrets.production` before deploying. Use the **same value** across deployments. If upgrading from `CODEX_ENCRYPTION_KEY`, rename it without changing the value. For a **new setup only**, generate a separate 32-byte random key:

```sh
test -f .secrets.production && ! grep -Eq '^(CODEX_)?ENCRYPTION_KEY=' .secrets.production &&
  openssl rand -hex 32 | awk '{print "\nENCRYPTION_KEY=" $0}' >> .secrets.production
```

- **Device login:** Never share the device code or send it to Telegram. If a Worker restart interrupts polling, start the login again.
- **Disconnect:** To avoid interrupted replies, switch the bot to another provider before disconnecting the current one. Disconnecting in Rise does not revoke access at the provider.

## Privacy

Rise stores passkey public keys, names and verification metadata in the shared admin Durable Object. It stores session ID digests, not the session cookies. Your authenticator handles the private key and device unlock. Rise does not receive your fingerprint, face data or PIN.

Everyone in a group shares one conversation across all forum topics. The selected provider receives the active conversation, including tool results. File contents can appear in the stored Pi transcript and Telegram replies. The worker receives the tool arguments, not the whole chat. The broker stores token and credential digests and job metadata, not file contents. Admins see the latest 30 job outcomes. New jobs prune metadata older than a day.

`/reset` does not erase stored history. Neither does pausing or revoking access.

## Troubleshooting

### Webhook Registration

If webhook registration fails, retry without deploying again. Use the HTTPS URL that Wrangler printed:

```sh
npm run webhook -- https://rise.your-subdomain.workers.dev
```

Send `/id` in a private chat with the bot to check that it replies.

### Admin Access Recovery

- **Lost device or unsupported browser:** Try another passkey or choose **Use admin token** if enabled. Remove lost or unrecognized passkeys in **Security Settings**. Register and test a replacement.
- **No usable passkey and token access is off:** An authorized Cloudflare deployment operator must generate a fresh, never-used `ADMIN_TOKEN` (for example, with `openssl rand -hex 32`). Replace only that value in `.secrets.production`, verify the target account and run `npm run deploy`. If you change the Worker secret through Cloudflare, also update your deployment source. Never commit the secret.
- **After rotation:** A new token re-enables token and Bearer access, invalidates all sessions and pending challenges, and preserves registered passkeys. Verify the new token and review the passkeys. Update authorized API clients, or switch token access off again. Redeploying the same value does not change the setting. Do not restore an old token.
- **Changing the admin URL:** Sessions and passkeys are scoped to the exact origin. Before changing it, enable and test token access at the old URL. Sign in with the token and register a new passkey at the new URL before disabling token access again. Disable old routes you no longer need.

### Worker Migration

Skip this section for new installations or if the Worker is already named `rise`. Deploying `rise` as a separate Worker does not carry over chat history, access rules or provider settings.

1. [Rename the existing Worker](https://developers.cloudflare.com/api/workers/methods/edit/) to `rise` using its Worker ID. Keep the Durable Object class names, bot and secrets unchanged. Verify that the new admin URL shows the existing chats and settings. If the rename fails or the data is missing, stop before deploying.
2. Check the bot's URL with [`getWebhookInfo`](https://core.telegram.org/bots/api#getwebhookinfo). If it matches the old webhook, call [`deleteWebhook`](https://core.telegram.org/bots/api#deletewebhook) without dropping pending updates. If you do not recognize the URL, stop and check the bot token.
3. Follow [Webhook Registration](#webhook-registration) with your current Cloudflare account subdomain.

### Upgrades and Recovery

- **Deployment operator:** Obtain deployment approval. Check the plan's Worker size limits, bindings, existing chat permissions and encryption key. If decryption fails, restore the original key rather than clearing storage or generating another key. Stop rollout if messages repeat or cross destinations.
- **Unreadable credential:** If **Check Local Settings** reports **Unreadable Credential**, ask the operator to restore the original `ENCRYPTION_KEY`. Check again after deployment. If recovery is impossible, confirm **Disconnect** and set up the connection again.
- **Device checks:** On an approved HTTPS test site, register a passkey with a physical device. Test cancellation, sign-out, sign-in and password manager sync. After removal, confirm that the passkey no longer grants access. Local virtual authenticators cannot verify native prompts or sync.
- **Deployment checks:** Verify the Cloudflare route and relying party ID (the exact hostname). Check automated clients before testing token disablement. Confirm that cancellation leaves access unchanged, both switch directions require passkey verification and a same-token deployment preserves the setting. While token access is off, rotate the test token. Check that only the new token works, old sessions fail and registered passkeys still work. Stop rollout if any check fails.
- **Passkey rollback:** A version without these controls will accept Bearer tokens again. Fix forward if passkey-only access is required. Otherwise rotate the token, update authorized clients and roll back the Worker and UI together. Keep the new token on the next upgrade.
- **Rollback:** Check that the older Worker understands the selected model, queued messages and latest credentials. Older versions cannot read converted grants or enforce the allowed list. If incompatible, pause affected chats and fix forward or have the owner reauthorize. Do not restore a stale grant or overwrite newer chat permissions by restoring the entire admin object.
- **Account owner:** After confirming provider terms, permissions and cost approval, complete any MFA and verify the intended model in an isolated chat. Local checks do not establish billing, quota or production behavior.

## Reference

### Message Delivery

Telegram can receive a duplicate reply if delivery succeeds but its acknowledgement is lost.

### Provider Compatibility

For Qwen Token Plan and Xiaomi, use an API key for the corresponding plan and region.

Rise avoids Pi login flows that can change model permissions (GitHub Copilot), enable API access (Meta) or require a local callback (OpenRouter).

### Custom OpenAI-Compatible Providers

The deployment operator must approve each public HTTPS origin before deployment. For example, add `"vars": { "CUSTOM_PROVIDER_ORIGINS": "https://api.example.com,https://models.example.org" }` to `wrangler.jsonc`.

Use only services whose DNS and paths you control or trust. Do not allow private gateways, shared proxies or untrusted subdomains. Use a separate API key for each custom provider.

## Contributing

### Local Development

See the [CI workflow](.github/workflows/ci.yml) for the Node.js version and test commands.

To try the admin UI and commands locally, use test values only:

```sh
npm run dev -- --local --var ADMIN_TOKEN:dev-check --var WEBHOOK_SECRET:dev-test-hook
```

For the admin UI, open `http://localhost:8787` (adjust the port if necessary). Use `localhost`, not an IP address. Sign in with `dev-check` and approve chat `123`. In another terminal, run:

```sh
curl -sS http://127.0.0.1:8787/telegram/RiseBot \
  -H 'Content-Type: application/json' \
  -H 'X-Telegram-Bot-Api-Secret-Token: dev-test-hook' \
  -d '{"update_id":1,"message":{"message_id":1,"from":{"id":123,"is_bot":false},"chat":{"id":123,"type":"private"},"text":"/stats"}}'
```

Change `update_id` and `message_id` for each new update. Use `npm test` for local AI conversations. Real Workers AI requests use your Cloudflare account's quota and may incur charges.

### Admin translations

Edit the ICU messages in `apps/web/src/i18n/locales/{en,zh-TW,ja}.json`. Use the same IDs and placeholder names in all three files. To add a language, add its JSON file, register its name and browser matching in `locale.ts`, and import the catalog in `messages.ts`. Add detection and formatting cases to `apps/web/test/i18n.mjs` and run `npm test --workspace apps/web`.

### Git Hooks

Install [prek](https://prek.j178.dev/installation/) and [uv](https://docs.astral.sh/uv/getting-started/installation/), then run `prek install`. Run `prek run --all-files` to check the whole repository.

Run `prek run check-readme --all-files` to check the [required README sections](scripts/check-readme.py).

### Changesets

Use `npm run changeset` to record releasable changes. For example:

```sh
npm run changeset -- --patch @narumitw/rise -m "Fix duplicate Telegram replies."
```

## License

Rise is licensed under the [GNU Affero General Public License, version 3](LICENSE).
