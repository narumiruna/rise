export function compose(source: string): string {
  // Compose interpolates variables even inside literal command arguments.
  const script = source.trimEnd().replaceAll("$", "$$$$").replace(/^/gm, "        ")
  return `services:
  worker:
    image: node:26.11.1-bookworm
    user: node
    command:
      - node
      - --input-type=module
      - --eval
      - |
${script}
    init: true
    restart: unless-stopped
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    env_file: worker.env
    volumes:
      - state:/home/node
      - type: bind
        source: ./workspace
        target: /workspace
        bind:
          create_host_path: false
    secrets: [registration-token]
volumes:
  state:
secrets:
  registration-token:
    file: ./registration-token
`
}
