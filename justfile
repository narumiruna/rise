_default:
    @just --list

# Deploy both Workers with cf, then register and verify the Telegram webhook.
[positional-arguments]
deploy *args:
    node scripts/deploy.mjs --cf --webhook "$@"

# Retry webhook registration without deploying the Worker.
[positional-arguments]
webhook *args:
    node scripts/webhook.mjs "$@"
