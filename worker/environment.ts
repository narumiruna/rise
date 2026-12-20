export const workerDefaults = { RISE_NAME: "workerd", RISE_TOOLS: "bash,read,write,edit" }

export function workerEnv(origin: string) {
  return `RISE_URL=${origin}
RISE_NAME=${workerDefaults.RISE_NAME}
RISE_TOOLS=${workerDefaults.RISE_TOOLS}
RISE_CAPACITY=1
`
}
