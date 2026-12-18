import { devDependencies } from "../package.json"
import config from "./computer/config.capnp?raw"
import workspace from "./computer/workspace.mjs?raw"
import computer from "./computer.mjs?raw"
import environment from "./environment.ts?raw"
import worker from "./worker.mjs?raw"

const sources = {
  "computer.mjs": computer,
  "computer/config.capnp": config,
  "computer/workspace.mjs": workspace,
  "environment.ts": environment,
  "worker.mjs": worker,
}

export function compose(): string {
  const packages = (["@cloudflare/computer", "just-bash", "esbuild", "workerd"] as const)
    .map((name) => `${name}@${devDependencies[name]}`)
    .join(" ")
  // Quoted heredocs keep the build independent of local files. Escape Compose interpolation too.
  const files = Object.entries(sources)
    .map(([path, source]) => `COPY <<'RISE_FILE' ${path}\n${source.trimEnd()}\nRISE_FILE`)
    .join("\n")
    .replaceAll("$", "$$$$")
    .replace(/^/gm, "        ")
  return `services:
  worker:
    build:
      dockerfile_inline: |
        FROM node:26.11.1-bookworm
        WORKDIR /app
        RUN npm install --ignore-scripts --no-audit --no-fund ${packages} && npm pkg set type=module
${files}
        USER node
        CMD ["node", "computer.mjs", "/home/node"]
    init: true
    restart: unless-stopped
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    tmpfs:
      - /tmp:rw,nosuid,nodev,noexec,mode=1777
    volumes:
      - state:/home/node
    configs:
      - source: settings
        target: /home/node/worker.env
    secrets:
      - source: registration-token
        target: /home/node/registration-token
volumes:
  state:
configs:
  settings:
    file: ./worker.env
secrets:
  registration-token:
    file: ./registration-token
`
}
