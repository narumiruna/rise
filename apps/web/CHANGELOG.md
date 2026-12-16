# @narumitw/rise-web

## 0.1.0

### Minor Changes

- 1884ba4: Connect OpenAI Codex with ChatGPT device login from Model Providers. Rise encrypts and refreshes credentials in the Worker and lets administrators disconnect without changing the selected model.
- 3c9e149: Give chat access and Pi model settings separate pages in the WebUI. Let admins select the provider and model for all Telegram chats. Keep history within a provider and start a fresh context when switching services.
- 0b9f1f1: Add passkey sign-in and management to the admin page. Admins can disable token and Bearer access and recover by rotating the admin token.
- 0f06873: Choose the bot model and thinking level on one page. The thinking level dropdown updates to show all levels the selected model supports. Manage providers and allowed models in a separate dialog, and confirm before switching providers for all chats.
- 2b77511: Manage Pi providers, API keys, device logins and approved custom endpoints in the admin page. Set allowed models, the bot model and its thinking level for all chats. Queued messages keep their original destination.
- 06744bb: Switch the admin interface between English, Traditional Chinese (Taiwan), and Japanese without reloading. Provider availability explanations now appear in English.

### Patch Changes

- 0b762b0: Keep Disconnect available when a saved provider credential is unreadable. Restore the original encryption key first, or confirm removal to reconnect.
- a494e79: Search and select a provider model by name or ID in a single combobox, with keyboard navigation.
- 37abf6f: Rename the Codex encryption secret to `ENCRYPTION_KEY`. Keep the existing value so saved credentials remain readable.
- Updated dependencies [1884ba4]
- Updated dependencies [3c9e149]
- Updated dependencies [0b9f1f1]
- Updated dependencies [0b762b0]
- Updated dependencies [2b77511]
  - @narumitw/rise-contracts@0.1.0
