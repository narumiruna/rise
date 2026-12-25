# @narumitw/rise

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
