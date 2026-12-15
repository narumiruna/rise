# Rise

Rise is a Telegram assistant on Cloudflare Workers. It uses Pi Durable for conversation history. The default model is [Gemma 4 26B A4B IT](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/) on Workers AI. The React/Radix admin page and Telegram addressing rules are adapted from Sumire.

Run npm commands at the repository root. The workspaces share one `package-lock.json`:

- [`apps/bot`](apps/bot/src): Worker entry point, chat access, Telegram transport and Pi sessions.
- [`apps/web`](apps/web/src): sign-in, model selection and chat access management. The admin token stays in browser memory.
- [`packages/contracts`](packages/contracts/src): shared TypeScript types for the admin API.

```mermaid
flowchart LR
    Telegram -->|Webhook| Worker
    Web[Admin page] -->|Bearer token| Worker
    Worker -->|Check or change access| Access[ChatAccess: admin]
    Worker -->|Queue approved text| Session[ChatSession: one per chat ID]
    Session -->|Alarm| Pi[Pi Durable]
    Pi <-->|AI binding| AI[Workers AI]
    Pi <-->|Optional API key| External[OpenAI or Anthropic]
    Session -->|sendMessage| Telegram
```

## Use the bot

1. Send `/id` in a private chat or `/id@YourBot` in a group. `/start`, `/help` and `/id` work before approval.
2. Sign in to the Worker URL with `ADMIN_TOKEN`. Approve the returned `chat_id`.
3. Send a question. In groups, mention the bot or reply to it. Address commands to the bot, for example `/stats@YourBot`.

`/stats` counts accepted messages. `/reset` clears the counter, drops pending replies and starts a new model context. It does **not** erase stored history. Pausing or revoking access does not delete the conversation either.

Each chat has a SQLite-backed Durable Object. Everyone in the same group, including different forum topics, shares that chat's context. Approved prompts and replies are stored in the object. Pi sends the active conversation to the selected provider. No shell, file or other agent tools are enabled.

Commands use Telegram's webhook response. For questions, the Worker acknowledges the update after queuing it. A Durable Object alarm processes one message at a time and sends the answer with the Bot API. The session remembers 128 recent update IDs. A delivery retry uses the same Pi submission ID to avoid repeating inference. Telegram can still receive a duplicate if the send succeeds but its acknowledgement is lost.

## Select the provider and model

Sign in to the admin page. Use **聊天管理** for chat access and **模型供應商** for Pi settings. On a phone, open **管理選單** first. The sidebar uses `?section=Chats` and `?section=Model+Providers`. Back and Forward keep unsaved edits in memory. Reloading the page or signing out discards them.

Under **Pi Agent**, choose a **Provider** and **Model**, then select **儲存設定**. The choice applies to all chats. The next accepted message uses the new settings without a redeploy. Queued messages and retries keep their original model.

| Provider              | Models                                | Required credential   |
| --------------------- | ------------------------------------- | --------------------- |
| Cloudflare Workers AI | Gemma 4 26B A4B IT, GLM-4.7-Flash     | Existing `AI` binding |
| OpenAI                | Chat models in Pi's OpenAI catalog    | `OPENAI_API_KEY`      |
| Anthropic             | Chat models in Pi's Anthropic catalog | `ANTHROPIC_API_KEY`   |

For an external provider, add the corresponding **Secret** in the Cloudflare dashboard under **Workers & Pages → durable-object-starter → Settings → Variables and Secrets**. Deploy the secret and sign in again. Do not put provider keys in the web app. The menu lists Pi's supported models, not your account's entitlements. The provider can charge for requests.

Changing models under the same provider keeps the conversation. When a chat first uses a different provider, Pi starts a new context so it does not send the previous transcript to that provider. This does not delete stored history or reset the message counter.

The admin page uses `GET /api/agent` for the selected model and provider catalog. `PUT /api/agent` accepts a selection such as `{"provider":"cloudflare-workers-ai","modelId":"@cf/zai-org/glm-4.7-flash"}`. Both require the admin bearer token. Invalid combinations return HTTP 400. Missing provider credentials return HTTP 409. The API never returns credential values.

## Develop and test

Use Node.js 26 and npm:

```sh
npm ci
npm run ci
```

`npm run ci` runs Biome, generates Worker types, builds the web app, checks both apps with TypeScript and runs `npm test`. The tests use the Wrangler bundle, Miniflare, SQLite and Pi. They simulate the model providers and Telegram and need no credentials. `npx wrangler deploy --dry-run` checks the bundle without deploying it.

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

The response contains `目前共 0 則訊息。` for a new chat. Change `update_id` and `message_id` for each new update. This example omits `BOT_TOKEN` so it cannot send messages to Telegram. Use `npm test` for local AI conversations. Real Workers AI requests use your Cloudflare account's quota and may incur charges.

## Deploy

Keep the Worker name `durable-object-starter`, the Durable Object class names and the bot identity unchanged when updating the existing deployment. This preserves the Worker URL, webhook and existing chat data. No tunnel is needed.

1. Set `CLOUDFLARE_ACCOUNT_ID` in the shell. In the root `.env`, set `CLOUDFLARE_API_TOKEN` for Wrangler and `BOT_TOKEN` for the Telegram bot. For a new setup, create a dedicated bot with [BotFather](https://t.me/BotFather). Do not reuse a polling bot's token.
2. Keep the existing `.dev.vars.production`. For a new deployment only, generate independent admin and webhook secrets:

   ```sh
   (umask 077; set -C; printf 'ADMIN_TOKEN=%s\nWEBHOOK_SECRET=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .dev.vars.production)
   chmod 600 .env .dev.vars.production
   ```

3. Check the deployment, then deploy:

   ```sh
   npm run deploy -- --dry-run
   npm run deploy
   ```

   The deploy script runs Wrangler in strict mode. It uploads only `ADMIN_TOKEN`, `WEBHOOK_SECRET` and `BOT_TOKEN` as Worker secrets. The AI binding does not need a separate model key. Never upload `.env` as a secrets file or commit either file.

4. Register the webhook **only for a new bot or a changed webhook secret**. Use the HTTPS URL Wrangler printed:

   ```sh
   npm run webhook -- https://durable-object-starter.your-subdomain.workers.dev
   ```

   The script checks the bot identity and refuses to replace a different webhook. The Worker verifies Telegram's secret header at `/telegram/<bot_username>`.

## Contribute

Install [prek](https://prek.j178.dev/installation/) and run `prek install` to enable the Biome and zizmor hooks. Run `prek run --all-files` to check the whole repository.

Use `npm run changeset` to record releasable changes. For example:

```sh
npm run changeset -- --patch @narumitw/rise -m "Fix duplicate Telegram replies."
```

The release workflow manages versions of private workspaces. Deploying the Worker is a separate step.
