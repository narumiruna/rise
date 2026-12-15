# Rise

## Telegram bot on Cloudflare Workers

[`durable-object-starter/`](durable-object-starter/) is a standalone TypeScript app. It adapts Sumire's React/Radix sign-in and chat access screens, Telegram commands, and group addressing. It uses an admin token instead of a passkey. This version echoes text and counts messages. It does not run an AI model.

```mermaid
flowchart LR
    Telegram <-->|Webhook| Worker
    Web[apps/web] -->|Bearer token| Worker
    Worker -->|Check or update permissions| Access[ChatAccess: admin]
    Worker -->|Approved messages| Session[ChatSession: one per chat ID]
```

Both Durable Object classes use SQLite. `ChatAccess` stores approved IDs and pause status. Each `ChatSession` stores a counter and the last 128 processed update IDs, not message text. `/reset` clears the counter. Pausing or revoking access does not delete the counter.

### Test locally

Use Node.js 26 and npm. The starter has its own lockfile. Run these commands from the repository root:

```sh
cd durable-object-starter
npm ci
npm run build
npm test
npx wrangler dev --local --var ADMIN_TOKEN:dev-check --var WEBHOOK_SECRET:dev-test-hook
```

Open the local URL that Wrangler prints. Sign in with `dev-check` and approve chat ID `123`. From another terminal, send a simulated Telegram update:

```sh
curl -sS http://localhost:8787/telegram/RiseBot \
  -H 'Content-Type: application/json' \
  -H 'X-Telegram-Bot-Api-Secret-Token: dev-test-hook' \
  -d '{"update_id":1,"message":{"message_id":1,"from":{"id":123,"is_bot":false},"chat":{"id":123,"type":"private"},"text":"Hello"}}'
```

The first response contains `第 1 則：Hello`. Change `update_id` and `message_id` for the next message. The bot ignores duplicate updates. Use the example keys only on localhost.

### Deploy and connect Telegram

Run the following commands in `durable-object-starter/`. Use a Cloudflare account with a `workers.dev` subdomain and a token authorized to deploy `durable-object-starter` (Workers Scripts Write). If Wrangler returns `403` while listing secrets, check `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, and the token's resource scope.

1. Keep `.dev.vars.production` private. If it does not exist, create two independent secrets once:

   ```sh
   (umask 077; set -C; printf 'ADMIN_TOKEN=%s\nWEBHOOK_SECRET=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .dev.vars.production)
   ```

2. Deploy the Worker, Durable Objects, website and secrets:

   ```sh
   npx wrangler whoami
   npx wrangler deploy --strict --secrets-file .dev.vars.production
   ```

3. Create a **new** bot with [BotFather](https://t.me/BotFather). Do not reuse the token of a polling bot such as Sumire. Create a local `.env.telegram` file with one line, `BOT_TOKEN=<new bot token>`. Do not commit or share either secrets file. Replace the example URL below with the one Wrangler printed:

   ```sh
   chmod 600 .env.telegram
   npm run webhook -- https://durable-object-starter.your-subdomain.workers.dev
   ```

   The script checks the bot identity, refuses to replace a different webhook, and registers `/telegram/<bot_username>`. The Worker authenticates Telegram with `WEBHOOK_SECRET` and returns `sendMessage` directly in the webhook response. It does not need the bot token and cannot confirm Telegram delivery.

4. Send `/id` privately or `/id@YourBot` in a group. Open the deployed site, sign in with `ADMIN_TOKEN`, and approve the returned `chat_id`. `/start`, `/help` and `/id` work before approval. Once approved, send text, `/stats` or `/reset`. In groups, mention the bot, address the command to it, or reply to it.

## TypeScript template

The original root project has separate build and test commands.

### Human workflow

Install [prek](https://prek.j178.dev/installation/), then install dependencies and enable the Git hooks. prek manages the Biome and zizmor hook environments:

```sh
npm install
prek install
npm run build
npm start
```

For an existing Husky checkout, run `git config --local --unset core.hooksPath` before `prek install`.

### Automation

```sh
npm run ci
```

The CI command runs Biome, Vitest, and the TypeScript build.

[`prek.toml`](prek.toml) uses the official [Biome hooks](https://github.com/biomejs/pre-commit) to format, organize imports, lint, and apply safe fixes to staged files before each commit. It also uses the official [zizmor hook](https://github.com/zizmorcore/zizmor-pre-commit) with `--pedantic` to audit supported staged YAML files. If a hook changes files, review and stage the changes before retrying the commit.

Run all hooks manually:

```sh
prek run --all-files
```

Keep the Biome hook revision aligned with `@biomejs/biome` in `package.json` and the schema version in `biome.json`. When updating Biome, migrate its configuration with `npm exec -- biome migrate --write`.

GitHub Actions use commit-pinned actions and job-scoped permissions. CI cancels superseded runs. Dependabot waits at least seven days before proposing new dependency versions; security updates are not delayed.

Audit the GitHub Actions and Dependabot configuration:

```sh
prek run zizmor --all-files
```

### Release workflow

In `narumiruna/typescript-template`, the workflow starts, but the release job is skipped. Projects created from this template run the job without changes to the workflow condition. Before publishing, update the package name and repository URL in `package.json`.

Create and commit a changeset with each releasable change:

```sh
npm run changeset
```

When changesets reach `main`, [`.github/workflows/release.yml`](.github/workflows/release.yml) opens or updates a version pull request. Merging that pull request publishes the package, creates its Git tag, and creates a GitHub release.

Release runs are serialized per branch and do not cancel an active release.

Publishing uses npm trusted publishing. Configure the npm package's trusted publisher with this GitHub repository and the `release.yml` workflow. Also allow GitHub Actions to create pull requests in the repository's Actions settings.
