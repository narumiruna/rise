# Rise

Rise is a Telegram assistant on Cloudflare Workers. The React/Radix admin page and Telegram addressing rules are adapted from Sumire.

## Architecture

The Worker queues approved questions so Telegram doesn't have to wait for the model to answer.

```mermaid
flowchart TB
    Telegram <-->|Webhook / command reply| Worker[Rise Worker]
    Admin[Admin page] -->|Admin API / bearer token| Worker

    subgraph DOs[Durable Objects]
        Access["ChatAccess (shared)"]
        Session["ChatSession (per chat)"]
    end
    Worker -->|Check or update access| Access
    Worker -->|Queue approved questions| Session
    Access <-->|Login and refresh| OAuth[OAuth providers]
    Access <-->|Policy check and credentials| Pi[Pi Durable]
    Session <-->|Run agent on alarm| Pi
    Session -->|sendMessage| Delivery[Telegram Bot API]

    Pi <-->|Per-chat SQLite| History[(Chat history)]
    Pi <-->|AI binding| AI[Workers AI]
    Pi <-->|HTTPS| External[Pi providers]
    Pi <-->|HTTPS| Custom[Approved custom endpoints]
```

### Project Structure

Run npm commands at the repository root.

- [Telegram bot and Worker](apps/bot/src)
- [Admin page](apps/web/src)
- [Shared API types](packages/contracts/src)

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
2. Sign in to the Worker URL with `ADMIN_TOKEN`. Approve the returned `chat_id`.
3. Send a question and confirm that the bot replies.

## Usage

In groups, mention the bot or reply to it. Address commands to the bot, for example `/id@YourBot` or `/stats@YourBot`.

Use `/stats` to check the message count and `/reset` to start a new conversation.

## Configuration

The admin interface uses Traditional Chinese. This guide uses English translations of its labels.

All approved chats share the provider account and its costs.

### Credentials and Device Login

To save API keys or OAuth grants, set `ENCRYPTION_KEY` in `.secrets.production` before deploying. Use the **same value** across deployments. If upgrading from `CODEX_ENCRYPTION_KEY`, rename it without changing the value. For a **new setup only**, generate a separate 32-byte random key:

```sh
test -f .secrets.production && ! grep -Eq '^(CODEX_)?ENCRYPTION_KEY=' .secrets.production &&
  openssl rand -hex 32 | awk '{print "\nENCRYPTION_KEY=" $0}' >> .secrets.production
```

- **Device login:** Never share the device code or send it to Telegram. If a Worker restart interrupts polling, start the login again.
- **Disconnect:** To avoid interrupted replies, switch the bot to another provider before disconnecting the current one. Disconnecting in Rise does not revoke access at the provider.

## Privacy

Everyone in a group shares one conversation across all forum topics. The selected provider receives the active conversation.

`/reset` does not erase stored history. Neither does pausing or revoking access.

## Troubleshooting

### Webhook Registration

If webhook registration fails, retry without deploying again. Use the HTTPS URL that Wrangler printed:

```sh
npm run webhook -- https://rise.your-subdomain.workers.dev
```

Send `/id` in a private chat with the bot to check that it replies.

### Worker Migration

Skip this section for new installations or if the Worker is already named `rise`. Deploying `rise` as a separate Worker does not carry over chat history, access rules or provider settings.

1. [Rename the existing Worker](https://developers.cloudflare.com/api/workers/methods/edit/) to `rise` using its Worker ID. Keep the Durable Object class names, bot and secrets unchanged. Verify that the new admin URL shows the existing chats and settings. If the rename fails or the data is missing, stop before deploying.
2. Check the bot's URL with [`getWebhookInfo`](https://core.telegram.org/bots/api#getwebhookinfo). If it matches the old webhook, call [`deleteWebhook`](https://core.telegram.org/bots/api#deletewebhook) without dropping pending updates. If you do not recognize the URL, stop and check the bot token.
3. Follow [Webhook Registration](#webhook-registration) with your current Cloudflare account subdomain.

### Upgrades and Recovery

- **Deployment operator:** Obtain deployment approval. Check the plan's Worker size limits, bindings, existing chat permissions and encryption key. If decryption fails, restore the original key rather than clearing storage or generating another key. Stop rollout if messages repeat or cross destinations.
- **Unreadable credential:** If **Check Local Settings** reports **Unreadable Credential**, ask the operator to restore the original `ENCRYPTION_KEY`. Check again after deployment. If recovery is impossible, confirm **Disconnect** and set up the connection again.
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

Sign in at the local URL with `dev-check` and approve chat `123`. In another terminal, run:

```sh
curl -sS http://127.0.0.1:8787/telegram/RiseBot \
  -H 'Content-Type: application/json' \
  -H 'X-Telegram-Bot-Api-Secret-Token: dev-test-hook' \
  -d '{"update_id":1,"message":{"message_id":1,"from":{"id":123,"is_bot":false},"chat":{"id":123,"type":"private"},"text":"/stats"}}'
```

Change `update_id` and `message_id` for each new update. Use `npm test` for local AI conversations. Real Workers AI requests use your Cloudflare account's quota and may incur charges.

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
