# @narumitw/rise

## 0.1.0

### Minor Changes

- 1884ba4: Connect OpenAI Codex with ChatGPT device login from Model Providers. Rise encrypts and refreshes credentials in the Worker and lets administrators disconnect without changing the selected model.
- 3c9e149: Give chat access and Pi model settings separate pages in the WebUI. Let admins select the provider and model for all Telegram chats. Keep history within a provider and start a fresh context when switching services.
- 0b9f1f1: Add passkey sign-in and management to the admin page. Admins can disable token and Bearer access and recover by rotating the admin token.
- 5608fab: Add a Cloudflare Workers Telegram bot starter with per-chat Durable Objects and a web interface for chat access.
- 2b77511: Manage Pi providers, API keys, device logins and approved custom endpoints in the admin page. Set allowed models, the bot model and its thinking level for all chats. Queued messages keep their original destination.
- 3c9e149: Replace numbered echoes with Pi conversations stored per Telegram chat on Cloudflare. Run the bot and web app from one npm workspace root.

### Patch Changes

- 0b762b0: Keep Disconnect available when a saved provider credential is unreadable. Restore the original encryption key first, or confirm removal to reconnect.
- 6e27267: Use `rise` as the Cloudflare Worker name and Telegram webhook host. Rename existing Workers in place before deploying to keep chat data, then reconnect the webhook.
- 941024d: `just deploy` now registers and verifies the Telegram webhook using the URL returned by Wrangler.
- 37abf6f: Rename the Codex encryption secret to `ENCRYPTION_KEY`. Keep the existing value so saved credentials remain readable.
- 06744bb: Switch the admin interface between English, Traditional Chinese (Taiwan), and Japanese without reloading. Provider availability explanations now appear in English.
- Updated dependencies [1884ba4]
- Updated dependencies [3c9e149]
- Updated dependencies [0b9f1f1]
- Updated dependencies [0b762b0]
- Updated dependencies [2b77511]
  - @narumitw/rise-contracts@0.1.0
