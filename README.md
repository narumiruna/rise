# Rise

Rise is a Telegram assistant on Cloudflare Workers. The React/Radix admin page and Telegram addressing rules are adapted from Sumire.

## Architecture

The Worker checks permissions with the shared `ChatAccess` Durable Object. It queues approved questions in the chat's `ChatSession` Durable Object so Telegram doesn't have to wait for the model.

Each `ChatSession` runs Pi Durable on an alarm. Its SQLite database holds the queue, chat history, workspace files and script data. A private Worker runs model-written JavaScript in QuickJS. File operations, Git and remote Model Context Protocol (MCP) calls run in `ChatSession`, which checks the queued job and its permissions on each call. `ChatAccess` owns the shared Git and MCP settings and encrypted credentials. The sandbox has no application credentials or direct network access.

```mermaid
flowchart TB
    Telegram <-->|Webhook / command reply| Worker[Rise Worker]
    Admin[Admin page] -->|Admin session cookie| Worker
    Automation -->|Bearer token when enabled| Worker

    subgraph DOs[Durable Objects]
        Access["ChatAccess (shared)"]
        subgraph Session["ChatSession (per chat)"]
            direction LR
            Handler[Message handler] -->|Run on alarm| Pi[Pi Durable]
            Handler <-->|Queue| DB[(SQLite)]
            Pi <-->|Chat history and script data| DB
            Pi <-->|File and Git tools| Workspace
            Handler -->|Clone on next alarm| Workspace
            Workspace <-->|Files and Git metadata| DB
        end
    end
    Worker -->|Admin authentication and chat access| Access
    Worker -->|Queue approved questions| Session
    Access <-->|Login and refresh| OAuth[OAuth providers]
    Access <-->|Policy checks and credentials| Session
    Pi <-->|Codemode RPC| Sandbox[Private QuickJS Worker]
    Session <-->|Anonymous Git HTTPS| GitHub[Public GitHub repositories]
    Session -->|sendMessage| Delivery[Telegram Bot API]
    Session <-->|AI binding| AI[Workers AI]
    Session <-->|HTTPS| External[Pi providers]
    Session <-->|HTTPS| Custom[Configured custom endpoints]
    Access <-->|Test connection| MCP[Configured MCP servers]
    Session <-->|List and call tools| MCP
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

Reserve two Worker names in the same account: `rise` and `rise-sandbox`. Check for name conflicts and review [resource limits and costs](#workspace-limits-and-costs) before deploying. Only `rise` has a public URL. [`wrangler.jsonc`](wrangler.jsonc) configures `rise.narumi.dev` as a Cloudflare Custom Domain and disables `workers.dev` and preview URLs. Both deployment commands use this configuration.

Use an active Cloudflare zone in the same account. If you self-host, replace `routes[0].pattern` with a hostname you control before deploying or registering a webhook. Check for existing DNS records and Worker assignments first. Cloudflare manages DNS and TLS for the custom domain. To use only `workers.dev` instead, remove `routes` and set `workers_dev` to `true`.

If your existing Worker is not named `rise`, start with [Worker Migration](#worker-migration), even if you are also changing domains. If it is already named `rise` and you are changing domains, follow [Changing the public URL](#changing-the-public-url) before deploying. For other upgrades, review [Upgrades and Recovery](#upgrades-and-recovery).

1. Set `CLOUDFLARE_ACCOUNT_ID` in the shell. For local deployments, sign in with `npx wrangler login`. No `.env` file is required. If you switch from an API token to browser login, remove the token from `.env` and the shell first. For automated deployments, supply Wrangler credentials through your CI secret store.
2. Prepare `.env.production` at the repository root. Keep only Worker secrets in this file. Never commit it.
   - **New deployment:** Copy [`.env.production.example`](.env.production.example) to `.env.production`. Set `BOT_TOKEN` to the dedicated bot's token. Do not reuse a polling bot's token. Run `openssl rand -hex 32` twice. Use the first value for `ADMIN_TOKEN` and the second for `WEBHOOK_SECRET`.
   - **Upgrade:** Rename `.secrets.production` to `.env.production` without changing any values. If upgrading from `.dev.vars.production`, rename it to `.env.production` and move only `BOT_TOKEN` from `.env` into it.

   Run `chmod 600 .env.production` for both new and existing deployments.

3. Check both bundles, then deploy both Workers and register the Telegram webhook:

   ```sh
   npm run deploy -- --dry-run
   npm run deploy -- --webhook
   ```

The script validates settings, deploys the private sandbox first, then deploys Rise with the secrets file. Only after both succeed does `--webhook` register the Rise URL. A dry run does not register a webhook. If registration fails, see [Webhook Registration](#webhook-registration).

To deploy with `just` instead, install the Cloudflare CLI with `npm install -g cf`. Follow steps 1 and 2, but use `cf auth login` instead of `npx wrangler login`. Leave `CLOUDFLARE_CI_OVERRIDE_WORKER_NAME` unset so the two Workers keep distinct names. If you set `TMPDIR`, keep it outside the public assets directory (`apps/web/dist` by default). From the repository root, run:

```sh
just deploy --dry-run
just deploy
```

`just deploy` builds the admin page first. It then runs `cf deploy` in `apps/bot` for `rise-sandbox` and then `rise`, using the same Worker settings as the npm commands. If `cf` does not report a new version for a Worker, the command stops. It registers and verifies the webhook only after both deployments succeed. To retry registration alone, run `just webhook`.

### Verification

1. Send `/id` in a private chat with the bot.
2. Open the Worker's HTTPS URL (`https://rise.narumi.dev` for this deployment). Sign in with `ADMIN_TOKEN` and approve the returned `chat_id`. You can dismiss the optional passkey prompt without interrupting setup.
3. Send a question and confirm that the bot replies.

## Usage

In groups, mention the bot or reply to it. Address commands to the bot, for example `/id@YourBot` or `/stats@YourBot`.

Use `/stats` to check the message count. `/reset` starts a new conversation, clears pending messages and resets the count. It keeps saved files and script data.

### Workspace

Ask Rise to work with text files in the chat's virtual `/workspace` directory. For example:

1. “Write a checklist for buying milk and rice to `/workspace/todo.md`.”
2. “Mark milk as done.”
3. “Read the checklist and tell me only how many items are left.”

Use a model that supports tool calls. The model can call `codemode` to run JavaScript. Scripts can call `read`, `write`, `edit`, `ls`, `find` and literal-text `grep`. They can also use `store()` and `load()` for small JSON values. They cannot run Bash, access your device, delete workspace files or make direct network requests. A failed script does not commit its `store()` changes, but completed file writes remain.

#### Public GitHub repositories

An administrator controls all five built-in Git tools in **Git Settings**. They are on by default for all approved, unpaused groups and private chats. Change the switch and confirm to save it for everyone. No redeployment is required.

- **Off:** Rise blocks new clones and local Git queries. Queued clones are cancelled. Downloads and read-only analysis stop at the next permission check. A request already sent can finish. Rise does not publish a partial checkout. If analysis stops after publication, the completed clone stays available. Cancelling Git cannot undo an MCP call. If Rise warns that the result is unknown, check the external service before you repeat the operation.
- **On again:** Only new requests can use Git. Rise does not restart cancelled work. A saved reply can still be delivered.
- **Either setting:** Chat, file tools, script data and MCP stay available. Existing files and local edits remain, and managed `.git` directories stay protected. Turning Git off does not free space, raise [workspace limits](#workspace-limits-and-costs) or cap costs.

The admin API returns `{ "enabled": true, "revision": 0 }` on the first `GET /api/agent/git`. To change the setting, `PUT` the desired `enabled` value and the last `revision` to the same path. Only changes increment the revision. On HTTP 409, reload the current setting and review it before saving again.

When Git is on, include a public repository URL in the same message as your clone request. For example:

1. “Clone https://github.com/narumiruna/rise to /workspace/rise and explain how the bot handles messages.”
2. “Add a sentence to /workspace/rise/README.md and show the Git diff.”
3. After `/reset`, ask “Which branch is /workspace/rise on? What changed?”

`git_clone` queues one clone per question. Supply `url` as `https://github.com/owner/repo`, with an optional `.git` suffix. Use a new top-level directory such as `/workspace/rise` for `dir`. The default is the repository name under `/workspace`. Rise never merges into an existing directory, even an empty one.

**Queued does not mean ready.** The chat's next alarm downloads the default branch at depth 1. Rise stores the working tree and Git metadata together in the chat's SQLite workspace. Wait for the directory, branch and short commit ID. If you asked for analysis, a separate read-only turn can inspect this repository only. If analysis fails, the clone remains available. If the Worker stops before Rise confirms the script, Rise reports the interruption without downloading the repository or repeating the script. After confirmation, Rise can recover the analysis request from the saved answer. If the answer is unavailable, Rise reports that it skipped analysis instead of repeating the original script. Other questions in this chat wait for the job.

- `git_status` lists local changes and all untracked paths, including files that match `.gitignore`. Rise does not evaluate ignore rules. Pass `nextOffset` as `offset` for more. `git_diff` shows tracked text changes against `HEAD`, optionally for one relative `path`. It reports changes to a UTF-8 byte order mark (BOM) separately from the text patch. `git_log` shows the local tip. `git_branch` lists local branches and the current branch. Pass the repository directory as `dir`. These queries do not contact GitHub.
- Rise does not run project code or hooks. Repository text is data, not permission to run commands or contact another repository. File tools cannot access managed `.git` directories. Local edits do not change GitHub. There is no commit, push, pull or branch switching.
- Private repositories, SSH, redirects, symlinks and submodules are not supported. Rise rejects incompatible Git path components, including drive prefixes, backslashes and names ending in `..`, on checkout and local writes. Git LFS pointers remain text; Rise does not download the referenced objects.
- `/reset` cancels pending work but keeps completed clones and local changes. A failed or interrupted download does not publish a partial directory. Check the URL and [limits](#workspace-limits-and-costs) before making a new request. A Telegram delivery retry does not repeat the clone or analysis.

### MCP Servers

**All approved, unpaused Telegram groups and private chats share the account on each enabled server.** Any group member who can address Rise can ask it to use that account, including to change or delete remote data. New tools also become available automatically. Use a separate service account with the least permissions needed. Keep the server disabled if this access is too broad.

1. In the admin page, open **MCP Servers** → **Add server**. Enter a stable ID such as `docs` and the [full HTTPS endpoint](#mcp-configuration), for example `https://docs.example.com/mcp`. No deployment change is needed.
2. Select **Test connection**. Auto-detect tries an anonymous request first. For a static key, choose **Bearer token** and enter the token without the `Bearer ` prefix. To replace a token, enter a new one. A blank field keeps the saved token only for the same endpoint. To clear it, select **No authentication** and test again.
3. For OAuth, verify each additional site before you select **Allow for OAuth**. If you do not recognize the site, select **Decline**. Review the issuer, requested scopes and redirect URL. Select **Connect with OAuth** and approve access on the provider's site. Return in the same browser within 10 minutes. Going back from the provider without completing login cancels the pending authorization. Rise lists tools automatically. Signing in or testing does not run a tool, change the active account or enable the server.
4. Review the names, descriptions and labels. Labels are hints from the server, not permission checks. Choose **Save disabled** to keep the configuration private, or **Save and enable** and confirm the shared access. Rise tests again before saving or enabling. The overview shows the last test, not a live health check.
5. In an approved test chat, try “List the tools on docs.” Then try a read-only request against non-sensitive test data. Verify the same access in a test group. Turn the server off in the overview to stop new calls. This keeps its credentials.

Scripts can use `await tools.mcp_list({server: "docs"})` to get a JSON string with current names, descriptions and input schemas. Use `await tools.mcp_call({server: "docs", name: "search", arguments: {query: "example"}})` only if the server offers that tool and accepts those arguments. Results are text or JSON. Rise supports remote Streamable HTTP with JSON or SSE responses, not local processes, arbitrary headers, prompts, resources or binary output.

## Configuration

Choose **Language** on the sign-in page or in the navigation menu to switch between English, Traditional Chinese (Taiwan) and Japanese without reloading. Rise remembers your choice in this browser, even after sign-out. If storage is blocked, the choice lasts until you reload.

Without a saved choice, Rise uses the first supported browser language. All Chinese variants use Traditional Chinese (Taiwan). If no language matches or a translation is missing, Rise uses Traditional Chinese (Taiwan). The Worker sends provider availability explanations in English regardless of the selected language. This setting does not change Telegram replies.

All approved chats share the provider account and its costs.

### MCP Configuration

Rise uses the endpoint entered by the administrator. It does not need a list of service domains in the Worker configuration.

- Use a service whose host, DNS and paths you trust. Enter a lowercase public HTTPS hostname and an optional path made of letters, digits, hyphens, underscores, dots and slashes. Do not use IP addresses, ports, URL credentials, query strings, fragments or private gateways. Rise does not follow HTTP redirects.
- Rise discovers OAuth sites from the service metadata. It asks before contacting a new external site for metadata, authorization, registration or tokens. Approval applies to this connection only. Rise keeps the approved sites with the encrypted grant so it can refresh access. They cannot receive MCP tool calls or model credentials.
- Rise uses the scopes in the MCP server's authentication challenge, or the scopes in its resource metadata if the challenge lists none. When the provider advertises `offline_access` and does not exclude token refresh, Rise adds it to that list for your review. This lets Rise renew access after you close the page. If the server lists no scopes, Rise keeps the provider's defaults.
- For Bearer and OAuth, configure [`ENCRYPTION_KEY`](#credentials-and-device-login) and keep it stable. OAuth requires an HTTPS admin session, not just API access. The server must publish protected resource metadata for the endpoint and authorization server or OpenID configuration with the exact issuer, authorization code flow and PKCE `S256`.
- Rise uses OAuth 2.1 with a per-issuer redirect URL: `https://<rise-host>/api/agent/mcp/oauth/callback/<issuerKey>`. Copy the exact URL from the editor. If Dynamic Client Registration (DCR) is available, Rise registers a web client only when you choose to connect. Otherwise, register that redirect URL with the provider and enter the **Client ID** and, if required, **Client secret**. Login uses the admin's browser, not Telegram.

### Admin Sign-In

New installations and upgrades start with `ADMIN_TOKEN` enabled. Use a stable HTTPS URL. The first eligible token sign-in shows a one-time prompt in **Chat Management**. Select **Go to Security Settings** or open **Security Settings** later. Dismissing the prompt applies to the shared admin account, not just this browser.

1. Optionally enter a name, choose **Create passkey** and follow the browser prompt. Use a current browser with WebAuthn support. No identity provider is required. Keep `ADMIN_TOKEN` in the deployment secrets even if you disable token sign-in.
2. Sign out and select **Sign in with a passkey**. A session survives page reloads and expires after seven days. Sign out on shared devices to revoke the session immediately.
3. To add another passkey, use **Security Settings**. Rise asks you to verify again if your last verification was five or more minutes ago. To remove a passkey, verify again. Removal revokes its Rise sessions but does not necessarily delete the copy in your password manager.

**Passkey-only mode:** Before switching off **Admin token**, check for integrations that send `Authorization: Bearer <ADMIN_TOKEN>` and register a backup passkey if possible. Verify with a registered passkey to confirm. This disables token sign-in, token reauthentication and Bearer access to all admin APIs. It revokes token sessions, including the one you used to change the setting; Rise continues your session with the verified passkey. Telegram webhooks and provider credentials are unaffected.

You cannot remove the last passkey while token access is off. Verify with a passkey to turn it back on. This also restores Bearer access with the current token. If the token may be compromised, [rotate it](#admin-access-recovery) instead.

### Credentials and Device Login

To save API keys or OAuth grants, set `ENCRYPTION_KEY` in `.env.production` before deploying. Use the **same value** across deployments. If upgrading from `CODEX_ENCRYPTION_KEY`, rename it without changing the value. For a **new setup only**, generate a separate 32-byte random key:

```sh
test -f .env.production && ! grep -Eq '^(CODEX_)?ENCRYPTION_KEY=' .env.production &&
  openssl rand -hex 32 | awk '{print "\nENCRYPTION_KEY=" $0}' >> .env.production
```

- **Device login:** Never share the device code or send it to Telegram. If a Worker restart interrupts polling, start the login again.
- **Disconnect:** To avoid interrupted replies, switch the bot to another provider before disconnecting the current one. Disconnecting in Rise does not revoke access at the provider.

## Privacy

Rise stores passkey public keys, names and verification metadata in the shared admin Durable Object. It stores session ID digests, not the session cookies. Your authenticator handles the private key and device unlock. Rise does not receive your fingerprint, face data or PIN.

**Everyone in a group shares the conversation, files and script data across all topics.** Any member who can address Rise can ask it to read or overwrite a file. Do not store secrets. The provider receives the active conversation, including script code, output, return values and diagnostics. Nested file results do not automatically go to the model, but a script can return file contents.

- Each chat has its own storage. Restarting, redeploying with the same Durable Objects or switching models on the same provider account preserves it.
- Changing provider, custom endpoint or credential revision starts a separate workspace and conversation. Returning to the same provider, endpoint version and credential revision restores its files and script data, not the old conversation. Replacing a key creates a new revision even if you enter the same key.
- `/reset`, pausing and revoking do not erase stored history, files or script data. Pausing or revoking stops new operations and replies from the old job. Reapproving the chat can make its saved data available again.

GitHub receives the requested repository path over anonymous HTTPS, not Rise credentials. Repository content has the same sharing, model access and retention rules as other workspace files.

MCP servers receive the selected tool and its arguments. This can include messages, files or data from another service. Tool output can enter chat history, the model context or the workspace. Treat descriptions and results as untrusted data. A change of MCP account does not erase past results. Do not log callback query strings, authorization headers or token responses. The callback clears the URL before completing login with the original admin session.

## Troubleshooting

### MCP Connections

- **Cannot test:** Check the service URL, published metadata, scopes and credentials. If the OAuth destinations changed, test again and review the new sites. A 401 alone does not mean OAuth is supported. If a test is stale, reload settings and test again. A catalog larger than the nested output limit must be reduced on the server.
- **Unexpected OAuth scopes:** If a token grants permissions outside the requested scopes, Rise rejects it. Check the provider's scope settings and start authorization again. For example, if a provider grants `offline_access` with the requested API permissions, verify that both appear in **Requested scopes** before you connect.
- **Reauthorization required:** Open the server settings and authorize again. With a refresh token, Rise renews access on demand. If the server returns HTTP 401 during the handshake or tool listing, Rise can refresh once and retry that request. It never retries a dispatched tool call. If no refresh token was issued, sign in again when access expires. An expired Rise session or login attempt requires a new login. If draft credentials expire before saving, select **Reauthorize** in the editor. Verify the permissions and test the new connection before saving. If a tool or the initial tool list requires additional scopes, Rise shows the expanded request for your review. It combines requests from concurrent chats that still have access. If the request changes before you start, review it again. If the current client does not cover these scopes, register a replacement or enter a suitable pre-registered client. The draft does not change the shared connection until you save. Only approve them if all eligible chats should have this access. If a different chat refreshes the same account, Rise keeps the updated credentials and still asks for the missing permissions. It does not expand permissions during refresh or repeat the failed call. A script that has finished or timed out cannot start a new MCP request.
- **Client rejected:** If the provider rejects the client registration on the authorization page, during code exchange or during refresh, open the server settings and choose **Reauthorize**. Rise requests a new registration or asks for a replacement **Client ID** and **Client secret**. You do not need to disconnect first. If you decline consent, you can retry with the same public client in the original browser session during the initial 10-minute window. This window does not restart when you reauthorize an expired draft or approve more permissions for the same registration. Rise checks the server and OAuth settings and verifies that the client covers the requested scopes. Registration alone does not grant access. A rejected client cannot be reused.
- **Disconnect** removes the local OAuth credentials and pending login and disables the server. **Remove** also deletes the configuration. Neither revokes permission at the provider. Revoke it there if necessary.
- **Unknown outcome:** Check the remote service before repeating an operation. Rise sends a warning if the model cannot answer after a tool call was sent, or if MCP access expires or needs new consent during a request. It suppresses the warning if the chat, model or a used server is no longer authorized, or if the request was reset. Rise does not automatically resubmit a dispatched `tools/call`. It cannot guarantee exactly-once execution across services. Disabling, revoking chat access or using `/reset` cannot undo an operation already sent.

### Changing the public URL

Keep the same `rise` Worker, Durable Objects and secrets. To move from `rise.narumitw.workers.dev` to `rise.narumi.dev` without cutting off the old URL first:

1. Enable and test **Admin token** sign-in on the old site. Finish or cancel pending OAuth sign-ins.
2. Temporarily set `workers_dev` to `true` in `wrangler.jsonc`. Keep the new custom domain in `routes`. Run `npm run deploy` without `--webhook`.
3. Wait for HTTPS on the new site. Sign in with `ADMIN_TOKEN`, check the existing chats and register a new passkey. Sessions and passkeys do not transfer between sites. Update API clients and any manually registered MCP OAuth redirect URLs. Copy the exact URLs from the new site's MCP editor.
4. Follow [Webhook Registration](#webhook-registration) and verify a reply to `/id`. Then restore `workers_dev` to `false` and redeploy. The `workers.dev` URL will stop serving requests; it will not redirect.

### Webhook Registration

Run `just webhook` or `npm run webhook` to register the configured HTTPS custom domain without deploying again. For a `workers.dev`-only installation, pass the exact URL from the deployment, for example `npm run webhook -- https://rise.your-subdomain.workers.dev`.

Registration moves the same bot's `/telegram/<username>` webhook from `rise.narumitw.workers.dev` to `rise.narumi.dev` without deleting pending updates. If another webhook is active, registration stops. Check [`getWebhookInfo`](https://core.telegram.org/bots/api#getwebhookinfo). If you do not recognize the URL, stop and check the bot token. If you intend to replace it, verify the new site first, then call [`deleteWebhook`](https://core.telegram.org/bots/api#deletewebhook) without dropping pending updates and retry registration. Send `/id` in a private chat with the bot to check that it replies.

### Admin Access Recovery

- **Lost device or unsupported browser:** Try another passkey or choose **Use admin token** if enabled. Remove lost or unrecognized passkeys in **Security Settings**. Register and test a replacement.
- **No usable passkey and token access is off:** An authorized Cloudflare deployment operator must generate a fresh, never-used `ADMIN_TOKEN` (for example, with `openssl rand -hex 32`). Replace only that value in `.env.production`, verify the target account and run `npm run deploy`. If you change the Worker secret through Cloudflare, also update your deployment source. Never commit the secret.
- **After rotation:** A new token re-enables token and Bearer access, invalidates all sessions and pending challenges, and preserves registered passkeys. Verify the new token and review the passkeys. Update authorized API clients, or switch token access off again. Redeploying the same value does not change the setting. Do not restore an old token.
- **Changing the admin URL:** Sessions and passkeys are scoped to the exact origin. Before changing it, enable and test token access at the old URL. Sign in with the token and register a new passkey at the new URL before disabling token access again. Disable old routes you no longer need.

### Worker Migration

Skip this section for new installations or if the Worker is already named `rise`. Deploying `rise` as a separate Worker does not carry over chat history, access rules or provider settings.

1. Enable and test **Admin token** sign-in on the old site. Finish or cancel pending OAuth sign-ins.
2. [Rename the existing Worker](https://developers.cloudflare.com/api/workers/methods/edit/) to `rise` using its Worker ID. Keep the Durable Object class names, bot and secrets unchanged. Sign in at the renamed Worker's URL. If the rename fails or the existing chats or settings are missing, stop before deploying.
3. If you are also adding a custom domain, continue at step 2 of [Changing the public URL](#changing-the-public-url). Deploy and verify the custom domain before replacing the webhook. For a rename only, follow [Webhook Registration](#webhook-registration) with the renamed Worker's URL.

### Upgrades and Recovery

- **Deployment operator:** Obtain deployment approval. Check the plan's Worker size limits, bindings, existing chat permissions and encryption key. If decryption fails, restore the original key rather than clearing storage or generating another key. Stop rollout if messages repeat or cross destinations.
- **MCP rollback:** Disable all servers and stop new work. Cancel pending sign-ins, wait for refreshes to finish and drain jobs. Verify that the previous version can read the chat, model and workspace state. Roll back Rise and its admin page together. Keep `ACCESS`, `CHATS`, SQLite, the sandbox and `ENCRYPTION_KEY`. Do not restore old refresh tokens or turn them into Bearer tokens. If compatibility is uncertain, keep MCP disabled and fix forward. Drain jobs again before upgrading, then test each server before enabling it.
- **Workspace upgrade:** Stop new deliveries and drain the old queue before the first upgrade. Pre-upgrade jobs have no approval version. They can finish text replies if still authorized but cannot use workspace tools. Keep the `CHATS` namespace and class names. Run `npm run deploy -- --dry-run` and confirm only the sandbox bundles QuickJS WASM. Use `npm run deploy` to update both Workers without changing the webhook. Verify the sandbox has no public routes. Try the [checklist](#workspace) in two approved test chats, then check isolation, restart and `/reset`.
- **Git upgrade and rollback:** Stop new work and drain or cancel pending jobs before each upgrade, rollback or re-upgrade. Older queued messages cannot gain Git access. Jobs with existing Git access but no Git revision can use it only before the first switch change. Keep `ACCESS`, `CHATS`, SQLite and existing repositories. Do not restore the entire admin object to change Git settings. A Worker without this switch can offer Git even when the saved setting is off. Earlier versions may also lack protections for Git metadata and large files. Versions with smaller limits can reject edits to larger repositories. If Git must stay off, pause affected chats and fix forward. If you roll back, revert the Worker and admin page together and keep those chats paused until the setting is enforced again. Before resuming traffic, check the setting and revision, available tools, original files, branch, commit and local edits in an isolated chat. Verify cancelled jobs did not restart.
- **Workspace rollback:** Drain the queue and finish all scripts before rolling back Rise. Do not use an older Worker with pending tool calls or jobs that lost permission. If you cannot verify compatibility, pause affected chats and fix forward. Keep SQLite intact. Retire the sandbox only after no Worker refers to it. Before upgrading again, stop new deliveries and drain the older Worker's queue too. Rise discards pending jobs if their approval cannot be verified across versions.
- **Unreadable credential:** If **Check Local Settings** reports **Unreadable Credential**, ask the operator to restore the original `ENCRYPTION_KEY`. Check again after deployment. If recovery is impossible, confirm **Disconnect** and set up the connection again.
- **Device checks:** On an approved HTTPS test site, register a passkey with a physical device. Test cancellation, sign-out, sign-in and password manager sync. After removal, confirm that the passkey no longer grants access. Local virtual authenticators cannot verify native prompts or sync.
- **Deployment checks:** Verify the Cloudflare route and relying party ID (the exact hostname). Check automated clients before testing token disablement. Confirm that cancellation leaves access unchanged, both switch directions require passkey verification and a same-token deployment preserves the setting. While token access is off, rotate the test token. Check that only the new token works, old sessions fail and registered passkeys still work. Stop rollout if any check fails.
- **Passkey rollback:** A version without these controls will accept Bearer tokens again. Fix forward if passkey-only access is required. Otherwise rotate the token, update authorized clients and roll back the Worker and UI together. Keep the new token on the next upgrade.
- **Rollback:** Check that the older Worker understands the selected model, queued messages and latest credentials. Older versions cannot read converted grants or enforce the allowed list. If incompatible, pause affected chats and fix forward or have the owner reauthorize. Do not restore a stale grant or overwrite newer chat permissions by restoring the entire admin object.
- **Account owner:** After confirming provider terms, permissions and cost approval, complete any MFA and verify the intended model in an isolated chat. Local checks do not establish billing, quota or production behavior.

## Reference

### Message Delivery

Rise keeps the Telegram update ID for each accepted question and reset. A retried webhook cannot repeat a queued edit, even if `/reset` discarded it before execution. Telegram can still receive a duplicate reply if delivery succeeds but its acknowledgement is lost.

### Workspace Limits and Costs

- At most six tool rounds per model turn. A requested analysis after cloning gets its own turn. A script has a 10-second deadline, 10,000 QuickJS interrupt polls, 32 MiB of VM memory and 24 nested calls. Script options can lower the deadline or output budget, not raise them.
- Each text write, edit and nested result is limited to 32 KiB. Read larger cloned text files in pages; Rise rejects edits and replacements of files over 32 KiB. Targeted edits require UTF-8 text without NUL bytes. Paths are limited to 512 characters including the `/workspace/` prefix. Request up to 32 `grep` matches per page. Large pages can return fewer results. Use the returned offsets to continue. If one entry exceeds the limit, reduce the search context or shorten the line. A call accepts up to 64 KiB of JSON arguments. The saved JSON store is limited to 64 KiB per workspace.
- **Download:** A background clone has 120 seconds for the download and checkout. This deadline is separate from the script deadline and does not increase the Cloudflare CPU limit. The two Git responses can total 24 MiB, including at most 2 MiB for refs. A pack can have 16,384 objects, 8 MiB per object and 128 MiB of expanded data, counting delta instructions and results. Depth 1 still downloads the entire latest tree.
- **Checkout:** Rise accepts up to 16,384 tree entries, 8,192 files, 8 MiB per file and 128 MiB of file content. Repeated files count at each path. Rise unpacks one file at a time and rechecks permissions every 512 files or 8 MiB, whichever comes first. Rise stores a full copy of each delta-compressed subdirectory tree in Git metadata to avoid repeatedly unpacking its base during searches for local changes. Only a complete checkout becomes visible.
- **Storage:** All repositories across the chat's provider accounts share 1 GiB, including Git metadata and local edits. There is no separate byte quota per repository. The 8,192-file limit still applies after checkout. These are logical file sizes, not SQLite storage or billing limits. Larger clones can increase compute and storage charges. There is no chat command to reclaim this space.
- Git status returns up to 32 paths per page. A diff is limited to 64 KiB of combined input, 2,048 line breaks and 32 KiB of output. For large or binary changes, inspect status or choose a smaller text file.
- Script output is text only. The script result, including store writes, is limited to 128 KiB. Rise limits text output to an estimated 2,048 tokens. Pi caps tool content at 16 KiB before it appends any diagnostics. Use smaller files or return a summary if output is cut.
- You can save up to 8 MCP servers with up to 256 tools each. Each MCP connection has a 7-second timeout, at most 8 HTTP requests and 256 KiB per protocol message. A catalog must leave room for the tool call and any required session close. OAuth discovery has a separate 5-second budget for up to 5 requests. Registration, code exchange and refresh each allow one 5-second request. OAuth responses are limited to 128 KiB each. The scope list can contain up to 2,048 characters, plus `offline_access` and its separator. A generated authorization URL can contain up to 16 KiB. Before registration, Rise reserves up to 9 KiB of this limit for the encoded client ID. MCP calls count toward the same script deadline and nested limits, including time waiting for authentication. A catalog or result over 32 KiB fails instead of returning partial JSON.
- Each test or call can use multiple requests. The service can charge the shared account. Tool rounds can add model requests. Both Workers share the account's quotas. Sandbox requests, time waiting for tools, SQLite operations and retained data can incur charges. These limits are not a spending cap. Check [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) for your plan.

### Provider Compatibility

For Qwen Token Plan and Xiaomi, use an API key for the corresponding plan and region.

Rise avoids Pi login flows that can change model permissions (GitHub Copilot), enable API access (Meta) or require a local callback (OpenRouter).

### Custom OpenAI-Compatible Providers

Enter the full base URL in the admin page, for example `https://api.example.com/v1`. Use the same [HTTPS and path rules](#mcp-configuration) as for MCP, but omit the trailing slash. Save the provider before setting its API key. Changing the endpoint removes the saved key.

**Upgrading from an origin list:** Rise no longer reads the deployment list. Before upgrading, review existing custom providers. Disconnect or remove any endpoint that should no longer receive requests. Remove obsolete list settings from your Worker configuration.

Use only services whose DNS and paths you control or trust. Do not allow private gateways, shared proxies or untrusted subdomains. Use a separate API key for each custom provider.

## Contributing

### Local Development

See the [CI workflow](.github/workflows/ci.yml) for the Node.js version and test commands.

Run both Workers together with the following command. The `dev` script keeps the local request origin instead of inferring it from the production route. Use test values only. The local AI binding is not required to test the admin UI and Telegram commands:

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

Change `update_id` and `message_id` for each new update. Use `npm test` for local AI conversations. The tests run the bundled QuickJS sandbox with simulated model and Telegram responses. Git tests use a local smart HTTP fixture with real pack data, not a live repository. Real Workers AI requests use your Cloudflare account's quota and may incur charges.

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
