import { CubeIcon } from "@radix-ui/react-icons"
import cloudflare from "./assets/cloudflare.svg?no-inline"
import openai from "./assets/openai.svg?no-inline"

export function ProviderIcon({ id }: { id: string }) {
  const icon =
    id === "cloudflare-workers-ai"
      ? cloudflare
      : id === "openai" || id === "openai-codex"
        ? openai
        : undefined
  return (
    <span className="provider-icon" aria-hidden="true">
      {icon ? <img src={icon} alt="" /> : <CubeIcon />}
    </span>
  )
}
