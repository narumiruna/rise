# @narumitw/rise

## 0.2.0

### Minor Changes

- [#29](https://github.com/narumiruna/rise/pull/29) [`57b0758`](https://github.com/narumiruna/rise/commit/57b07584ff6ea1580ef9a663bb98716c86aac25d) Thanks [@narumiruna](https://github.com/narumiruna)! - Add persistent per-chat workspaces and sandboxed JavaScript tools to Rise.

- [#32](https://github.com/narumiruna/rise/pull/32) [`42f17a1`](https://github.com/narumiruna/rise/commit/42f17a152a0b46295d5716123d9377556ac8033a) Thanks [@narumiruna](https://github.com/narumiruna)! - Connect remote MCP servers in the admin page with OAuth, an encrypted Bearer token, or no authentication. Review their tools before enabling them for all approved, active Telegram groups and private chats.

  Enter custom provider and MCP endpoints directly in the admin page. Review additional OAuth sites before connecting. Deployment origin lists no longer restrict saved providers.

- [#34](https://github.com/narumiruna/rise/pull/34) [`d4a22c7`](https://github.com/narumiruna/rise/commit/d4a22c71fc26ca38c2e4f4e9345d04f514617dd2) Thanks [@narumiruna](https://github.com/narumiruna)! - Clone small public GitHub repositories into chat workspaces and inspect local Git changes.

- [#37](https://github.com/narumiruna/rise/pull/37) [`03bf91c`](https://github.com/narumiruna/rise/commit/03bf91c909d39ce90ece4a935dc6ffa02bcdfbd1) Thanks [@narumiruna](https://github.com/narumiruna)! - Clone public GitHub repositories with up to 8,192 files and 128 MiB of content. The clone timeout is now 120 seconds, and each chat has 1 GiB of Git storage. The admin page shows the new limits.

- [#36](https://github.com/narumiruna/rise/pull/36) [`5eb0ffd`](https://github.com/narumiruna/rise/commit/5eb0ffdf8adfd494036ff409646b810a23f16110) Thanks [@narumiruna](https://github.com/narumiruna)! - Clone larger public GitHub repositories in batches, remove the separate storage cap per repository, and show the higher Git limits in the admin page.

- [#35](https://github.com/narumiruna/rise/pull/35) [`2ff3dc5`](https://github.com/narumiruna/rise/commit/2ff3dc5b4b1c51ca9018075d8e3e5e0dc254bf44) Thanks [@narumiruna](https://github.com/narumiruna)! - Add Git Settings to enable or disable all five built-in Git tools across approved Telegram chats without deleting workspace files or local edits.

### Patch Changes

- [#38](https://github.com/narumiruna/rise/pull/38) [`e8849e4`](https://github.com/narumiruna/rise/commit/e8849e42aae0632438cbfbfadee3753365908d39) Thanks [@narumiruna](https://github.com/narumiruna)! - Update `ws` to 8.23.4 to fix denial-of-service vulnerabilities in WebSocket handling.

- [#31](https://github.com/narumiruna/rise/pull/31) [`ab64584`](https://github.com/narumiruna/rise/commit/ab645841ae03f7cd0b1b8edb6fb798227d6ed636) Thanks [@narumiruna](https://github.com/narumiruna)! - Use the Cloudflare CLI (`cf`) for `just deploy`. Run `just deploy --dry-run` to check both Workers without deploying or changing the Telegram webhook.

- [#37](https://github.com/narumiruna/rise/pull/37) [`6f0eeed`](https://github.com/narumiruna/rise/commit/6f0eeed430d6201b8bd280d4c5470941485d6199) Thanks [@narumiruna](https://github.com/narumiruna)! - Serve Rise at https://rise.narumi.dev and move the same bot’s Telegram webhook from rise.narumitw.workers.dev. Keep localhost sign-in working in development.

- [#33](https://github.com/narumiruna/rise/pull/33) [`ea6f953`](https://github.com/narumiruna/rise/commit/ea6f95395a7ffab87daf9af48a414f6be795251f) Thanks [@narumiruna](https://github.com/narumiruna)! - Include offline_access in the MCP OAuth review when the provider advertises it for token renewal. Explain when Rise rejects a token with unexpected permissions.
- Updated dependencies [[`42f17a1`](https://github.com/narumiruna/rise/commit/42f17a152a0b46295d5716123d9377556ac8033a), [`ea6f953`](https://github.com/narumiruna/rise/commit/ea6f95395a7ffab87daf9af48a414f6be795251f), [`2ff3dc5`](https://github.com/narumiruna/rise/commit/2ff3dc5b4b1c51ca9018075d8e3e5e0dc254bf44)]:
  - @narumitw/rise-contracts@0.2.0

## 0.1.2

### Patch Changes

- [#26](https://github.com/narumiruna/rise/pull/26) [`ca98f46`](https://github.com/narumiruna/rise/commit/ca98f46ee0fcbe4b0fe5a179ed5b3e23e1d8b81b) Thanks [@narumiruna](https://github.com/narumiruna)! - Read Worker secrets from `.env.production` for deployment and webhook registration. Rename `.secrets.production` to `.env.production` before running either command. Deployments now use Wrangler authentication directly and no longer require a separate `.env` file.

## 0.1.1

### Patch Changes

- [#24](https://github.com/narumiruna/rise/pull/24) [`6dbe366`](https://github.com/narumiruna/rise/commit/6dbe366c60379b9120382653191aa1b425539ae0) Thanks [@narumiruna](https://github.com/narumiruna)! - Update the bot’s Pi runtime to 1.11.0 and the admin interface to Base UI 1.10.0 and React Intl 13.

## 0.1.0

### Minor Changes

- [#2](https://github.com/narumiruna/rise/pull/2) [`1884ba4`](https://github.com/narumiruna/rise/commit/1884ba4dfeebce27bc73538198ec0b6de1b99bf0) Thanks [@narumiruna](https://github.com/narumiruna)! - Connect OpenAI Codex with ChatGPT device login from Model Providers. Rise encrypts and refreshes credentials in the Worker and lets administrators disconnect without changing the selected model.

- [`3c9e149`](https://github.com/narumiruna/rise/commit/3c9e14957f92551ecdd2d96701fe5413739d8901) Thanks [@narumiruna](https://github.com/narumiruna)! - Give chat access and Pi model settings separate pages in the WebUI. Let admins select the provider and model for all Telegram chats. Keep history within a provider and start a fresh context when switching services.

- [#13](https://github.com/narumiruna/rise/pull/13) [`0b9f1f1`](https://github.com/narumiruna/rise/commit/0b9f1f1a69bf165c671afcd1c4d9654e75c1efb7) Thanks [@narumiruna](https://github.com/narumiruna)! - Add passkey sign-in and management to the admin page. Admins can disable token and Bearer access and recover by rotating the admin token.

- [`5608fab`](https://github.com/narumiruna/rise/commit/5608fab27acbeec3927460e63b3b0a005080efb5) Thanks [@narumiruna](https://github.com/narumiruna)! - Add a Cloudflare Workers Telegram bot starter with per-chat Durable Objects and a web interface for chat access.

- [#4](https://github.com/narumiruna/rise/pull/4) [`2b77511`](https://github.com/narumiruna/rise/commit/2b77511cbe997966b0e1d2c3d3fb6e8190305245) Thanks [@narumiruna](https://github.com/narumiruna)! - Manage Pi providers, API keys, device logins and approved custom endpoints in the admin page. Set allowed models, the bot model and its thinking level for all chats. Queued messages keep their original destination.

- [`3c9e149`](https://github.com/narumiruna/rise/commit/3c9e14957f92551ecdd2d96701fe5413739d8901) Thanks [@narumiruna](https://github.com/narumiruna)! - Replace numbered echoes with Pi conversations stored per Telegram chat on Cloudflare. Run the bot and web app from one npm workspace root.

### Patch Changes

- [#4](https://github.com/narumiruna/rise/pull/4) [`0b762b0`](https://github.com/narumiruna/rise/commit/0b762b09c729a3a3cbdeb0b6263bba0b15dd6b0a) Thanks [@narumiruna](https://github.com/narumiruna)! - Keep Disconnect available when a saved provider credential is unreadable. Restore the original encryption key first, or confirm removal to reconnect.

- [#5](https://github.com/narumiruna/rise/pull/5) [`6e27267`](https://github.com/narumiruna/rise/commit/6e272670e7bffbf10f718be2897e747fae4e9fd4) Thanks [@narumiruna](https://github.com/narumiruna)! - Use `rise` as the Cloudflare Worker name and Telegram webhook host. Rename existing Workers in place before deploying to keep chat data, then reconnect the webhook.

- [#4](https://github.com/narumiruna/rise/pull/4) [`941024d`](https://github.com/narumiruna/rise/commit/941024dc29222a8db035237783e235db95e82d47) Thanks [@narumiruna](https://github.com/narumiruna)! - `just deploy` now registers and verifies the Telegram webhook using the URL returned by Wrangler.

- [#3](https://github.com/narumiruna/rise/pull/3) [`37abf6f`](https://github.com/narumiruna/rise/commit/37abf6fe21205c5d00eeaa46f736951b7f4d3c99) Thanks [@narumiruna](https://github.com/narumiruna)! - Rename the Codex encryption secret to `ENCRYPTION_KEY`. Keep the existing value so saved credentials remain readable.

- [#14](https://github.com/narumiruna/rise/pull/14) [`06744bb`](https://github.com/narumiruna/rise/commit/06744bbc62bf1e870cd3cf5f334463c2f9638a8a) Thanks [@narumiruna](https://github.com/narumiruna)! - Switch the admin interface between English, Traditional Chinese (Taiwan), and Japanese without reloading. Provider availability explanations now appear in English.
- Updated dependencies [[`1884ba4`](https://github.com/narumiruna/rise/commit/1884ba4dfeebce27bc73538198ec0b6de1b99bf0), [`3c9e149`](https://github.com/narumiruna/rise/commit/3c9e14957f92551ecdd2d96701fe5413739d8901), [`0b9f1f1`](https://github.com/narumiruna/rise/commit/0b9f1f1a69bf165c671afcd1c4d9654e75c1efb7), [`0b762b0`](https://github.com/narumiruna/rise/commit/0b762b09c729a3a3cbdeb0b6263bba0b15dd6b0a), [`2b77511`](https://github.com/narumiruna/rise/commit/2b77511cbe997966b0e1d2c3d3fb6e8190305245)]:
  - @narumitw/rise-contracts@0.1.0
