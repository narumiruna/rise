_default:
    @just --list

# Deploy both Workers with cf, then register and verify the Telegram webhook.
[positional-arguments]
deploy *args:
    node scripts/deploy.mjs --cf --webhook "$@"

# Retry webhook registration without deploying the Worker.
webhook url="https://rise.narumitw.workers.dev":
    node scripts/webhook.mjs {{quote(url)}}
