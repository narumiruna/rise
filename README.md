# Rise

Rise is a Telegram assistant on Cloudflare Workers. It uses Pi Durable for conversation history. The default model is [Gemma 4 26B A4B IT](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/) on Workers AI. The React/Radix admin page and Telegram addressing rules are adapted from Sumire.

## Architecture

The Worker checks chat access and queues approved questions in a separate `ChatSession` for each chat. Pi Durable sends the active conversation to the selected model. The session sends the reply to Telegram.

```mermaid
flowchart LR
    Telegram -->|Webhook| Worker
    Web[Admin page] -->|Bearer token| Worker
    Worker -->|Check or change access| Access[ChatAccess: admin]
    Worker -->|Queue approved text| Session[ChatSession: one per chat ID]
    Session -->|Alarm| Pi[Pi Durable]
    Pi <-->|AI binding| AI[Workers AI]
    Pi <-->|Chat requests| External[Pi providers or approved custom endpoints]
    Access <-->|Device login and refresh| Auth[OAuth providers]
    Pi -->|Check policy and request credentials| Access
    Session -->|sendMessage| Telegram
```

### Project Structure

Run npm commands at the repository root. The workspaces share one `package-lock.json`:

- [`apps/bot`](apps/bot/src): Worker entry point, chat access, Telegram transport and Pi sessions.
- [`apps/web`](apps/web/src): sign-in, model selection and chat access management. The admin token stays in browser memory.
- [`packages/contracts`](packages/contracts/src): shared TypeScript types for the admin API.

## Quick Start

### Prerequisites

Use Node.js 26 and npm. Run `npm ci` at the repository root. You need a Cloudflare account and, for a new installation, a dedicated Telegram bot from [BotFather](https://t.me/BotFather). The default Workers AI model needs no separate API key.

### Deployment

Wrangler deploys the Worker as `rise` at `https://rise.<your-subdomain>.workers.dev`. No tunnel is needed.

If your existing Worker has a different name, follow [Worker Migration](#worker-migration) before deploying. For other upgrades, review [Upgrades and Recovery](#upgrades-and-recovery).

1. Set `CLOUDFLARE_ACCOUNT_ID` in the shell. If the root `.env` file does not exist, copy [`.env.example`](.env.example) to `.env`. Set `CLOUDFLARE_API_TOKEN` in `.env` for Wrangler. Never commit `.env` or `.secrets.production`.
2. Keep Worker secrets in `.secrets.production` at the repository root. If upgrading, rename `.dev.vars.production` to `.secrets.production` and move only `BOT_TOKEN` from `.env` into it. Preserve the existing secret values.

   Do not reuse a polling bot's token. For a new deployment only, generate independent admin and webhook secrets:

   ```sh
   (umask 077; set -C; printf 'ADMIN_TOKEN=%s\nWEBHOOK_SECRET=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .secrets.production)
   ```

   Add `BOT_TOKEN` to `.secrets.production` as `BOT_TOKEN=value`. Run `chmod 600 .env .secrets.production` for both new and existing deployments.

3. Check the deployment, then deploy the Worker and register the Telegram webhook:

   ```sh
   npm run deploy -- --dry-run
   just deploy
   ```

   Without `just`, use `npm run deploy -- --webhook`. After Wrangler succeeds, the script registers and verifies the webhook at `/telegram/<bot_username>` on the deployed `workers.dev` URL. It refuses to replace a different webhook. A dry run does not contact Telegram. To deploy only the Worker, run `npm run deploy`.

   The deploy script runs Wrangler in strict mode. It uploads only `ADMIN_TOKEN`, `WEBHOOK_SECRET`, `BOT_TOKEN` and, if set, `ENCRYPTION_KEY` as Worker secrets. The AI binding does not need a separate model key. Never upload `.env` as a secrets file.

If registration fails, see [Webhook Registration](#webhook-registration).

### Verification

1. Send `/id` in a private chat with the bot.
2. Sign in to the Worker URL with `ADMIN_TOKEN`. Approve the returned `chat_id`.
3. Send a question and confirm that the bot replies.

## Usage

`/start`, `/help` and `/id` work before approval. In groups, mention the bot or reply to it. Address commands to the bot, for example `/id@YourBot` or `/stats@YourBot`.

`/stats` counts accepted messages. `/reset` clears the counter, drops pending replies and starts a new model context. It does **not** erase stored history. Pausing or revoking access does not delete the conversation either.

## Configuration

The admin interface uses Traditional Chinese. This guide uses English translations of its labels.

Sign in to the admin page. Use **Chat Management** to manage chat access and **Model Settings** to configure Pi. On a phone, open the **Admin Menu** first. The sidebar uses `?section=Chats` and `?section=Model+Providers`. Back and Forward keep unsaved edits in memory. Reloading the page or signing out discards them.

Choose a model under **Bot Model**. The **Thinking Level** dropdown lists all levels the selected model supports. If the model supports only one level, Rise shows that level as a fixed setting. Select **Save Settings** to apply your changes to all chats. If you change providers, confirm with **Switch and Save**. The top of the page shows the saved model until the update succeeds.

To change the available models:

1. Open **Providers and Available Models**. For an existing provider, expand its row. Otherwise, select **Add Provider**, search by name or ID, and set up the connection under **Connection Settings**.
2. Select models from the short list, or expand **Search Models** and enter a name or ID. Click a search result or use the arrow keys and Enter, then select **Add to Allowlist**. To remove the current model, first choose a different **Bot Model** on the main page.
3. Select **Done** to return to the main page. Adding a model does not switch the bot. Select **Save Settings** to save the list, bot model and level together. Select **Discard Changes** to undo these edits.

Connection and custom provider changes take effect immediately. Closing the dialog does not undo them. The **Configured** status and the **Check Local Settings** action refer only to local configuration. They do not verify account permissions or quota, refresh tokens or run a model. All approved chats share the account and its costs.

The next accepted message uses the new settings. Queued messages keep their original model and thinking level. Rise does not reroute them if you revoke access, remove the model or change the credential or endpoint. Changing only the model or level keeps the conversation. Changing the provider, custom endpoint or account starts a new context without deleting history or resetting the message count.

### Credentials and Device Login

Workers AI and existing Worker Secrets work without `ENCRYPTION_KEY`. To save keys or OAuth grants, set it in `.secrets.production` before deploying. Use the **same value** across deployments. If upgrading from `CODEX_ENCRYPTION_KEY`, rename it without changing the value. For a **new setup only**, generate a separate 32-byte random key:

```sh
test -f .secrets.production && ! grep -Eq '^(CODEX_)?ENCRYPTION_KEY=' .secrets.production &&
  openssl rand -hex 32 | awk '{print "\nENCRYPTION_KEY=" $0}' >> .secrets.production
```

- **API key:** Enter it in the provider's key field and select **Save Key**. The key is write-only. The admin Durable Object encrypts it and OAuth credentials with AES-GCM, bound to the provider and endpoint. Rise does not read local credential files or arbitrary environment variables.
- **Device login:** Select **Sign In with a Device Code (OAuth)**. Follow the provider link and complete authorization within four minutes or the displayed shorter limit. Never share the code or send it to Telegram. Only one login can run at a time. If polling is interrupted by a Worker restart, start again. Rise refreshes tokens on demand.
- **Unreadable credential:** If **Check Local Settings** reports **Unreadable Credential**, ask the deployment operator to restore the original `ENCRYPTION_KEY` first. Check again after deployment. If recovery is impossible, select **Disconnect** and confirm. This permanently removes only that provider's saved credential. Set up the connection again.
- **Disconnect:** Switch the bot first to avoid interrupted replies. **Disconnect** stops use of that credential; it does not revoke access at the provider. Rise does not fall back to another source. Select a Worker Secret explicitly to use it again. Signing out of the admin page does not disconnect the bot.

## Privacy

Each chat has a SQLite-backed Durable Object. Everyone in the same group, including different forum topics, shares that chat's context. Approved prompts and replies are stored in the object. Pi sends the active conversation to the selected provider. No shell, file or other agent tools are enabled.

## Troubleshooting

### Webhook Registration

If webhook registration fails, the Worker is already deployed. To retry without deploying again, use the HTTPS URL that Wrangler printed:

```sh
npm run webhook -- https://rise.your-subdomain.workers.dev
```

With `just`, run `just webhook` if Wrangler printed `https://rise.narumitw.workers.dev`. For any other deployment, pass its URL explicitly: `just webhook https://rise.your-subdomain.workers.dev`.

Send `/id` in a private chat with the bot to check that it replies.

### Worker Migration

Skip this section for new installations or if the Worker is already named `rise`. Deploying `rise` as a separate Worker does not carry over chat history, access rules or provider settings.

1. [Rename the existing Worker](https://developers.cloudflare.com/api/workers/methods/edit/) to `rise` using its Worker ID. Keep the Durable Object class names, bot and secrets unchanged. Verify that the new admin URL shows the existing chats and settings. If the rename fails or the data is missing, stop before deploying.
2. Check the bot's URL with [`getWebhookInfo`](https://core.telegram.org/bots/api#getwebhookinfo). If it matches the old webhook, call [`deleteWebhook`](https://core.telegram.org/bots/api#deletewebhook) without dropping pending updates. If you do not recognize the URL, stop and check the bot token.
3. Run `just webhook https://rise.your-subdomain.workers.dev` with your current Cloudflare account subdomain.

### Upgrades and Recovery

The first load preserves the old model as the initial allowed selection. A fresh installation allows only Gemma. Repair a missing model by selecting a connected replacement and removing the invalid entry. The first successful check or use converts the old Codex grant. A later disconnect takes precedence over old data.

- **Deployment operator:** Obtain deployment approval. Check the plan's Worker size limits, bindings, existing chat permissions and encryption key. If decryption fails, restore the original key rather than clearing storage or generating another key. Stop rollout if messages repeat or cross destinations.
- **Rollback:** Check that the older Worker understands the selected model, queued messages and latest credentials. Older versions cannot read converted grants or enforce the allowed list. If incompatible, pause affected chats and fix forward or have the owner reauthorize. Do not restore a stale grant or overwrite newer chat permissions by restoring the entire admin object.
- **Account owner:** After confirming provider terms, permissions and cost approval, complete any MFA and verify the intended model in an isolated chat. Local checks do not establish billing, quota or production behavior.

## Reference

### Message Delivery

Commands use Telegram's webhook response. For questions, the Worker acknowledges the update after queuing it. A Durable Object alarm processes one message at a time and sends the answer with the Bot API. The session remembers 128 recent update IDs. A delivery retry uses the same Pi submission ID to avoid repeating inference. Telegram can still receive a duplicate if the send succeeds but its acknowledgement is lost.

### Provider Compatibility

Rise reads Pi's chat catalog at startup. This table covers Pi AI 1.10.0. The tests use simulated upstreams and exercise one chat model for each enabled API key provider. They do not confirm live service access or every model.

| Pi provider                                                                                                                                                                                         | Connection in Rise                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare Workers AI                                                                                                                                                                               | Native `AI` binding. Gemma 4 26B A4B IT (default) and GLM-4.7-Flash. No key.                                                            |
| OpenAI, Anthropic                                                                                                                                                                                   | Admin API key or existing `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` Worker Secret. No local callback or manual authorization-code prompt. |
| OpenAI Codex                                                                                                                                                                                        | ChatGPT device login.                                                                                                                   |
| Kimi Coding, xAI                                                                                                                                                                                    | API key or device login.                                                                                                                |
| Meta, OpenRouter                                                                                                                                                                                    | API key only. Pi's other flows enable account access or require a local callback.                                                       |
| ant-ling, baseten, cerebras, deepseek, fireworks, groq, huggingface, minimax, minimax-cn, moonshotai, moonshotai-cn, nvidia, opencode, opencode-go, together, vercel-ai-gateway, zai, zai-coding-cn | API key.                                                                                                                                |
| qwen-token-plan, qwen-token-plan-cn, qwen-token-plan-individual, qwen-token-plan-individual-cn, xiaomi, xiaomi-token-plan-ams, xiaomi-token-plan-cn, xiaomi-token-plan-sgp                          | API key for the corresponding plan and region.                                                                                          |
| GitHub Copilot                                                                                                                                                                                      | Disabled. Pi's login can change model permissions on the account.                                                                       |
| Amazon Bedrock, Azure, Cloudflare AI Gateway, Google Vertex                                                                                                                                         | Disabled. Require signing, deployment, account or project settings that Rise does not accept.                                           |
| Google AI Ultra, Google, Mistral, Radius, Typesafe                                                                                                                                                  | Disabled. Respectively require an OAuth client, Google transport, Mistral transport, Pi Messages transport, or a chat catalog.          |

### Custom OpenAI-Compatible Providers

1. The deployment operator must approve public HTTPS origins in the optional Worker variable `CUSTOM_PROVIDER_ORIGINS`. For example, add `"vars": { "CUSTOM_PROVIDER_ORIGINS": "https://api.example.com,https://models.example.org" }` to `wrangler.jsonc` before deploying. Use only trusted public services whose DNS and paths you control or trust. Do not allow private gateways, shared proxies or untrusted subdomains. Leave the variable unset to disable custom connections.
2. In **Providers and Available Models**, select **Add Provider**, then **Add Custom Provider**. Enter a unique ID, name and base URL such as `https://api.example.com/v1`. Do not include credentials, a port, query, fragment or trailing slash. Save the provider, then enter a separate API key. Changing the endpoint disconnects the old key. No OAuth token is forwarded.
3. Enter up to 100 model IDs, one per line, or use **Discover Models** to request `GET /models` relative to the saved URL. Discovery times out after five seconds and accepts at most 128 KiB and 100 entries. Select entries and save the provider. Generation uses streaming `POST /chat/completions`. Neither request follows redirects.
4. Add the model to the allowed list and save the global settings. To remove a model or provider, first select a replacement if necessary and save the list without those models.

### Admin API

All routes require the admin bearer token and return `Cache-Control: no-store`. Invalid settings return 400, unauthorized requests 401, conflicts 409 and failed upstream discovery 502. Responses never include saved keys or tokens.

- `GET /api/agent` returns the policy, catalog, local connection sources and current login. A provider with an unreadable saved credential has `source: null` and `credentialUnreadable: true`. `PUT /api/agent` accepts the policy below. The old `{provider, modelId}` form selects only a connected, already allowed model.
- `POST /api/agent/providers` accepts [ProviderAction](packages/contracts/src/index.ts). Use `GET /api/agent/login` to poll a login and its operation ID to cancel. The original `/api/agent/codex` route still supports POST, GET and DELETE.
- `POST /api/agent/providers/check` accepts `{id}`. `POST /api/agent/providers/discover` and custom `setKey` actions require the saved `endpoint` as well as `id` to reject stale edits.

```json
{
  "current": { "provider": "cloudflare-workers-ai", "modelId": "@cf/google/gemma-4-26b-a4b-it" },
  "allowed": [{ "provider": "cloudflare-workers-ai", "modelId": "@cf/google/gemma-4-26b-a4b-it" }],
  "thinkingLevel": "off"
}
```

## Contributing

### Local Development

Use Node.js 26 and npm:

```sh
npm ci
npm run ci
```

`npm run ci` runs Biome, generates Worker types, builds the web app, checks both apps with TypeScript and runs `npm test`. The tests use the Wrangler bundle, Miniflare, SQLite and Pi. They simulate the model providers, Telegram delivery and webhook registration. No credentials are needed. `npx wrangler deploy --dry-run` checks the bundle without deploying it.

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

For a new chat, the response reports a message count of `0` in Traditional Chinese. Change `update_id` and `message_id` for each new update. This example omits `BOT_TOKEN` so it cannot send messages to Telegram. Use `npm test` for local AI conversations. Real Workers AI requests use your Cloudflare account's quota and may incur charges.

### Git Hooks

Install [prek](https://prek.j178.dev/installation/) and [uv](https://docs.astral.sh/uv/getting-started/installation/), then run `prek install` to enable the README, Biome and zizmor checks. Run `prek run --all-files` to check the whole repository.

Run `prek run check-readme --all-files` to check the README alone. Keep the project introduction and the [required sections](scripts/check-readme.py). Start with `## Architecture`, then include an explanation, a Mermaid diagram and `### Project Structure`.

### Changesets

Use `npm run changeset` to record releasable changes. For example:

```sh
npm run changeset -- --patch @narumitw/rise -m "Fix duplicate Telegram replies."
```

The release workflow manages versions of private workspaces. Deploying the Worker is a separate step.

## License

Rise is licensed under the [GNU Affero General Public License, version 3](LICENSE).
