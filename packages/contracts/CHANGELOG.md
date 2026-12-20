# @narumitw/rise-contracts

## 0.1.0

### Minor Changes

- [#2](https://github.com/narumiruna/rise/pull/2) [`1884ba4`](https://github.com/narumiruna/rise/commit/1884ba4dfeebce27bc73538198ec0b6de1b99bf0) Thanks [@narumiruna](https://github.com/narumiruna)! - Connect OpenAI Codex with ChatGPT device login from Model Providers. Rise encrypts and refreshes credentials in the Worker and lets administrators disconnect without changing the selected model.

- [`3c9e149`](https://github.com/narumiruna/rise/commit/3c9e14957f92551ecdd2d96701fe5413739d8901) Thanks [@narumiruna](https://github.com/narumiruna)! - Give chat access and Pi model settings separate pages in the WebUI. Let admins select the provider and model for all Telegram chats. Keep history within a provider and start a fresh context when switching services.

- [#13](https://github.com/narumiruna/rise/pull/13) [`0b9f1f1`](https://github.com/narumiruna/rise/commit/0b9f1f1a69bf165c671afcd1c4d9654e75c1efb7) Thanks [@narumiruna](https://github.com/narumiruna)! - Add passkey sign-in and management to the admin page. Admins can disable token and Bearer access and recover by rotating the admin token.

- [#4](https://github.com/narumiruna/rise/pull/4) [`2b77511`](https://github.com/narumiruna/rise/commit/2b77511cbe997966b0e1d2c3d3fb6e8190305245) Thanks [@narumiruna](https://github.com/narumiruna)! - Manage Pi providers, API keys, device logins and approved custom endpoints in the admin page. Set allowed models, the bot model and its thinking level for all chats. Queued messages keep their original destination.

### Patch Changes

- [#4](https://github.com/narumiruna/rise/pull/4) [`0b762b0`](https://github.com/narumiruna/rise/commit/0b762b09c729a3a3cbdeb0b6263bba0b15dd6b0a) Thanks [@narumiruna](https://github.com/narumiruna)! - Keep Disconnect available when a saved provider credential is unreadable. Restore the original encryption key first, or confirm removal to reconnect.
