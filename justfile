_default:
    @just --list

# Deploy the Worker, then register and verify its Telegram webhook.
deploy:
    npm run deploy -- --webhook

# Retry webhook registration without deploying the Worker.
webhook url="https://durable-object-starter.narumi-7be.workers.dev":
    npm run webhook -- {{quote(url)}}
